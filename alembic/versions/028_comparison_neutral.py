"""Add the neutral-zone sleeve to the existing comparison curve."""
from alembic import op
import sqlalchemy as sa

revision = "028_comparison_neutral"
down_revision = "027_comparison_ema20"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("strategy_comparison_points") as batch:
        batch.add_column(sa.Column("neutral", sa.Float(), nullable=True))


def downgrade():
    raise RuntimeError("策略权益记录需要保留，请先制定明确的数据迁移方案")
