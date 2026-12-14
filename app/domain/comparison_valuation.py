"""Sequential account valuation on actual recorded quotes. No interpolation."""

from dataclasses import dataclass
from math import isclose, isfinite


def equity(account: dict, price: float) -> float:
    return account["cash"] + account["quantity"] * price


def observation_price(value, cash, quantity):
    if value is None or not quantity:
        return None
    price = (value - cash) / quantity
    return price if isfinite(price) and price > 0 else None


def benchmark_price(value, benchmark, *, missing, invalid):
    if not benchmark or value is None or not benchmark["quantity"]:
        raise ValueError(missing)
    price = observation_price(value, benchmark["cash"], benchmark["quantity"])
    if price is None:
        raise ValueError(invalid)
    return price


def updated_risk(peak, drawdown, value):
    peak = max(peak, value)
    return peak, max(drawdown, (1 - value / peak) * 100)


def mark_account(account: dict, price: float) -> None:
    account["peak"], account["max_drawdown_pct"] = updated_risk(
        account["peak"], account["max_drawdown_pct"], equity(account, price)
    )


@dataclass
class Valuation:
    cash: float
    quantity: float
    peak: float
    drawdown: float = 0.0

    @classmethod
    def initial(cls, capital):
        return cls(capital, 0.0, capital)

    def trade(self, side, quantity, price, fee, *, reverse=False):
        delta = quantity if side == "buy" else -quantity
        sign = -1 if reverse else 1
        self.cash -= sign * (delta * price + fee)
        self.quantity += sign * delta

    def mark(self, price):
        value = self.cash + self.quantity * price
        self.observe(value)
        return value

    def observe(self, value):
        self.peak, self.drawdown = updated_risk(self.peak, self.drawdown, value)

    def matches(self, account, *, tolerance=1e-9):
        return isclose(self.cash, account["cash"], rel_tol=tolerance, abs_tol=1e-6) and isclose(
            self.quantity, account["quantity"], rel_tol=tolerance, abs_tol=1e-10
        )

    def merge_risk(self, account):
        account["peak"] = max(account["peak"], self.peak)
        account["max_drawdown_pct"] = max(account["max_drawdown_pct"], self.drawdown)


class FillReplay:
    """Apply fills in execution order, including ties at the same observation."""

    def __init__(self, accounts, fills, *, reset_on_exit=False):
        self.accounts = accounts
        self.events = sorted(fills, key=lambda f: (f["time"], f["sequence"]))
        self.reset_on_exit = reset_on_exit
        self.cursor = 0

    @property
    def complete(self):
        return self.cursor == len(self.events)

    def advance(self, through):
        while not self.complete:
            fill = self.events[self.cursor]
            if fill["time"] > through:
                break
            account = self.accounts[fill["sleeve"]]
            account.trade(fill["side"], fill["quantity"], fill["price"], fill["fee"])
            if self.reset_on_exit and fill["kind"] == "exit":
                account.quantity = 0.0
            self.cursor += 1
