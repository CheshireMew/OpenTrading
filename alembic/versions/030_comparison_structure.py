"""Independent BTC hourly structure account."""
import sqlalchemy as sa
from alembic import op

revision = "030_comparison_structure"
down_revision = "029_comparison_curve_summaries"
branch_labels = depends_on = None


def upgrade():
    op.add_column("strategy_comparison_points", sa.Column("structure_1h", sa.Float(), nullable=True))


def downgrade():
    op.drop_column("strategy_comparison_points", "structure_1h")
