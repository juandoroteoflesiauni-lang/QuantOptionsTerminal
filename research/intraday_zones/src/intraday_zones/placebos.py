"""Causal placebo books and contrasts paired on market date, independent of touch bar."""

from collections import defaultdict
from collections.abc import Sequence
from datetime import date
from math import fsum, inf, isfinite
from typing import NamedTuple

from .levels import AVWAP, GAP, PD, VP, SessionLevels, Zone
from .pit import Session


TRANSFER = "CROSS_SESSION_TRANSFER"
MIRROR = "EXACT_MIRROR"
_MIRROR_FAMILIES = frozenset((VP, PD, GAP))


class Observation(NamedTuple):
    trade_date: date
    value: float
    time_block: int | None = None


class PairedDelta(NamedTuple):
    trade_date: date
    time_block: int | None
    delta: float
    n_real: int
    n_placebo: int


def _excluded(candidate: Zone, real: Sequence[Zone], threshold: float, all_families: bool) -> bool:
    return any(
        (all_families or z.family == candidate.family)
        and max(0.0, candidate.lower - z.upper, z.lower - candidate.upper) <= threshold
        for z in real
    )


def _opening(session: Session) -> float | None:
    if session.safe and session.bars and session.bars[0].bucket_id == 0:
        value = session.bars[0].open
        if isfinite(value) and value > 0:
            return value
    return None


def build_placebo_levels(
    session: Session, real: SessionLevels, atr: float, method: str, *,
    donor: Session | None = None, donor_levels: SessionLevels | None = None, donor_atr: float | None = None,
    prior: Session | None = None,
    exclude_all_families: bool = False,
) -> SessionLevels:
    """Replay donor levels at the same bucket and anchor the gap edge to the prior close."""
    if method not in (MIRROR, TRANSFER) or not real.belongs_to(session):
        raise ValueError("invalid placebo configuration")
    opening = _opening(session)
    empty = SessionLevels(session.symbol, session.trade_date, session.market_index,
                          ((),) * session.expected_bars)
    if opening is None or not isfinite(atr) or atr <= 0:
        return empty
    if method == TRANSFER:
        if donor is None and donor_levels is None and donor_atr is None:
            return empty
        if (
            donor is None or donor_levels is None or donor_atr is None
            or not donor_levels.belongs_to(donor) or donor.symbol != session.symbol
            or donor.market_index != session.market_index - 21 or donor.trade_date >= session.trade_date
        ):
            raise ValueError("transfer requires the same symbol at market session D-21")
        previous_open = _opening(donor)
        if previous_open is None or not isfinite(donor_atr) or donor_atr <= 0:
            return empty
        ratio = atr / donor_atr
        if not isfinite(ratio):
            return empty
    # The donor opening has zero offset from itself. For its gap edge, carry
    # the donor's signed overnight move from the recipient's verified prior close.
    prior_close = None
    if (
        method == TRANSFER and prior is not None and prior.symbol == session.symbol
        and prior.market_index == session.market_index - 1
        and prior.safe and prior.complete and session.safe
        and prior.price_split_factor == 1.0 == session.price_split_factor
    ):
        prior_close = prior.bars[-1].close
    buckets: list[tuple[Zone, ...]] = [()]
    for t, actual in enumerate(real.by_bucket[1:], 1):
        controls = []
        if method == MIRROR:
            for z in actual:
                if z.family in _MIRROR_FAMILIES and max(z.lower - opening, opening - z.upper) >= 0.375 * atr:
                    controls.append(Zone(z.family, z.name, 2 * opening - z.upper, 2 * opening - z.lower))
        else:
            # A donor early close ends its dynamic AVWAP path. Frozen levels remain valid.
            within_donor = t < len(donor_levels.by_bucket)
            source = donor_levels.by_bucket[t] if within_donor else donor_levels.by_bucket[-1]
            donor_fill = None
            if prior_close is not None:
                donor_fill = next((z.lower for z in source if z.family == GAP and z.name == "GAP_FILL"), None)
            for z in source:
                if z.family == GAP and z.name == "GAP_EDGE":
                    if donor_fill is not None:
                        edge = prior_close + (previous_open - donor_fill) * ratio
                        controls.append(Zone(GAP, z.name, edge, edge))
                elif within_donor or z.family != AVWAP:
                    controls.append(Zone(z.family, z.name, opening + (z.lower - previous_open) * ratio,
                                         opening + (z.upper - previous_open) * ratio))
        accepted = tuple(z for z in controls if 0 < z.lower <= z.upper < inf
                         and not _excluded(z, actual, 0.05 * atr, exclude_all_families))
        buckets.append(accepted)
    return SessionLevels(session.symbol, session.trade_date, session.market_index, tuple(buckets))


def paired_date_contrast(
    real: Sequence[Observation], placebo: Sequence[Observation], *, by_time_block: bool = False,
) -> tuple[PairedDelta, ...]:
    """Difference of finite event means by common date, optionally by identical time block."""
    def collect(series):
        groups = defaultdict(list)
        for observation in series:
            if isfinite(observation.value):
                block = observation.time_block if by_time_block else None
                groups[observation.trade_date, block].append(observation.value)
        return groups

    observed, controls = collect(real), collect(placebo)
    common = sorted(observed.keys() & controls.keys(),
                    key=lambda key: (key[0], -1 if key[1] is None else key[1]))
    result = []
    for key in common:
        observed_values, control_values = observed[key], controls[key]
        n_real, n_control = len(observed_values), len(control_values)
        mean_real = fsum(y / n_real for y in observed_values)
        mean_control = fsum(y / n_control for y in control_values)
        result.append(PairedDelta(*key, mean_real - mean_control, n_real, n_control))
    return tuple(result)
