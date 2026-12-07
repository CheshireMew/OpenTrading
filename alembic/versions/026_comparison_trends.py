"""Add equity samples for frozen Aroon v2 and legacy Supertrend."""
from alembic import op
import sqlalchemy as sa

revision = "026_comparison_trends"
down_revision = "025_strategy_comparison"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("strategy_comparison_points", sa.Column("aroon_v2", sa.Float(), nullable=True))
    op.add_column("strategy_comparison_points", sa.Column("supertrend", sa.Float(), nullable=True))


def downgrade():
    raise RuntimeError("策略权益记录需要保留，请先制定明确的数据迁移方案")
