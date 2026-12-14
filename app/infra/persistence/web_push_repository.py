"""Device push entry point. Rule writes and outbox inserts share one SQLite transaction."""

from pathlib import Path

from app.infra.persistence.push_database import PushDatabase, PushDeviceNotFound as PushDeviceNotFound
from app.infra.persistence.push_devices import PushDeviceStore
from app.infra.persistence.push_rules import PushRuleStore
from app.infra.persistence.push_delivery import PushDeliveryStore
from app.infra.persistence.push_email import PushEmailStore


class WebPushRepository:
    def __init__(self, root: Path):
        database = PushDatabase(root)
        self.path = database.path
        self.connect = database.connect
        self.devices = PushDeviceStore(database)
        self.delivery = PushDeliveryStore(database)
        self.rules = PushRuleStore(database, self.delivery.enqueue)
        self.email = PushEmailStore(database, self.devices.read_state)

        self.state = self.devices.state
        self.save = self.devices.save
        self.remove = self.devices.remove
        self.pause = self.devices.pause

        self.pending = self.delivery.pending
        self.delivered = self.delivery.delivered
        self.failed = self.delivery.failed
        self.delivery_page = self.delivery.delivery_page
        self.pending_remote = self.delivery.pending_remote
        self.remote_sent = self.delivery.remote_sent
        self.remote_failed = self.delivery.remote_failed
        self.retry_delivery = self.delivery.retry_delivery
        self.local_cursor = self.delivery.local_cursor
        self.import_local_events = self.delivery.import_local_events

        self.list_enabled_alerts = self.rules.list_enabled_alerts
        self.record_alert_evaluation = self.rules.record_alert_evaluation
        self.record_technical_evaluation = self.rules.record_technical_evaluation
        self.record_price_error = self.rules.record_price_error
        self.record_technical_error = self.rules.record_technical_error

        self.begin_email_verification = self.email.begin_email_verification
        self.confirm_email = self.email.confirm_email
