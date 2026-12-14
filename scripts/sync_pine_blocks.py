"""Keep standalone Pine scripts in sync without introducing runtime imports.

Maintain shared sections in the first script in each rule. Edit signals and
parameters in the individual scripts. Run python -m scripts.sync_pine_blocks
--check to detect drift or --write to propagate deliberate shared edits.
Only the named sections are managed. The selected historical snapshots and
personal research scripts do not participate.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "strategies" / "pine"


@dataclass(frozen=True)
class Block:
    source: str
    targets: tuple[str, ...]
    first: str
    last: str | None = None

    def bounds(self, lines: list[str], script: str) -> slice:
        def locate(prefix: str) -> int:
            matches = [i for i, line in enumerate(lines) if line.startswith(prefix)]
            if len(matches) != 1:
                raise ValueError(f"{script} requires one boundary starting with {prefix!r}")
            return matches[0]

        start = locate(self.first)
        end = len(lines) if self.last is None else locate(self.last) + 1
        if start >= end:
            raise ValueError(f"{script} has out-of-order boundaries for {self.first!r}")
        return slice(start, end)


def rules():
    # Signals differ between live trend strategies, as do some chart labels.
    live = "btc_aroon_v2_4h_live", ("btc_supertrend_4h_live",)
    yield Block(*live, "stepMs =", "        entryDistance :=")
    yield Block(*live, "            shortConsumed :=", "plot(showStop ?")
    yield Block(*live, "plot(e1,")

    # Independent baseline studies have one execution model. Selected versions
    # have separate optimizations and are kept outside this family.
    trends = "independent_trends/btc_independent_"
    others = tuple(trends + name for name in ("dmi", "ichimoku", "kama", "psar", "regression", "supertrend"))
    yield Block(trends + "aroon", others, "stepMs =")

    ema = "btc_ema20_5m_"
    hourly = ema + "hour_original", (ema + "pullback_reclaim",)
    directional = ema + "directional_swing", (ema + "near_turn",)
    # Rules are applied in dependency order so nested blocks stay consistent.
    yield Block(hourly[0], (directional[0],), "// varip", "            signalATR :=")
    yield Block(hourly[0], (directional[0],), "// 在图表数据窗口", "plot(signalATR,")
    yield Block(*hourly, "int emaLength =", "    runtime.error(")
    yield Block(*hourly, "var int hourBucket =", "    bool ready = backgroundReady")
    yield Block(*hourly, "    float hourDelta =", "plot(signalATR,")
    yield Block(*directional, "float nearATR =", "var int atrSeedCount =")
    yield Block(*directional, "var bool previousNear =", "    if side != 0")
    yield Block(*directional, "    if side == 0 and qualified")

    cta = "btc_cta_4h_"
    adaptive = cta + "adaptive_atr", ("btc_cta_adaptive_atr",)
    yield Block(*adaptive, "// Changes from", "trailMultiple =")
    yield Block(*adaptive, "ready = barstate", "    longStop =")
    yield Block(*adaptive, "if strategy.position_size == 0 and ready and strategy.equity")
    momentum = cta + "time_series_momentum"
    squeeze = cta + "squeeze_breakout"
    pullback = cta + "trend_pullback"
    position = "position = strategy.position_size"
    yield Block(momentum, (squeeze, pullback), position)
    yield Block(momentum, (momentum + "_confirmed",), "longExit = longVotes")
    yield Block(momentum + "_combined", (momentum + "_wide_trail",), "direction = longSignal")
    v2 = squeeze + "_v2"
    yield Block(v2, (squeeze,), "mid = ta.sma", "if not squeezed and bar_index <= armedUntil")
    yield Block(v2, (squeeze + "_v3",), "atr = ta.atr", "if (direction > 0 and close <= ema200)")
    yield Block(v2, (squeeze + "_v3", pullback + "_v2"), position)
    yield Block(v2, (momentum + "_v2", pullback + "_v3"), position, 'strategy.exit("S-Stop"')


def render(root: Path = ROOT) -> dict[Path, bytes]:
    """Validate all boundaries before writing. Keep each script's own newline convention."""
    files: dict[str, list[str]] = {}
    originals: dict[str, bytes] = {}
    for rule in rules():
        for name in (rule.source, *rule.targets):
            if name not in files:
                raw = originals[name] = (root / (name + ".pine")).read_bytes()
                files[name] = raw.decode("utf-8").splitlines()
        source = files[rule.source]
        shared = source[rule.bounds(source, rule.source)]
        for name in rule.targets:
            target = files[name]
            target[rule.bounds(target, name)] = shared

    changes = {}
    for name, original in originals.items():
        newline = b"\r\n" if b"\r\n" in original else b"\n"
        updated = newline.join(line.encode("utf-8") for line in files[name])
        if original.endswith(b"\n"):
            updated += newline
        if updated != original:
            changes[root / (name + ".pine")] = updated
    return changes


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="List drift without changing scripts (default)")
    mode.add_argument("--write", action="store_true", help="Refresh shared blocks in standalone scripts")
    args = parser.parse_args()
    changes = render()
    for path, content in changes.items():
        print(path.relative_to(ROOT))
        if args.write:
            path.write_bytes(content)
    return int(bool(changes) and not args.write)


if __name__ == "__main__":
    raise SystemExit(main())
