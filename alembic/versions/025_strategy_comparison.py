"""Persist the explicitly started forward strategy comparison and paper ledger."""
from alembic import op
import sqlalchemy as sa

revision = "025_strategy_comparison"
down_revision = "024_retire_legacy_tools"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table("strategy_comparison_runs",
        sa.Column("id", sa.String(40), primary_key=True),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("started_at", sa.BigInteger(), nullable=False),
        sa.Column("updated_at", sa.BigInteger(), nullable=False),
        sa.Column("stopped_at", sa.BigInteger(), nullable=True),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("state", sa.JSON(), nullable=False),
        sa.Column("last_error", sa.Text(), nullable=True))
    op.create_table("strategy_comparison_points",
        sa.Column("run_id", sa.String(40), sa.ForeignKey("strategy_comparison_runs.id"), primary_key=True),
        sa.Column("bucket", sa.BigInteger(), primary_key=True),
        sa.Column("time", sa.BigInteger(), nullable=False),
        sa.Column("donchian", sa.Float(), nullable=False),
        sa.Column("momentum", sa.Float(), nullable=False),
        sa.Column("buy_hold", sa.Float(), nullable=False))
    op.create_table("strategy_comparison_fills",
        sa.Column("run_id", sa.String(40), sa.ForeignKey("strategy_comparison_runs.id"), primary_key=True),
        sa.Column("sequence", sa.Integer(), primary_key=True),
        sa.Column("sleeve", sa.String(20), nullable=False),
        sa.Column("time", sa.BigInteger(), nullable=False),
        sa.Column("side", sa.String(8), nullable=False),
        sa.Column("kind", sa.String(8), nullable=False),
        sa.Column("price", sa.Float(), nullable=False),
        sa.Column("quantity", sa.Float(), nullable=False),
        sa.Column("fee", sa.Float(), nullable=False),
        sa.Column("reason", sa.String(32), nullable=False),
        sa.Column("realized_pnl", sa.Float(), nullable=True),
        sa.Column("equity", sa.Float(), nullable=False))
    op.create_index("ix_strategy_comparison_fills_time", "strategy_comparison_fills", ["run_id", "time"])


def downgrade():
    # A schema downgrade must not silently erase an accumulated paper ledger.
    raise RuntimeError("策略跟踪账本需要保留，请先制定明确的数据迁移方案")
