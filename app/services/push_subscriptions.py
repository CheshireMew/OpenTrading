"""Validate and commit device subscriptions on the workspace executor."""
from app.infra.executor import run_workspace
from app.infra.persistence.web_push_repository import PushDeviceNotFound as PushDeviceNotFound
from app.services.web_push_rules import validate_push_rules


class PushSubscriptions:
    def __init__(self, repository, market, *, local_ready, technical_ready, email_ready,
                 import_local_events, max_symbols, require_email_verification):
        self.repository = repository
        self.market = market
        self.local_ready = local_ready
        self.technical_ready = technical_ready
        self.email_ready = email_ready
        self.import_local_events = import_local_events
        self.max_symbols = max_symbols
        self.require_email_verification = require_email_verification

    async def save(self, device, token, body):
        if len({rule.id for rule in body.rules}) != len(body.rules):
            raise ValueError("推送规则 ID 不能重复")
        if any(rule.local for rule in body.rules) and not self.local_ready():
            raise ValueError("本地警报通知来源尚未就绪")
        await self.import_local_events()
        if any(rule.kind == "technical" for rule in body.rules) and not self.technical_ready():
            raise ValueError("技术警报后台监测尚未就绪")
        if any(rule.remote and rule.remote.email for rule in body.rules) and not self.email_ready():
            raise ValueError("发件邮箱尚未配置")
        symbols = await validate_push_rules(body, self.market, max_symbols=self.max_symbols)
        return await run_workspace(
            lambda: self.repository.save(
                device,
                token,
                body,
                max_symbols=self.max_symbols,
                require_email_verification=self.require_email_verification,
                symbols=symbols,
            )
        )

    async def state(self, device, token):
        return await run_workspace(lambda: self.repository.state(device, token))

    async def pause(self, device, token):
        return await run_workspace(lambda: self.repository.pause(device, token))

    async def remove(self, device, token):
        await run_workspace(lambda: self.repository.remove(device, token))

    async def confirm_email(self, device, token, challenge, code):
        return await run_workspace(lambda: self.repository.confirm_email(device, token, challenge, code))

    async def delivery_page(self, device, token, *, rule_id, before, limit):
        return await run_workspace(
            lambda: self.repository.delivery_page(device, token, rule_id=rule_id, before=before, limit=limit)
        )

    async def retry_delivery(self, device, token, delivery):
        return await run_workspace(lambda: self.repository.retry_delivery(device, token, delivery))
