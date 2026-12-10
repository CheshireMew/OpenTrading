"""Index time ranges and persist incremental visual curve summaries."""
from alembic import op
import sqlalchemy as sa

revision = "029_comparison_curve_summaries"
down_revision = "028_comparison_neutral"
branch_labels = depends_on = None


def upgrade():
    op.create_index("ix_strategy_comparison_points_time", "strategy_comparison_points", ["run_id", "time"])
    op.create_table("strategy_comparison_curve_state",
        sa.Column("run_id", sa.String(40), sa.ForeignKey("strategy_comparison_runs.id"), primary_key=True),
        sa.Column("version", sa.Integer(), nullable=False))
    op.create_table("strategy_comparison_curve_summaries",
        sa.Column("run_id", sa.String(40), sa.ForeignKey("strategy_comparison_runs.id"), primary_key=True),
        sa.Column("level", sa.Integer(), primary_key=True),
        sa.Column("bucket", sa.BigInteger(), primary_key=True),
        sa.Column("points", sa.JSON(), nullable=False))


def downgrade():
    raise RuntimeError("请先制定保留原始权益记录的迁移方案")
