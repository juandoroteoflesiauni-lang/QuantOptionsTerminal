"""Deterministic OCC <-> IBKR Contract / conId mapper with persistent SQLite cache.

Handles:
- Explicit `tradingClass` distinction: `SPX` (3rd Friday AM) vs `SPXW` (weekly/daily PM),
  `XSP`, `NDX`/`NDXP`, `RUT`/`RUTW`, and standard US equity/ETF options on `SMART`.
- Single cached lookup of `reqMarketRule(marketRuleId)` for `minTickMicros` ladders
  (with explicit `force_refresh=True` for IBKR error 110 single-retry recovery).
- Strict rejection of non-standard (`GME1`, adjusted multipliers != 100, additional
  underlyings) or binary contracts (`NON_STANDARD_OR_BINARY_CONTRACT`).
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
import inspect
import json
from pathlib import Path
import re
import sqlite3
import time
from typing import Any

from .ib_types import Contract, IbkrBridgeError, Option, Stock

OCC_REGEX = re.compile(r"^(?:O:)?([A-Z0-9.]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$")
NON_STANDARD_ROOT_SUFFIX_REGEX = re.compile(r"\d$")
STANDARD_EQUITY_REGEX = re.compile(r"^[A-Z][A-Z0-9.-]{0,9}$")

EUROPEAN_CASH_INDICES: dict[str, tuple[str, str, str]] = {
    # occ_root -> (ibkr_symbol, explicit_trading_class_or_auto, default_settlement_time)
    "SPX": ("SPX", "AUTO_SPX", "AM"),
    "SPXW": ("SPX", "SPXW", "PM"),
    "XSP": ("XSP", "XSP", "PM"),
    "NDX": ("NDX", "AUTO_NDX", "AM"),
    "NDXP": ("NDX", "NDXP", "PM"),
    "RUT": ("RUT", "AUTO_RUT", "AM"),
    "RUTW": ("RUT", "RUTW", "PM"),
}


@dataclass(frozen=True)
class ParsedOcc:
    compact_symbol: str
    root: str
    ibkr_symbol: str
    trading_class: str
    expiration_iso: str  # YYYY-MM-DD
    expiration_ibkr: str  # YYYYMMDD
    right: str  # C | P
    strike_micros: int
    exercise_style: str  # AMERICAN | EUROPEAN
    settlement_type: str  # PHYSICAL | CASH
    settlement_time: str  # AM | PM


@dataclass(frozen=True)
class PriceIncrementStep:
    low_edge_micros: int
    increment_micros: int


@dataclass(frozen=True)
class ResolvedContract:
    symbol: str
    asset_class: str  # US_OPTION | US_EQUITY
    con_id: int
    ibkr_symbol: str
    trading_class: str
    exchange: str
    currency: str
    expiration: str | None
    option_type: str | None
    strike_micros: int | None
    multiplier: int
    market_rule_id: int | None
    min_tick_micros: int
    price_increments: tuple[PriceIncrementStep, ...]
    exercise_style: str
    settlement_type: str
    settlement_time: str
    is_standard: bool

    def tick_for_price_micros(self, abs_price_micros: int) -> int:
        """Resolve dynamic tick size for a positive/unsigned price magnitude."""
        if not self.price_increments:
            return self.min_tick_micros
        mag = abs(abs_price_micros)
        chosen = self.min_tick_micros
        for step in self.price_increments:
            if mag >= step.low_edge_micros:
                chosen = step.increment_micros
            else:
                break
        return chosen if chosen > 0 else self.min_tick_micros

    def to_contract(self) -> Contract:
        if self.asset_class == "US_EQUITY":
            c = Stock(self.ibkr_symbol, self.exchange, self.currency)
            c.conId = self.con_id
            return c
        assert self.expiration is not None and self.option_type is not None and self.strike_micros is not None
        c = Option(
            symbol=self.ibkr_symbol,
            lastTradeDateOrContractMonth=self.expiration.replace("-", ""),
            strike=self.strike_micros / 1_000_000,
            right=self.option_type,
            exchange=self.exchange,
            multiplier=str(self.multiplier),
            currency=self.currency,
            tradingClass=self.trading_class,
        )
        c.conId = self.con_id
        return c

    def to_dto(self) -> dict[str, Any]:
        return {
            "symbol": self.symbol,
            "assetClass": self.asset_class,
            "underlying": self.ibkr_symbol,
            "ibkrConId": self.con_id,
            "tradingClass": self.trading_class,
            "exchange": self.exchange,
            "currency": self.currency,
            "expiration": self.expiration,
            "optionType": self.option_type,
            "strikeMicros": str(self.strike_micros) if self.strike_micros is not None else None,
            "multiplier": self.multiplier,
            "marketRuleId": self.market_rule_id,
            "minTickMicros": str(self.min_tick_micros),
            "priceIncrements": [
                {
                    "lowEdgeMicros": str(s.low_edge_micros),
                    "incrementMicros": str(s.increment_micros),
                }
                for s in self.price_increments
            ],
            "exerciseStyle": self.exercise_style,
            "settlementType": self.settlement_type,
            "settlementTime": self.settlement_time,
            "isStandard": self.is_standard,
        }


def is_third_friday(year: int, month: int, day: int) -> bool:
    """True iff YYYY-MM-DD is the 3rd Friday of its month (monthly AM index expiry)."""
    return date(year, month, day).weekday() == 4 and 15 <= day <= 21


def parse_occ_symbol(raw_symbol: str) -> ParsedOcc:
    cleaned = raw_symbol.strip().upper()
    if cleaned.startswith("O:"):
        cleaned = cleaned[2:]
    match = OCC_REGEX.match(cleaned)
    if not match:
        raise IbkrBridgeError(
            "INVALID_CONTRACT_SPEC",
            f"Malformed OCC option symbol: {raw_symbol!r}",
        )
    root, yy, mm, dd, right, strike_raw = match.groups()
    if NON_STANDARD_ROOT_SUFFIX_REGEX.search(root):
        raise IbkrBridgeError(
            "NON_STANDARD_OR_BINARY_CONTRACT",
            f"Non-standard adjusted OCC root rejected: {root}",
        )
    year = 2000 + int(yy)
    month = int(mm)
    day = int(dd)
    try:
        date(year, month, day)
    except ValueError as exc:
        raise IbkrBridgeError(
            "INVALID_CONTRACT_SPEC",
            f"Invalid expiration date in OCC symbol: {raw_symbol!r}",
        ) from exc

    strike_micros = int(strike_raw) * 1_000
    if strike_micros <= 0:
        raise IbkrBridgeError(
            "INVALID_CONTRACT_SPEC",
            f"Non-positive strike in OCC symbol: {raw_symbol!r}",
        )

    exp_iso = f"{year:04d}-{month:02d}-{day:02d}"
    exp_ibkr = f"{year:04d}{month:02d}{day:02d}"

    if root in EUROPEAN_CASH_INDICES:
        ibkr_sym, tc_mode, _ = EUROPEAN_CASH_INDICES[root]
        if tc_mode == "AUTO_SPX":
            if is_third_friday(year, month, day):
                trading_class, settlement_time = "SPX", "AM"
            else:
                trading_class, settlement_time = "SPXW", "PM"
        elif tc_mode == "AUTO_NDX":
            if is_third_friday(year, month, day):
                trading_class, settlement_time = "NDX", "AM"
            else:
                trading_class, settlement_time = "NDXP", "PM"
        elif tc_mode == "AUTO_RUT":
            if is_third_friday(year, month, day):
                trading_class, settlement_time = "RUT", "AM"
            else:
                trading_class, settlement_time = "RUTW", "PM"
        else:
            trading_class = tc_mode
            settlement_time = "PM"
        exercise_style = "EUROPEAN"
        settlement_type = "CASH"
    else:
        ibkr_sym = root
        trading_class = root
        exercise_style = "AMERICAN"
        settlement_type = "PHYSICAL"
        settlement_time = "PM"

    return ParsedOcc(
        compact_symbol=cleaned,
        root=root,
        ibkr_symbol=ibkr_sym,
        trading_class=trading_class,
        expiration_iso=exp_iso,
        expiration_ibkr=exp_ibkr,
        right=right,
        strike_micros=strike_micros,
        exercise_style=exercise_style,
        settlement_type=settlement_type,
        settlement_time=settlement_time,
    )


def ibkr_contract_to_occ(contract: Any) -> str:
    """Translate an IBKR Option or Stock contract back into canonical OCC/ticker symbol."""
    sec_type = str(getattr(contract, "secType", "") or "").upper()
    symbol = str(getattr(contract, "symbol", "") or "").strip().upper()
    if sec_type == "STK":
        return symbol
    if sec_type != "OPT":
        raise IbkrBridgeError(
            "INVALID_CONTRACT_SPEC",
            f"Unsupported IBKR secType for OCC conversion: {sec_type!r}",
        )
    trading_class = str(getattr(contract, "tradingClass", "") or "").strip().upper()
    exp = str(getattr(contract, "lastTradeDateOrContractMonth", "") or "").strip()
    right = str(getattr(contract, "right", "") or "").strip().upper()
    strike = float(getattr(contract, "strike", 0.0) or 0.0)
    if len(exp) != 8 or right not in ("C", "P") or strike <= 0:
        raise IbkrBridgeError(
            "INVALID_CONTRACT_SPEC",
            f"Incomplete IBKR Option fields: symbol={symbol} exp={exp} right={right} strike={strike}",
        )
    root = trading_class if trading_class in EUROPEAN_CASH_INDICES else symbol
    strike_int = round(strike * 1_000)
    return f"{root}{exp[2:]}{right}{strike_int:08d}"


async def _maybe_await(result: Any) -> Any:
    if inspect.isawaitable(result):
        return await result
    return result


def _parse_market_rule_id(raw_ids: Any, valid_exchanges: Any = "") -> int | None:
    if raw_ids is None:
        return None
    if isinstance(raw_ids, int):
        return raw_ids if raw_ids > 0 else None
    tokens = [tok.strip() for tok in str(raw_ids).split(",") if tok.strip()]
    exchanges = [ex.strip().upper() for ex in str(valid_exchanges or "").split(",") if ex.strip()]
    if exchanges and len(exchanges) == len(tokens):
        for ex, tok in zip(exchanges, tokens):
            if ex == "SMART" and tok.isdigit():
                val = int(tok)
                if val > 0:
                    return val
    for tok in tokens:
        if tok.isdigit():
            val = int(tok)
            if val > 0:
                return val
    return None


class ContractMapper:
    """Deterministic OCC <-> IBKR Contract / conId translator with persistent SQLite cache."""

    def __init__(self, cache_path: str | Path = ":memory:") -> None:
        self._cache_path = str(cache_path)
        if self._cache_path != ":memory:":
            Path(self._cache_path).parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(self._cache_path, check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode=WAL;")
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS resolved_contracts (
              symbol TEXT PRIMARY KEY NOT NULL,
              asset_class TEXT NOT NULL,
              con_id INTEGER NOT NULL,
              ibkr_symbol TEXT NOT NULL,
              trading_class TEXT NOT NULL,
              exchange TEXT NOT NULL,
              currency TEXT NOT NULL,
              expiration TEXT,
              option_type TEXT,
              strike_micros INTEGER,
              multiplier INTEGER NOT NULL,
              market_rule_id INTEGER,
              min_tick_micros INTEGER NOT NULL,
              price_increments_json TEXT NOT NULL,
              exercise_style TEXT NOT NULL,
              settlement_type TEXT NOT NULL,
              settlement_time TEXT NOT NULL,
              is_standard INTEGER NOT NULL,
              updated_at_ms INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS market_rules (
              market_rule_id INTEGER PRIMARY KEY NOT NULL,
              price_increments_json TEXT NOT NULL,
              min_tick_micros INTEGER NOT NULL,
              updated_at_ms INTEGER NOT NULL
            ) STRICT;
            """
        )
        self._conn.commit()

    def close(self) -> None:
        self._conn.close()

    def _get_cached_contract(self, symbol: str) -> ResolvedContract | None:
        row = self._conn.execute(
            """
            SELECT symbol, asset_class, con_id, ibkr_symbol, trading_class, exchange, currency,
                   expiration, option_type, strike_micros, multiplier, market_rule_id,
                   min_tick_micros, price_increments_json, exercise_style, settlement_type,
                   settlement_time, is_standard
            FROM resolved_contracts
            WHERE symbol = ?
            """,
            (symbol,),
        ).fetchone()
        if row is None:
            return None
        raw_incs = json.loads(row[13])
        incs = tuple(
            PriceIncrementStep(int(item["lowEdgeMicros"]), int(item["incrementMicros"]))
            for item in raw_incs
        )
        return ResolvedContract(
            symbol=row[0],
            asset_class=row[1],
            con_id=int(row[2]),
            ibkr_symbol=row[3],
            trading_class=row[4],
            exchange=row[5],
            currency=row[6],
            expiration=row[7],
            option_type=row[8],
            strike_micros=int(row[9]) if row[9] is not None else None,
            multiplier=int(row[10]),
            market_rule_id=int(row[11]) if row[11] is not None else None,
            min_tick_micros=int(row[12]),
            price_increments=incs,
            exercise_style=row[14],
            settlement_type=row[15],
            settlement_time=row[16],
            is_standard=bool(row[17]),
        )

    def _save_cached_contract(self, resolved: ResolvedContract) -> None:
        incs_json = json.dumps(
            [
                {"lowEdgeMicros": s.low_edge_micros, "incrementMicros": s.increment_micros}
                for s in resolved.price_increments
            ]
        )
        self._conn.execute(
            """
            INSERT INTO resolved_contracts (
              symbol, asset_class, con_id, ibkr_symbol, trading_class, exchange, currency,
              expiration, option_type, strike_micros, multiplier, market_rule_id,
              min_tick_micros, price_increments_json, exercise_style, settlement_type,
              settlement_time, is_standard, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(symbol) DO UPDATE SET
              con_id=excluded.con_id,
              ibkr_symbol=excluded.ibkr_symbol,
              trading_class=excluded.trading_class,
              exchange=excluded.exchange,
              currency=excluded.currency,
              expiration=excluded.expiration,
              option_type=excluded.option_type,
              strike_micros=excluded.strike_micros,
              multiplier=excluded.multiplier,
              market_rule_id=excluded.market_rule_id,
              min_tick_micros=excluded.min_tick_micros,
              price_increments_json=excluded.price_increments_json,
              exercise_style=excluded.exercise_style,
              settlement_type=excluded.settlement_type,
              settlement_time=excluded.settlement_time,
              is_standard=excluded.is_standard,
              updated_at_ms=excluded.updated_at_ms
            """,
            (
                resolved.symbol,
                resolved.asset_class,
                resolved.con_id,
                resolved.ibkr_symbol,
                resolved.trading_class,
                resolved.exchange,
                resolved.currency,
                resolved.expiration,
                resolved.option_type,
                resolved.strike_micros,
                resolved.multiplier,
                resolved.market_rule_id,
                resolved.min_tick_micros,
                incs_json,
                resolved.exercise_style,
                resolved.settlement_type,
                resolved.settlement_time,
                1 if resolved.is_standard else 0,
                int(time.time() * 1000),
            ),
        )
        self._conn.commit()

    def _get_cached_market_rule(
        self, rule_id: int
    ) -> tuple[int, tuple[PriceIncrementStep, ...]] | None:
        row = self._conn.execute(
            "SELECT min_tick_micros, price_increments_json FROM market_rules WHERE market_rule_id = ?",
            (rule_id,),
        ).fetchone()
        if row is None:
            return None
        raw = json.loads(row[1])
        steps = tuple(
            PriceIncrementStep(int(s["lowEdgeMicros"]), int(s["incrementMicros"]))
            for s in raw
        )
        return int(row[0]), steps

    def _save_cached_market_rule(
        self,
        rule_id: int,
        min_tick_micros: int,
        steps: tuple[PriceIncrementStep, ...],
    ) -> None:
        self._conn.execute(
            """
            INSERT INTO market_rules (market_rule_id, price_increments_json, min_tick_micros, updated_at_ms)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(market_rule_id) DO UPDATE SET
              price_increments_json=excluded.price_increments_json,
              min_tick_micros=excluded.min_tick_micros,
              updated_at_ms=excluded.updated_at_ms
            """,
            (
                rule_id,
                json.dumps(
                    [
                        {"lowEdgeMicros": s.low_edge_micros, "incrementMicros": s.increment_micros}
                        for s in steps
                    ]
                ),
                min_tick_micros,
                int(time.time() * 1000),
            ),
        )
        self._conn.commit()

    async def resolve_market_rule(
        self,
        ib: Any,
        rule_id: int,
        *,
        fallback_min_tick_micros: int = 10_000,
        force_refresh: bool = False,
    ) -> tuple[int, tuple[PriceIncrementStep, ...]]:
        if not force_refresh:
            cached = self._get_cached_market_rule(rule_id)
            if cached is not None:
                return cached

        fn = getattr(ib, "reqMarketRuleAsync", None) or getattr(ib, "reqMarketRule", None)
        if fn is None:
            return fallback_min_tick_micros, (PriceIncrementStep(0, fallback_min_tick_micros),)

        raw_increments = await _maybe_await(fn(rule_id))
        steps: list[PriceIncrementStep] = []
        for entry in raw_increments or []:
            low_edge = float(getattr(entry, "lowEdge", 0.0))
            inc = float(getattr(entry, "increment", 0.0))
            inc_micros = round(inc * 1_000_000)
            if inc_micros > 0:
                steps.append(PriceIncrementStep(round(low_edge * 1_000_000), inc_micros))
        steps.sort(key=lambda s: s.low_edge_micros)
        if not steps:
            steps = [PriceIncrementStep(0, fallback_min_tick_micros)]
        min_tick = steps[0].increment_micros
        steps_tuple = tuple(steps)
        self._save_cached_market_rule(rule_id, min_tick, steps_tuple)
        return min_tick, steps_tuple

    async def resolve_symbol(
        self,
        ib: Any,
        raw_symbol: str,
        *,
        asset_class: str | None = None,
        is_binary: bool = False,
        additional_underlyings: list[Any] | None = None,
        force_refresh: bool = False,
    ) -> ResolvedContract:
        if is_binary or (additional_underlyings and len(additional_underlyings) > 0):
            raise IbkrBridgeError(
                "NON_STANDARD_OR_BINARY_CONTRACT",
                f"Binary or multi-underlying contract rejected: {raw_symbol}",
            )

        cleaned = raw_symbol.strip().upper()
        if cleaned.startswith("O:"):
            cleaned = cleaned[2:]

        is_option = asset_class == "US_OPTION" or (asset_class is None and bool(OCC_REGEX.match(cleaned)))
        if not is_option:
            if not STANDARD_EQUITY_REGEX.match(cleaned):
                raise IbkrBridgeError(
                    "INVALID_CONTRACT_SPEC",
                    f"Invalid equity symbol: {raw_symbol!r}",
                )
            if not force_refresh:
                cached = self._get_cached_contract(cleaned)
                if cached is not None:
                    return cached
            probe = Stock(cleaned, "SMART", "USD")
            details_list = await self._fetch_contract_details(ib, probe)
            detail = self._pick_matching_detail(details_list, expected_sec_type="STK", expected_tc=None)
            contract = getattr(detail, "contract", probe)
            con_id = int(getattr(contract, "conId", 0) or 0)
            if con_id <= 0:
                raise IbkrBridgeError("INVALID_CONTRACT_SPEC", f"IBKR returned invalid conId for {cleaned}")
            rule_id = _parse_market_rule_id(
                getattr(detail, "marketRuleIds", None),
                getattr(detail, "validExchanges", ""),
            )
            fallback_tick = max(1, round(float(getattr(detail, "minTick", 0.01) or 0.01) * 1_000_000))
            if rule_id is not None:
                min_tick, steps = await self.resolve_market_rule(
                    ib, rule_id, fallback_min_tick_micros=fallback_tick, force_refresh=force_refresh
                )
            else:
                min_tick, steps = fallback_tick, (PriceIncrementStep(0, fallback_tick),)
            resolved = ResolvedContract(
                symbol=cleaned,
                asset_class="US_EQUITY",
                con_id=con_id,
                ibkr_symbol=cleaned,
                trading_class=cleaned,
                exchange="SMART",
                currency="USD",
                expiration=None,
                option_type=None,
                strike_micros=None,
                multiplier=1,
                market_rule_id=rule_id,
                min_tick_micros=min_tick,
                price_increments=steps,
                exercise_style="EQUITY_SPOT",
                settlement_type="PHYSICAL",
                settlement_time="PM",
                is_standard=True,
            )
            self._save_cached_contract(resolved)
            return resolved

        parsed = parse_occ_symbol(cleaned)
        if not force_refresh:
            cached = self._get_cached_contract(parsed.compact_symbol)
            if cached is not None:
                return cached

        probe = Option(
            symbol=parsed.ibkr_symbol,
            lastTradeDateOrContractMonth=parsed.expiration_ibkr,
            strike=parsed.strike_micros / 1_000_000,
            right=parsed.right,
            exchange="SMART",
            multiplier="100",
            currency="USD",
            tradingClass=parsed.trading_class,
        )
        details_list = await self._fetch_contract_details(ib, probe)
        detail = self._pick_matching_detail(
            details_list,
            expected_sec_type="OPT",
            expected_tc=parsed.trading_class,
        )
        contract = getattr(detail, "contract", probe)
        con_id = int(getattr(contract, "conId", 0) or 0)
        if con_id <= 0:
            raise IbkrBridgeError(
                "INVALID_CONTRACT_SPEC",
                f"IBKR returned invalid conId for OCC {parsed.compact_symbol}",
            )

        raw_mult = str(getattr(contract, "multiplier", "100") or "100").strip()
        if not raw_mult.isdigit() or int(raw_mult) != 100:
            raise IbkrBridgeError(
                "NON_STANDARD_OR_BINARY_CONTRACT",
                f"Non-standard option multiplier {raw_mult!r} for {parsed.compact_symbol}",
            )
        actual_tc = str(getattr(contract, "tradingClass", parsed.trading_class) or parsed.trading_class).strip().upper()
        if NON_STANDARD_ROOT_SUFFIX_REGEX.search(actual_tc):
            raise IbkrBridgeError(
                "NON_STANDARD_OR_BINARY_CONTRACT",
                f"Non-standard IBKR tradingClass {actual_tc!r} for {parsed.compact_symbol}",
            )
        if actual_tc != parsed.trading_class:
            raise IbkrBridgeError(
                "INVALID_CONTRACT_SPEC",
                f"IBKR tradingClass mismatch for {parsed.compact_symbol}: expected {parsed.trading_class}, got {actual_tc}",
            )

        rule_id = _parse_market_rule_id(
            getattr(detail, "marketRuleIds", None),
            getattr(detail, "validExchanges", ""),
        )
        fallback_tick = max(1, round(float(getattr(detail, "minTick", 0.01) or 0.01) * 1_000_000))
        if rule_id is not None:
            min_tick, steps = await self.resolve_market_rule(
                ib, rule_id, fallback_min_tick_micros=fallback_tick, force_refresh=force_refresh
            )
        else:
            min_tick, steps = fallback_tick, (PriceIncrementStep(0, fallback_tick),)

        resolved = ResolvedContract(
            symbol=parsed.compact_symbol,
            asset_class="US_OPTION",
            con_id=con_id,
            ibkr_symbol=parsed.ibkr_symbol,
            trading_class=actual_tc,
            exchange="SMART",
            currency="USD",
            expiration=parsed.expiration_iso,
            option_type=parsed.right,
            strike_micros=parsed.strike_micros,
            multiplier=int(raw_mult),
            market_rule_id=rule_id,
            min_tick_micros=min_tick,
            price_increments=steps,
            exercise_style=parsed.exercise_style,
            settlement_type=parsed.settlement_type,
            settlement_time=parsed.settlement_time,
            is_standard=True,
        )
        self._save_cached_contract(resolved)
        return resolved

    async def _fetch_contract_details(self, ib: Any, probe: Contract) -> list[Any]:
        fn = getattr(ib, "reqContractDetailsAsync", None) or getattr(ib, "reqContractDetails", None)
        if fn is None:
            raise IbkrBridgeError("VENUE_UNAVAILABLE", "IB client does not implement reqContractDetails")
        details = await _maybe_await(fn(probe))
        if not details:
            raise IbkrBridgeError(
                "INVALID_CONTRACT_SPEC",
                f"No IBKR contract details returned for {probe.symbol} ({probe.tradingClass or probe.secType})",
            )
        return list(details)

    def _pick_matching_detail(
        self,
        details: list[Any],
        *,
        expected_sec_type: str,
        expected_tc: str | None,
    ) -> Any:
        for item in details:
            c = getattr(item, "contract", None)
            if c is None:
                continue
            sec_type = str(getattr(c, "secType", "") or "").upper()
            if sec_type != expected_sec_type:
                continue
            tc = str(getattr(c, "tradingClass", "") or "").strip().upper()
            if expected_tc is not None and tc != expected_tc:
                continue
            return item
        if expected_tc is not None:
            found_tcs = [
                str(getattr(getattr(d, "contract", None), "tradingClass", "")) for d in details
            ]
            raise IbkrBridgeError(
                "INVALID_CONTRACT_SPEC",
                f"Expected IBKR tradingClass={expected_tc!r}, found {found_tcs}",
            )
        raise IbkrBridgeError("INVALID_CONTRACT_SPEC", f"No matching {expected_sec_type} contract details")
