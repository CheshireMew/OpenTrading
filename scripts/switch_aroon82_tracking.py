"""Switch only an unused live Aroon sleeve to82;never replay past transactions."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--warmup-json", type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    from config import settings
    from app.domain.selected_comparison import PROFILE_IDS, prepare_unused_aroon82
    from app.infra.db.database import build_database_runtime
    from app.infra.persistence.strategy_comparison_repository import StrategyComparisonRepository

    database = build_database_runtime(settings)
    try:
        repo = StrategyComparisonRepository(database)
        row = repo.read()
        if row is None:
            print(json.dumps(dict(status="not_started", changed=False)))
            return
        if row["state"].get("profiles") == PROFILE_IDS:
            print(json.dumps(dict(status="already82", changed=False, started_at=row["started_at"])))
            return
        if args.warmup_json is None:
            raise ValueError("需要当前已收盘时刻的指标准备行情")
        warmup = json.loads(args.warmup_json.read_text("utf-8"))
        replacement = prepare_unused_aroon82(row["state"], warmup)
        if args.apply:
            after = repo.install_unused_aroon82(row["version"], replacement)
        else:
            after = row
        print(
            json.dumps(
                dict(
                    status="switched" if args.apply else "ready",
                    changed=args.apply,
                    started_at=after["started_at"],
                    version=after["version"],
                    threshold=82,
                    capital="full_account",
                    replayed_fills=0,
                    other_accounts_unchanged=True,
                ),
                ensure_ascii=False,
            )
        )
    finally:
        database.dispose()


if __name__ == "__main__":
    main()
