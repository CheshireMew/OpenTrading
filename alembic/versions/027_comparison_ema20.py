"""Add independent five-minute EMA20 equity samples without resetting old runs."""
from alembic import op
import sqlalchemy as sa

revision = "027_comparison_ema20"
down_revision = "026_comparison_trends"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("strategy_comparison_points") as batch:
        batch.add_column(sa.Column("ema20_5m", sa.Float(), nullable=True))
        for name in ("donchian", "momentum", "buy_hold"):
            batch.alter_column(name, existing_type=sa.Float(), nullable=True)


def downgrade():
    raise RuntimeError("策略权益记录需要保留，请先制定明确的数据迁移方案")
