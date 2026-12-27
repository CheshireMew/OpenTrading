"""Monitor opted-in chart rules and deliver encrypted Web Push from a durable outbox."""

from __future__ import annotations

import asyncio
import time
import json
import secrets
from datetime import datetime
from app.infra.executor import run_database
from app.infra.async_cleanup import AsyncCleanup
from pathlib import Path

from app.contracts.web_push import PushOptions
from app.infra.executor import run_external_io, run_workspace
from app.infra.notifications.web_push import WebPushClient
from app.infra.persistence.web_push_repository import WebPushRepository
from app.services.chart_price_alert_runtime import ChartPriceAlertRuntime
from app.services.chart_technical_alert_runtime import ChartTechnicalAlertRuntime
from app.services.periodic_task import PeriodicTask
from app.infra.notifications.alert_delivery import AlertMailClient, AlertWebhookClient, DeliveryFailure
from app.services.push_subscriptions import PushSubscriptions
from config import settings


class WebPushRuntime:
    def __init__(
        self,
        root: Path,
        market,
        *,
        subject: str,
        sender=None,
        max_symbols=128,
        technical=None,
        mail=None,
        webhook=None,
        require_email_verification=None,
    ):
        self.repository = WebPushRepository(root)
        self.key_path = root / "vapid-private.pem"
        self.subject, self.sender, self.max_symbols = subject, sender, max_symbols
        self.client = WebPushClient(self.key_path, subject)
        self.mail = mail or AlertMailClient(
            host=settings.ALERT_SMTP_HOST,
            port=settings.ALERT_SMTP_PORT,
            mode=settings.ALERT_SMTP_MODE,
            username=settings.ALERT_SMTP_USERNAME,
            password=settings.ALERT_SMTP_PASSWORD,
            sender=settings.ALERT_SMTP_FROM,
        )
        self.webhook = webhook or AlertWebhookClient(require_public=settings.PUBLIC_SITE)
        self.require_email_verification = (
            settings.PUBLIC_SITE if require_email_verification is None else require_email_verification
        )
        self.local_source = None
        self.local_lock = asyncio.Lock()
        self.prices = ChartPriceAlertRuntime(self.repository, market)
        self.technical = ChartTechnicalAlertRuntime(self.repository, technical) if technical is not None else None
        self.periodic = PeriodicTask("web-push-delivery", self.deliver_once, lambda: 5)
        self.delivery_lock = asyncio.Lock()
        self.subscriptions = PushSubscriptions(
            self.repository, market, local_ready=lambda: self.local_source is not None,
            technical_ready=lambda: self.technical is not None, email_ready=lambda: self.mail.ready,
            import_local_events=self.import_local_events, max_symbols=self.max_symbols,
            require_email_verification=self.require_email_verification,
        )

    def options(self):
        return PushOptions(
            publicKey=self.client.public_key(),
            technical=self.technical is not None,
            emailConfigured=bool(self.mail.ready),
            emailVerification=self.require_email_verification,
        )

    def monitor_health(self):
        states = {"push_delivery": self.periodic.health(), "push_prices": self.prices.health()}
        if self.technical is not None:
            states["push_technical"] = self.technical.health()
        return states

    async def start(self):
        if getattr(self, "_cleanup", None) is not None:
            await self._cleanup.close()
            self._cleanup = None
        await self.prices.start()
        if self.technical is not None:
            await self.technical.start()
        await self.periodic.start()

    async def close(self):
        if getattr(self, "_cleanup", None) is None:
            actions = [("push.delivery", self.periodic.shutdown)]
            if self.technical is not None:
                actions.append(("push.technical", self.technical.shutdown))
            actions.append(("push.prices", self.prices.shutdown))
            self._cleanup = AsyncCleanup(actions)
        await self._cleanup.close()

    def _send(self, row):
        return self.client.send(row)

    async def request_email_verification(self, device, token, email):
        if not self.mail.ready:
            raise ValueError("发件邮箱尚未配置")
        code = f"{secrets.randbelow(1000000):06d}"
        challenge = await run_workspace(
            lambda: self.repository.begin_email_verification(
                device, token, email, code, global_limit=settings.ALERT_EMAIL_VERIFICATION_LIMIT
            )
        )
        await run_external_io(
            lambda: self.mail.send(
                email, "OpenTrading 邮箱验证码", f"验证码：{code}\n有效时间：10 分钟。", challenge.id
            )
        )
        return challenge

    async def import_local_events(self):
        if self.local_source is None:
            return
        async with self.local_lock:
            forward, recheck, through = await run_workspace(self.repository.local_cursor)
            read_page = self.local_source.list_chart_delivery_events
            for _ in range(5):
                events = await run_database(lambda: read_page(*forward, 100))
                if not events:
                    break
                await run_workspace(lambda: self.repository.import_local_events(events))
                forward = events[-1]["createdAt"], events[-1]["id"]
                if len(events) < 100:
                    break

            # A transaction can commit behind our cursor. Sweep one bounded page
            # toward a fixed endpoint per pass so new arrivals cannot starve old gaps.
            if through > (datetime(1970, 1, 1), ""):
                page = await run_database(lambda: read_page(*recheck, 100))
                older = [row for row in page if (row["createdAt"], row["id"]) <= through]
                finished = len(older) < 100 or (older[-1]["createdAt"], older[-1]["id"]) == through
                await run_workspace(lambda: self.repository.import_local_events(
                    older, recheck_until=through, finished=finished,
                ))

    async def deliver_once(self):
        async with self.delivery_lock:
            await self.import_local_events()
            now = int(time.time() * 1000)
            rows = await run_workspace(lambda: self.repository.pending(now))
            remote = await run_workspace(lambda: self.repository.pending_remote(now))
            if not rows and not remote:
                return
            if rows:
                await run_workspace(self.options)
            # Keep delivery bounded; retries retain the same event ID and OS tag.
            semaphore = asyncio.Semaphore(2 if remote else 4)

            async def deliver(row):
                async with semaphore:
                    if now - row["created_at"] > 86400000:
                        await run_workspace(lambda: self.repository.delivered(row["id"], now))
                        return
                    try:
                        await run_external_io(lambda: (self.sender or self._send)(row))
                    except Exception as exc:
                        status = getattr(getattr(exc, "response", None), "status_code", None)
                        await run_workspace(
                            lambda: self.repository.failed(
                                row["id"], now, expired=status in (404, 410), subscription=row["subscription"]
                            )
                        )
                    else:
                        await run_workspace(lambda: self.repository.delivered(row["id"], now))

            remote_slots = asyncio.Semaphore(2 if rows else 4)

            async def deliver_remote(row):
                async with remote_slots:
                    payload = json.loads(row["payload"])
                    event = payload["event"]
                    try:
                        if row["channel"] == "webhook":
                            await run_external_io(
                                lambda: self.webhook.send(payload["destination"], event, payload["metadata"])
                            )
                        else:
                            await run_external_io(
                                lambda: self.mail.send(payload["destination"], event["title"], event["body"], row["id"])
                            )
                    except (DeliveryFailure, ValueError) as cause:
                        await run_workspace(
                            lambda cause=cause: self.repository.remote_failed(
                                row["id"],
                                now,
                                message=str(cause),
                                retryable=getattr(cause, "retryable", False),
                                retry_after=getattr(cause, "retry_after", 5),
                            )
                        )
                    except Exception:
                        await run_workspace(
                            lambda: self.repository.remote_failed(
                                row["id"], now, message="通知发送失败，请检查目标设置"
                            )
                        )
                    else:
                        await run_workspace(lambda: self.repository.remote_sent(row["id"], now))

            await asyncio.gather(*(deliver(row) for row in rows), *(deliver_remote(row) for row in remote))
