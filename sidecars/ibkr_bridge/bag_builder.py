"""IBKR BAG / single-leg order builder enforcing the 3 inviolable IBKR invariants.

Invariants enforced:
1. Multi-leg combos (`N >= 2`):
   - Always `Contract(secType="BAG", exchange="SMART", currency="USD")` with `ComboLeg`s
     carrying the real desired leg direction (`BUY` / `SELL`) and GCD-reduced ratios.
   - Always `Order.action = "BUY"` with signed `lmtPrice = floor_to_tick(limitNetDebitMicros) / 1_000_000`
     (positive = pay net debit, negative = receive net credit, 0 = even).
   Single-leg (`N == 1`):
   - Uses direct `Option`/`Stock` contract (never `BAG`), `Order.action = 'BUY'` or `'SELL'`,
     and strictly positive `lmtPrice` rounded conservatively via `FLOOR` in `NetDebitMicros`
     (`side == 'buy'` -> `floor(debit) / 1e6`; `side == 'sell'` -> `abs(floor(credit)) / 1e6`).
2. Combos `> 2` legs (and default `GUARANTEED_ONLY` for all multi-leg combos):
   - Strictly forbids `NonGuaranteed=1` (`smartComboRoutingParams` must never contain
     `TagValue("NonGuaranteed", "1")`).
3. Supports `tif` (`DAY`/`GTC`/`IOC`/`GTD` + `goodTillDate` UTC), `ocaGroup` (`ocaType = 1`
   Cancel with Block), native `PriceCondition`, and `whatIf = True` pre-trade probe.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from functools import reduce
import math
from typing import Any

from .contract_mapper import ResolvedContract
from .ib_types import Bag, ComboLeg, Contract, IbkrBridgeError, LimitOrder, Order, PriceCondition, TagValue

VALID_TIFS = frozenset({"DAY", "GTC", "IOC", "GTD"})
COMBO_DEFAULT_TICK_MICROS = 10_000  # $0.01 standard SMART COB increment


@dataclass(frozen=True)
class LegSpecInput:
    resolved: ResolvedContract
    side: str  # "buy" | "sell"
    ratio_qty: int


@dataclass(frozen=True)
class NativePriceConditionInput:
    con_id: int
    exchange: str
    is_more: bool
    price: float
    conjunction: str = "AND"  # "AND" | "OR"
    trigger_method: int = 0


@dataclass(frozen=True)
class BuiltIbkrOrder:
    contract: Contract
    order: Order
    rounded_limit_net_debit_micros: int
    effective_tick_micros: int
    effective_qty: int
    ratio_gcd: int


def floor_to_tick_micros(value_micros: int, tick_micros: int) -> int:
    """Conservative rounding toward -infinity in NetDebitMicros convention.

    - Debit (`> 0`): never pays more debit than requested (`+$1.234` @ `$0.05` -> `+$1.20`).
    - Credit (`< 0`): never accepts less credit than requested (`-$1.234` @ `$0.05` -> `-$1.25`).
    """
    if tick_micros <= 0:
        raise IbkrBridgeError("INVALID_TICK_SIZE", f"Tick size must be > 0, got {tick_micros}")
    return (value_micros // tick_micros) * tick_micros


def format_ibkr_good_till_date_utc(expire_at_utc_ms: int) -> str:
    if expire_at_utc_ms <= 0:
        raise IbkrBridgeError("INVALID_ORDER_INTENT", "GTD requires positive expireAtUtcMs")
    dt = datetime.fromtimestamp(expire_at_utc_ms / 1000.0, tz=timezone.utc)
    return dt.strftime("%Y%m%d %H:%M:%S UTC")


def build_ibkr_order(
    *,
    underlying: str,
    legs: list[LegSpecInput],
    qty: int,
    limit_net_debit_micros: int,
    time_in_force: str = "DAY",
    expire_at_utc_ms: int | None = None,
    oca_group_id: str | None = None,
    native_price_conditions: list[NativePriceConditionInput] | None = None,
    client_order_id: str = "",
    what_if: bool = False,
    non_guaranteed: bool = False,
    combo_tick_micros: int | None = None,
) -> BuiltIbkrOrder:
    if not legs or len(legs) > 4:
        raise IbkrBridgeError(
            "INVALID_ORDER_INTENT",
            f"Expected 1..4 order legs, got {len(legs)}",
        )
    if qty <= 0:
        raise IbkrBridgeError("INVALID_ORDER_INTENT", f"Order qty must be > 0, got {qty}")
    tif = time_in_force.strip().upper()
    if tif not in VALID_TIFS:
        raise IbkrBridgeError("INVALID_ORDER_INTENT", f"Unsupported timeInForce: {time_in_force!r}")
    if tif == "GTD" and expire_at_utc_ms is None:
        raise IbkrBridgeError("INVALID_ORDER_INTENT", "GTD order requires expireAtUtcMs")

    for leg in legs:
        if not leg.resolved.is_standard:
            raise IbkrBridgeError(
                "NON_STANDARD_OR_BINARY_CONTRACT",
                f"Non-standard leg rejected: {leg.resolved.symbol}",
            )
        if leg.side not in ("buy", "sell"):
            raise IbkrBridgeError("INVALID_ORDER_INTENT", f"Invalid leg side: {leg.side!r}")
        if leg.ratio_qty <= 0:
            raise IbkrBridgeError("INVALID_ORDER_INTENT", f"Invalid ratioQty: {leg.ratio_qty}")

    # Invariant 2: Strictly forbid NonGuaranteed=1 for combos > 2 legs (and default GUARANTEED_ONLY)
    if len(legs) > 2 and non_guaranteed:
        raise IbkrBridgeError(
            "INVALID_ORDER_INTENT",
            "NonGuaranteed=1 is strictly forbidden for combos with > 2 legs (GUARANTEED_ONLY enforced)",
        )
    if len(legs) >= 2 and non_guaranteed:
        raise IbkrBridgeError(
            "INVALID_ORDER_INTENT",
            "GUARANTEED_ONLY is strictly enforced for multi-leg combos",
        )

    if len(legs) == 1:
        single = legs[0]
        tick_micros = single.resolved.tick_for_price_micros(abs(limit_net_debit_micros))
        rounded_net_debit = floor_to_tick_micros(limit_net_debit_micros, tick_micros)
        if single.side == "buy":
            if limit_net_debit_micros <= 0 or rounded_net_debit <= 0:
                raise IbkrBridgeError(
                    "INVALID_ORDER_INTENT",
                    "Single-leg BUY requires positive limitNetDebitMicros after conservative rounding",
                )
            order_action = "BUY"
            lmt_price = rounded_net_debit / 1_000_000
        else:
            if limit_net_debit_micros >= 0 or rounded_net_debit >= 0:
                raise IbkrBridgeError(
                    "INVALID_ORDER_INTENT",
                    "Single-leg SELL requires negative limitNetDebitMicros (positive credit)",
                )
            order_action = "SELL"
            lmt_price = abs(rounded_net_debit) / 1_000_000

        contract = single.resolved.to_contract()
        effective_qty = qty * single.ratio_qty
        ratio_gcd = single.ratio_qty
        effective_tick = tick_micros
    else:
        # Invariant 1: Multi-leg BAG combo with Order.action = 'BUY' ALWAYS and signed lmtPrice
        ratios = [leg.ratio_qty for leg in legs]
        ratio_gcd = reduce(math.gcd, ratios)
        effective_qty = qty * ratio_gcd
        combo_legs: list[ComboLeg] = []
        for leg in legs:
            combo_legs.append(
                ComboLeg(
                    conId=leg.resolved.con_id,
                    ratio=leg.ratio_qty // ratio_gcd,
                    action="BUY" if leg.side == "buy" else "SELL",
                    exchange="SMART",
                )
            )
        contract = Bag(
            symbol=underlying.strip().upper(),
            exchange="SMART",
            currency="USD",
            comboLegs=combo_legs,
        )
        if combo_tick_micros is not None and combo_tick_micros > 0:
            effective_tick = combo_tick_micros
        else:
            leg_ticks = [leg.resolved.tick_for_price_micros(abs(limit_net_debit_micros)) for leg in legs]
            effective_tick = max(COMBO_DEFAULT_TICK_MICROS, min(leg_ticks))
        rounded_net_debit = floor_to_tick_micros(limit_net_debit_micros, effective_tick)
        order_action = "BUY"
        lmt_price = rounded_net_debit / 1_000_000

    order = LimitOrder(
        action=order_action,
        totalQuantity=float(effective_qty),
        lmtPrice=lmt_price,
    )
    order.tif = tif
    if tif == "GTD" and expire_at_utc_ms is not None:
        order.goodTillDate = format_ibkr_good_till_date_utc(expire_at_utc_ms)
    if oca_group_id:
        order.ocaGroup = oca_group_id
        order.ocaType = 1  # Cancel with Block
    if client_order_id:
        order.orderRef = client_order_id
    order.whatIf = bool(what_if)
    order.transmit = True

    if len(legs) >= 2:
        # Explicitly guarantee NonGuaranteed=1 is NEVER present
        order.smartComboRoutingParams = []
        assert not any(
            isinstance(tv, TagValue) and tv.tag == "NonGuaranteed" and str(tv.value) == "1"
            for tv in order.smartComboRoutingParams
        )

    if native_price_conditions:
        conds: list[Any] = []
        for cond in native_price_conditions:
            if not math.isfinite(cond.price) or cond.price <= 0:
                raise IbkrBridgeError("INVALID_ORDER_INTENT", f"Invalid PriceCondition price: {cond.price}")
            conj = "a" if cond.conjunction.upper() == "AND" else "o"
            pc = PriceCondition(
                condType=1,
                conjunction=conj,
                isMore=bool(cond.is_more),
                price=float(cond.price),
                conId=int(cond.con_id),
                exch=cond.exchange or "SMART",
                triggerMethod=int(cond.trigger_method),
            )
            conds.append(pc)
        order.conditions = conds

    return BuiltIbkrOrder(
        contract=contract,
        order=order,
        rounded_limit_net_debit_micros=rounded_net_debit,
        effective_tick_micros=effective_tick,
        effective_qty=effective_qty,
        ratio_gcd=ratio_gcd,
    )
