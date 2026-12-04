"""Bounded HTTP and SMTP transports; each call sends one frozen delivery."""

import hashlib
import hmac
import http.client
import ipaddress
import smtplib
import socket
import ssl
import time
from email.message import EmailMessage
from urllib.parse import urlsplit
from app.domain.alert_delivery import AlertWebhook, email_address, webhook_message


class DeliveryFailure(RuntimeError):
    def __init__(self, message, *, retryable=False, retry_after=5):
        super().__init__(message)
        self.retryable = retryable
        self.retry_after = retry_after


class AlertWebhookClient:
    def __init__(self, *, require_public=False):
        self.require_public = require_public

    def send(self, settings, event, metadata=None):
        settings = AlertWebhook.model_validate(settings)
        body, content_type = webhook_message(settings, event, metadata)
        encoded = body.encode("utf-8")
        if len(encoded) > 256 * 1024:
            raise DeliveryFailure("Webhook 消息超过 256 KiB，请缩短模板或脚本消息")
        url = urlsplit(settings.url)
        port = url.port or (443 if url.scheme == "https" else 80)
        deadline = time.monotonic() + 3
        connection = None
        try:
            addresses = list(
                dict.fromkeys(row[4][0] for row in socket.getaddrinfo(url.hostname, port, type=socket.SOCK_STREAM))
            )
            if not addresses:
                raise DeliveryFailure("Webhook 地址无法解析", retryable=True)
            if self.require_public and any(not ipaddress.ip_address(address).is_global for address in addresses):
                raise DeliveryFailure("公开站 Webhook 只能连接公网地址")
            connection = (
                http.client.HTTPSConnection(url.hostname, port, timeout=3, context=ssl.create_default_context())
                if url.scheme == "https"
                else http.client.HTTPConnection(url.hostname, port, timeout=3)
            )
            connected = None
            for address in addresses:
                try:
                    connected = socket.create_connection(
                        (address, port), timeout=max(0.01, deadline - time.monotonic())
                    )
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise
            if connected is None:
                raise OSError("No reachable address")
            connection.sock = connected
            if url.scheme == "https":
                connection.sock = ssl.create_default_context().wrap_socket(connected, server_hostname=url.hostname)
            connection.sock.settimeout(max(0.01, deadline - time.monotonic()))
            headers = {
                "content-type": content_type + "; charset=utf-8",
                **{key.lower(): value for key, value in settings.headers.items()},
                "idempotency-key": event["id"],
                "x-opentrading-event-id": event["id"],
            }
            if settings.secret:
                headers["x-opentrading-signature"] = (
                    "sha256=" + hmac.new(settings.secret.encode(), encoded, hashlib.sha256).hexdigest()
                )
            connection.request(
                "POST", (url.path or "/") + ("?" + url.query if url.query else ""), body=encoded, headers=headers
            )
            connection.sock.settimeout(max(0.01, deadline - time.monotonic()))
            response = connection.getresponse()
            if not 200 <= response.status < 300:
                delay = response.getheader("Retry-After", "5")
                delay = int(delay) if delay.isdigit() else 5
                raise DeliveryFailure(
                    f"Webhook 返回 HTTP {response.status}",
                    retryable=response.status == 429 or 500 <= response.status < 600 and response.status != 504,
                    retry_after=max(5, min(300, delay)),
                )
        except ssl.SSLError as cause:
            raise DeliveryFailure("Webhook TLS 证书校验失败") from cause
        except (TimeoutError, OSError, http.client.HTTPException) as cause:
            raise DeliveryFailure("Webhook 连接失败或超过 3 秒，请检查接收地址", retryable=True) from cause
        finally:
            if connection is not None:
                connection.close()


class AlertMailClient:
    def __init__(self, *, host="", port=587, mode="starttls", username="", password="", sender=""):
        self.host, self.port, self.mode, self.username, self.password, self.sender = (
            host,
            port,
            mode,
            username,
            password,
            sender,
        )

    @property
    def ready(self):
        try:
            return bool(self.host and email_address(self.sender) and (not self.username or self.password))
        except ValueError:
            return False

    def send(self, recipient, subject, body, identity):
        if not self.ready:
            raise DeliveryFailure("发件邮箱尚未配置，请设置 ALERT_SMTP_HOST 和 ALERT_SMTP_FROM")
        recipient = email_address(recipient)
        message = EmailMessage()
        message["From"] = self.sender
        message["To"] = recipient
        message["Subject"] = subject.replace("\r", " ").replace("\n", " ")
        message["Message-ID"] = f"<{hashlib.sha256(identity.encode()).hexdigest()}@{self.sender.rsplit('@', 1)[1]}>"
        message.set_content(body)
        connection = None
        try:
            connection = (
                smtplib.SMTP_SSL(self.host, self.port, timeout=10, context=ssl.create_default_context())
                if self.mode == "ssl"
                else smtplib.SMTP(self.host, self.port, timeout=10)
            )
            connection.ehlo()
            if self.mode == "starttls":
                connection.starttls(context=ssl.create_default_context())
                connection.ehlo()
            if self.username:
                connection.login(self.username, self.password)
            connection.send_message(message, from_addr=self.sender, to_addrs=[recipient])
        except smtplib.SMTPAuthenticationError as cause:
            raise DeliveryFailure("发件邮箱登录失败，请检查账号和授权码") from cause
        except smtplib.SMTPRecipientsRefused as cause:
            retryable = all(400 <= code < 500 for code, _ in cause.recipients.values())
            raise DeliveryFailure("邮件服务器拒绝收件地址", retryable=retryable) from cause
        except smtplib.SMTPResponseException as cause:
            raise DeliveryFailure(
                f"邮件服务器返回 SMTP {cause.smtp_code}", retryable=400 <= cause.smtp_code < 500
            ) from cause
        except ssl.SSLError as cause:
            raise DeliveryFailure("邮件服务器 TLS 证书校验失败") from cause
        except (OSError, smtplib.SMTPException) as cause:
            raise DeliveryFailure("邮件发送连接失败，请检查发件服务", retryable=True) from cause
        finally:
            if connection is not None:
                connection.close()
