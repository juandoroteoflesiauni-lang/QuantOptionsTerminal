"""IB Gateway 10.51+ session manager (ib_async) with reconciliation and idempotent fills.

Features:
- Paper port 4002 / Live port 4001 (hard-blocked unless `EXEC_ALLOW_LIVE=true`).
- Automatic reconnect / reconciliation for IBKR connectivity codes:
  * 1100: Connectivity lost -> marks disconnected & unsynchronized.
  * 1101: Connectivity restored, state lost -> triggers full re-sync of account,
    positions, open orders, and executions.
  * 1102: Connectivity restored, state maintained -> restores synchronized state.
- Idempotent fill deduplication keyed by `execId`, cleanly merging `execDetails`
  and `commissionReport` regardless of arrival order.
- Periodic 15 s truth probe (`reqCurrentTime` / `reqAccountSummary` / `openOrders`).
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import inspect
import math
import os
import time
from typing import Any, Callable
import uuid

from .bag_builder import (
    BuiltIbkrOrder,
    COMBO_DEFAULT_TICK_MICROS,
    LegSpecInput,
    NativePriceConditionInput,
    build_ibkr_order,
    floor_to_tick_micros,
)
from .contract_mapper import ContractMapper, ResolvedContract, ibkr_contract_to_occ
from .ib_types import IB, IbkrBridgeError

IBKR_PAPER_PORT = 4002
IBKR_LIVE_PORT = 4001
ALLOWED_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
IBKR_UNSET_THRESHOLD = 1e300

IBKR_ERROR_TRANSLATION: dict[int, tuple[str, bool, int]] = {
    110: ("INVALID_TICK_SIZE", True, 422),
    201: ("INSUFFICIENT_BUYING_POWER", False, 409),
    202: ("CANCELED", False, 200),
    103: ("DUPLICATE_CLIENT_ORDER_ID", False, 409),
    1100: ("VENUE_UNAVAILABLE", True, 503),
    200: ("INVALID_CONTRACT_SPEC", False, 400),
    321: ("INVALID_ORDER_INTENT", False, 400),
    322: ("INVALID_ORDER_INTENT", False, 400),
    100: ("RATE_LIMITED", True, 429),
    162: ("RATE_LIMITED", True, 429),
}

IBKR_STATUS_MAP: dict[str, str] = {
    "PendingSubmit": "PENDING_NEW",
    "ApiPending": "PENDING_NEW",
    "PreSubmitted": "PRE_SUBMITTED",
    "Submitted": "WORKING",
    "PendingCancel": "PENDING_CANCEL",
    "Cancelled": "CANCELED",
    "ApiCancelled": "CANCELED",
    "Filled": "FILLED",
    "Inactive": "REJECTED",
}


def map_ibkr_error_code(error_code: int) -> tuple[str, bool, int]:
    return IBKR_ERROR_TRANSLATION.get(error_code, ("INTERNAL_BROKER_ERROR", False, 502))


def map_ibkr_status(raw_status: str, filled_qty: int = 0, total_qty: int = 0) -> str:
    mapped = IBKR_STATUS_MAP.get(raw_status, "WORKING")
    if mapped == "WORKING" and filled_qty > 0 and total_qty > 0 and filled_qty < total_qty:
        return "PARTIALLY_FILLED"
    return mapped


def _parse_finite_micros(raw_value: Any) -> int | None:
    if raw_value is None:
        return None
    try:
        val = float(raw_value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(val) or abs(val) >= IBKR_UNSET_THRESHOLD:
        return None
    return round(val * 1_000_000)


async def _maybe_await(value: Any) -> Any:
    if inspect.isawaitable(value):
        return await value
    return value


@dataclass
class GatewayConfig:
    venue: str = "IBKR_PAPER"  # "IBKR_PAPER" | "IBKR_LIVE"
    host: str = "127.0.0.1"
    port: int | None = None
    client_id: int = 17
    allow_live: bool | None = None
    truth_probe_interval_s: float = 15.0
    contract_cache_path: str = ":memory:"

    def resolved_port(self) -> int:
        if self.port is not None:
            return self.port
        return IBKR_LIVE_PORT if self.venue == "IBKR_LIVE" else IBKR_PAPER_PORT

    def is_live_allowed(self) -> bool:
        if self.allow_live is not None:
            return self.allow_live
        return os.environ.get("EXEC_ALLOW_LIVE", "").strip().lower() == "true"


@dataclass
class TrackedOrder:
    order_id: str
    client_order_id: str
    venue: str
    ibkr_order_id: int
    underlying: str
    qty: int
    filled_qty: int
    limit_net_debit_micros: int
    avg_fill_net_debit_micros: int | None
    total_fee_micros: int | None
    state: str
    revision: int
    updated_at_utc_ms: int
    built: BuiltIbkrOrder
    legs: list[LegSpecInput]
    explicit_combo_tick_micros: int | None = None
    error: dict[str, Any] | None = None
    exec_ids: set[str] = field(default_factory=set)
    filled_effective_shares: int = 0
    fill_notional_sum_micros: int = 0

    def to_status_dto(self) -> dict[str, Any]:
        remaining = max(0, self.qty - self.filled_qty)
        payload: dict[str, Any] = {
            "orderId": self.order_id,
            "clientOrderId": self.client_order_id,
            "venueOrderId": str(self.ibkr_order_id),
            "venue": self.venue,
            "state": self.state,
            "qty": self.qty,
            "filledQty": self.filled_qty,
            "remainingQty": remaining,
            "limitNetDebitMicros": str(self.limit_net_debit_micros),
            "avgFillNetDebitMicros": (
                str(self.avg_fill_net_debit_micros)
                if self.avg_fill_net_debit_micros is not None
                else None
            ),
            "totalFeeMicros": (
                str(self.total_fee_micros) if self.total_fee_micros is not None else None
            ),
            "revision": self.revision,
            "updatedAtUtcMs": self.updated_at_utc_ms,
        }
        if self.error is not None:
            payload["error"] = self.error
        return payload


@dataclass
class DeduplicatedFill:
    exec_id: str
    order_id: str
    client_order_id: str
    ibkr_order_id: int
    symbol: str
    side: str
    shares: int
    price_micros: int
    commission_micros: int | None = None
    occurred_at_utc_ms: int = 0
    details_seen: bool = False
    commission_seen: bool = False


class IbkrGatewayClient:
    """Async session controller bridging FastAPI sidecar endpoints and `ib_async.IB`."""

    def __init__(
        self,
        config: GatewayConfig | None = None,
        *,
        ib_client: Any | None = None,
        mapper: ContractMapper | None = None,
        now_ms_fn: Callable[[], int] | None = None,
    ) -> None:
        self.config = config or GatewayConfig()
        if self.config.host not in ALLOWED_LOOPBACK_HOSTS:
            raise IbkrBridgeError(
                "VENUE_UNAVAILABLE",
                f"IBKR Gateway host must be loopback, got {self.config.host!r}",
                http_status=503,
            )
        self._ib: Any | None = ib_client
        self.mapper = mapper or ContractMapper(self.config.contract_cache_path)
        self._now_ms = now_ms_fn or (lambda: int(time.time() * 1000))

        self.connected = False
        self.synchronized = False
        self.needs_resync = False
        self.account_id = ""
        self.last_gateway_time_utc_s: int | None = None
        self.last_truth_probe_ms: int | None = None
        self.truth_probe_count = 0
        self.full_resync_count = 0
        self.retained_reconnect_count = 0

        self._orders_by_id: dict[str, TrackedOrder] = {}
        self._order_id_by_client_id: dict[str, str] = {}
        self._order_id_by_ibkr_id: dict[int, str] = {}
        self._fills_by_exec_id: dict[str, DeduplicatedFill] = {}
        self._account_values: dict[str, int] = {}
        self._positions: list[dict[str, Any]] = []
        self._next_local_ibkr_order_id = 1000

        self._event_queues: set[asyncio.Queue[dict[str, Any]]] = set()
        self._event_listeners: set[Callable[[dict[str, Any]], None]] = set()
        self._probe_task: asyncio.Task[None] | None = None
        self._hooks_attached = False

    def subscribe_events(self) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=1024)
        self._event_queues.add(q)
        return q

    def unsubscribe_events(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        self._event_queues.discard(q)

    def add_event_listener(self, fn: Callable[[dict[str, Any]], None]) -> Callable[[], None]:
        self._event_listeners.add(fn)
        return lambda: self._event_listeners.discard(fn)

    def _emit_event(self, event_type: str, payload: dict[str, Any]) -> None:
        envelope = {
            "type": event_type,
            "venue": self.config.venue,
            "occurredAtUtcMs": self._now_ms(),
            "data": payload,
        }
        for listener in list(self._event_listeners):
            try:
                listener(envelope)
            except Exception:
                pass
        for q in list(self._event_queues):
            try:
                q.put_nowait(envelope)
            except asyncio.QueueFull:
                pass

    def _ensure_ib(self) -> Any:
        if self._ib is None:
            self._ib = IB()
        if not self._hooks_attached:
            self._attach_ib_hooks(self._ib)
        return self._ib

    def _attach_ib_hooks(self, ib: Any) -> None:
        self._hooks_attached = True
        for attr, handler in (
            ("errorEvent", self._on_ib_error_sync),
            ("orderStatusEvent", self.handle_order_status),
            ("execDetailsEvent", self.handle_exec_details),
            ("commissionReportEvent", self.handle_commission_report),
            ("disconnectedEvent", self._on_ib_disconnected),
        ):
            ev = getattr(ib, attr, None)
            if ev is not None:
                try:
                    ev += handler
                except TypeError:
                    if hasattr(ev, "append"):
                        ev.append(handler)

    def _on_ib_disconnected(self) -> None:
        self.connected = False
        self.synchronized = False
        self.needs_resync = True
        self._emit_event("health", self.get_health())

    def _on_ib_error_sync(
        self,
        req_id: int,
        error_code: int,
        error_string: str,
        contract: Any = None,
    ) -> None:
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(self.handle_ib_error(req_id, error_code, error_string, contract))
        except RuntimeError:
            self._handle_ib_error_state(req_id, error_code, error_string)

    async def connect(self) -> dict[str, Any]:
        port = self.config.resolved_port()
        if (self.config.venue == "IBKR_LIVE" or port == IBKR_LIVE_PORT) and not self.config.is_live_allowed():
            raise IbkrBridgeError(
                "LIVE_NOT_ARMED",
                "IBKR_LIVE (port 4001) is blocked unless EXEC_ALLOW_LIVE=true is explicitly set",
                http_status=409,
            )

        ib = self._ensure_ib()
        connect_fn = getattr(ib, "connectAsync", None) or getattr(ib, "connect", None)
        if connect_fn is None:
            raise IbkrBridgeError("VENUE_UNAVAILABLE", "IB client missing connect method", http_status=503)
        try:
            await _maybe_await(connect_fn(self.config.host, port, clientId=self.config.client_id))
        except Exception as exc:
            self.connected = False
            self.synchronized = False
            raise IbkrBridgeError(
                "VENUE_UNAVAILABLE",
                f"Unable to connect to IB Gateway on {self.config.host}:{port}: {exc}",
                venue_code="1100",
                retryable=True,
                http_status=503,
            ) from exc

        self.connected = True
        await self.reconcile_full_state(reason="INITIAL_CONNECT")
        self._start_truth_probe_loop()
        return self.get_health()

    async def disconnect(self) -> None:
        if self._probe_task is not None:
            self._probe_task.cancel()
            try:
                await self._probe_task
            except asyncio.CancelledError:
                pass
            self._probe_task = None
        if self._ib is not None:
            fn = getattr(self._ib, "disconnect", None)
            if fn is not None:
                await _maybe_await(fn())
        self.connected = False
        self.synchronized = False
        self._emit_event("health", self.get_health())

    def _start_truth_probe_loop(self) -> None:
        if self.config.truth_probe_interval_s <= 0:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if self._probe_task is not None and not self._probe_task.done():
            return

        async def _loop() -> None:
            while True:
                await asyncio.sleep(self.config.truth_probe_interval_s)
                if not self.connected:
                    continue
                try:
                    await self.run_truth_probe()
                except Exception:
                    self.connected = False
                    self.synchronized = False
                    self._emit_event("health", self.get_health())

        self._probe_task = loop.create_task(_loop())

    def _require_connected(self) -> Any:
        if not self.connected or self._ib is None:
            raise IbkrBridgeError(
                "VENUE_UNAVAILABLE",
                "IB Gateway is not connected",
                venue_code="1100",
                retryable=True,
                http_status=503,
            )
        is_conn_fn = getattr(self._ib, "isConnected", None)
        if callable(is_conn_fn) and not is_conn_fn():
            self.connected = False
            self.synchronized = False
            raise IbkrBridgeError(
                "VENUE_UNAVAILABLE",
                "IB Gateway socket disconnected",
                venue_code="1100",
                retryable=True,
                http_status=503,
            )
        return self._ib

    def get_health(self) -> dict[str, Any]:
        return {
            "ok": self.connected,
            "venue": self.config.venue,
            "host": self.config.host,
            "port": self.config.resolved_port(),
            "connected": self.connected,
            "synchronized": self.synchronized,
            "needsResync": self.needs_resync,
            "accountId": self.account_id or None,
            "lastGatewayTimeUtcSec": self.last_gateway_time_utc_s,
            "lastTruthProbeMs": self.last_truth_probe_ms,
            "truthProbeCount": self.truth_probe_count,
            "fullResyncCount": self.full_resync_count,
            "retainedReconnectCount": self.retained_reconnect_count,
            "openOrdersCount": sum(
                1 for o in self._orders_by_id.values()
                if o.state not in ("FILLED", "CANCELED", "REJECTED", "EXPIRED")
            ),
            "seenExecIdsCount": len(self._fills_by_exec_id),
        }

    def _handle_ib_error_state(self, req_id: int, error_code: int, error_string: str) -> str | None:
        if error_code == 1100:
            self.connected = False
            self.synchronized = False
            self.needs_resync = True
            self._emit_event(
                "error",
                {
                    "reqId": req_id,
                    "venueCode": "1100",
                    "code": "VENUE_UNAVAILABLE",
                    "message": error_string,
                    "retryable": True,
                },
            )
            self._emit_event("health", self.get_health())
            return "DISCONNECTED"

        if error_code == 1101:
            self.connected = True
            self.synchronized = False
            self.needs_resync = True
            self._emit_event(
                "error",
                {
                    "reqId": req_id,
                    "venueCode": "1101",
                    "code": "VENUE_UNAVAILABLE",
                    "message": error_string,
                    "retryable": True,
                    "action": "FULL_RESYNC_TRIGGERED",
                },
            )
            return "FULL_RESYNC"

        if error_code == 1102:
            self.connected = True
            self.synchronized = True
            self.needs_resync = False
            self.retained_reconnect_count += 1
            self._emit_event("health", {**self.get_health(), "reconcileReason": "1102_STATE_MAINTAINED"})
            return "RETAINED"

        code, retryable, _ = map_ibkr_error_code(error_code)
        tracked_id = self._order_id_by_ibkr_id.get(req_id)
        err_obj = {
            "code": code,
            "venueCode": str(error_code),
            "message": error_string,
            "retryable": retryable,
        }
        if tracked_id is not None and tracked_id in self._orders_by_id:
            tracked = self._orders_by_id[tracked_id]
            tracked.error = err_obj
            tracked.updated_at_utc_ms = self._now_ms()
            if error_code == 202:
                tracked.state = "CANCELED"
            elif error_code in (110, 201, 103, 200, 321, 322):
                tracked.state = "REJECTED"
            self._emit_event("orderStatus", tracked.to_status_dto())

        self._emit_event(
            "error",
            {
                "reqId": req_id,
                "orderId": tracked_id,
                **err_obj,
            },
        )
        return None

    async def handle_ib_error(
        self,
        req_id: int,
        error_code: int,
        error_string: str,
        contract: Any = None,
    ) -> None:
        del contract
        action = self._handle_ib_error_state(req_id, error_code, error_string)
        if action == "FULL_RESYNC":
            await self.reconcile_full_state(reason="1101_STATE_LOST")

    async def reconcile_full_state(self, *, reason: str = "MANUAL") -> dict[str, Any]:
        ib = self._require_connected()
        await self._refresh_account_summary(ib)
        await self._refresh_positions(ib)
        await self._refresh_open_orders(ib)
        await self._refresh_executions(ib)
        self.synchronized = True
        self.needs_resync = False
        self.full_resync_count += 1
        health = {**self.get_health(), "reconcileReason": reason}
        self._emit_event("health", health)
        return health

    async def run_truth_probe(self) -> dict[str, Any]:
        ib = self._require_connected()
        time_fn = getattr(ib, "reqCurrentTimeAsync", None) or getattr(ib, "reqCurrentTime", None)
        if time_fn is not None:
            raw_time = await _maybe_await(time_fn())
            if hasattr(raw_time, "timestamp"):
                self.last_gateway_time_utc_s = int(raw_time.timestamp())
            elif isinstance(raw_time, (int, float)):
                self.last_gateway_time_utc_s = int(raw_time)

        await self._refresh_account_summary(ib)
        await self._refresh_open_orders(ib)
        self.last_truth_probe_ms = self._now_ms()
        self.truth_probe_count += 1
        self.synchronized = True
        self._emit_event("health", {**self.get_health(), "reconcileReason": "TRUTH_PROBE"})
        return self.get_health()

    async def _refresh_account_summary(self, ib: Any) -> None:
        fn = (
            getattr(ib, "accountSummaryAsync", None)
            or getattr(ib, "reqAccountSummaryAsync", None)
            or getattr(ib, "accountSummary", None)
        )
        if fn is None:
            return
        rows = await _maybe_await(fn())
        values: dict[str, int] = {}
        for row in rows or []:
            acct = getattr(row, "account", "")
            if acct and not self.account_id:
                self.account_id = str(acct)
            tag = str(getattr(row, "tag", "") or "")
            parsed = _parse_finite_micros(getattr(row, "value", None))
            if tag and parsed is not None:
                values[tag] = parsed
        if values:
            self._account_values.update(values)

    async def _refresh_positions(self, ib: Any) -> None:
        fn = getattr(ib, "reqPositionsAsync", None) or getattr(ib, "positions", None)
        if fn is None:
            return
        rows = await _maybe_await(fn())
        mapped: list[dict[str, Any]] = []
        for pos in rows or []:
            contract = getattr(pos, "contract", None)
            if contract is None:
                continue
            qty_raw = float(getattr(pos, "position", 0.0) or 0.0)
            signed_qty = round(qty_raw)
            if signed_qty == 0:
                continue
            sec_type = str(getattr(contract, "secType", "") or "").upper()
            if sec_type not in ("OPT", "STK"):
                continue
            try:
                symbol = ibkr_contract_to_occ(contract)
            except IbkrBridgeError:
                continue
            avg_cost = float(getattr(pos, "avgCost", 0.0) or 0.0)
            mult = 1 if sec_type == "STK" else int(str(getattr(contract, "multiplier", "100") or "100"))
            # IBKR Position.avgCost is per-contract (price * multiplier) for options; convert to per-unit signed NetDebitMicros
            per_unit = (avg_cost / mult) if (sec_type == "OPT" and mult > 0) else avg_cost
            per_unit_micros = round(per_unit * 1_000_000)
            signed_avg_net_debit = per_unit_micros if signed_qty > 0 else -per_unit_micros
            exp_raw = str(getattr(contract, "lastTradeDateOrContractMonth", "") or "")
            exp_iso = f"{exp_raw[0:4]}-{exp_raw[4:6]}-{exp_raw[6:8]}" if len(exp_raw) == 8 else None
            strike_val = getattr(contract, "strike", None)
            strike_micros = round(float(strike_val) * 1_000_000) if sec_type == "OPT" and strike_val else None
            mapped.append(
                {
                    "symbol": symbol,
                    "assetClass": "US_EQUITY" if sec_type == "STK" else "US_OPTION",
                    "underlying": str(getattr(contract, "symbol", symbol)).upper(),
                    "signedQty": str(signed_qty),
                    "multiplier": mult,
                    "avgNetDebitPerUnitMicros": str(signed_avg_net_debit),
                    "marketValueMicros": None,
                    "unrealizedPnlMicros": None,
                    "expiration": exp_iso,
                    "optionType": str(getattr(contract, "right", "")).upper() or None if sec_type == "OPT" else None,
                    "strikeMicros": str(strike_micros) if strike_micros is not None else None,
                    "isStandard": mult == 100 if sec_type == "OPT" else True,
                }
            )
        self._positions = mapped

    async def _refresh_open_orders(self, ib: Any) -> None:
        fn = getattr(ib, "reqOpenOrdersAsync", None) or getattr(ib, "openTrades", None) or getattr(ib, "openOrders", None)
        if fn is None:
            return
        rows = await _maybe_await(fn())
        for item in rows or []:
            order_obj = getattr(item, "order", item)
            status_obj = getattr(item, "orderStatus", None)
            ibkr_id = int(getattr(order_obj, "orderId", 0) or 0)
            tracked_id = self._order_id_by_ibkr_id.get(ibkr_id)
            if tracked_id is None:
                order_ref = str(getattr(order_obj, "orderRef", "") or "")
                tracked_id = self._order_id_by_client_id.get(order_ref)
            if tracked_id is not None and tracked_id in self._orders_by_id and status_obj is not None:
                self.handle_order_status(item)

    async def _refresh_executions(self, ib: Any) -> None:
        fn = getattr(ib, "reqExecutionsAsync", None) or getattr(ib, "fills", None)
        if fn is None:
            return
        rows = await _maybe_await(fn())
        for fill in rows or []:
            self.handle_exec_details(None, fill)
            report = getattr(fill, "commissionReport", None)
            if report is not None:
                self.handle_commission_report(None, fill, report)

    def handle_order_status(self, trade: Any) -> None:
        order_obj = getattr(trade, "order", None)
        status_obj = getattr(trade, "orderStatus", trade)
        ibkr_id = int(getattr(status_obj, "orderId", 0) or getattr(order_obj, "orderId", 0) or 0)
        tracked_id = self._order_id_by_ibkr_id.get(ibkr_id)
        if tracked_id is None and order_obj is not None:
            tracked_id = self._order_id_by_client_id.get(str(getattr(order_obj, "orderRef", "") or ""))
        if tracked_id is None or tracked_id not in self._orders_by_id:
            return
        tracked = self._orders_by_id[tracked_id]
        raw_filled = round(float(getattr(status_obj, "filled", 0.0) or 0.0))
        gcd_divisor = max(1, tracked.built.ratio_gcd)
        filled = min(tracked.qty, raw_filled // gcd_divisor)
        raw_status = str(getattr(status_obj, "status", "") or "")
        avg_price = getattr(status_obj, "avgFillPrice", None)
        tracked.filled_qty = max(tracked.filled_qty, filled)
        tracked.state = map_ibkr_status(raw_status, tracked.filled_qty, tracked.qty)
        if avg_price is not None and tracked.filled_qty > 0 and tracked.avg_fill_net_debit_micros is None:
            parsed = _parse_finite_micros(avg_price)
            if parsed is not None:
                if len(tracked.legs) == 1 and tracked.legs[0].side == "sell":
                    tracked.avg_fill_net_debit_micros = -abs(parsed)
                else:
                    tracked.avg_fill_net_debit_micros = parsed
        tracked.updated_at_utc_ms = self._now_ms()
        self._emit_event("orderStatus", tracked.to_status_dto())

    def handle_exec_details(self, trade: Any, fill: Any) -> dict[str, Any] | None:
        execution = getattr(fill, "execution", fill)
        contract = getattr(fill, "contract", getattr(trade, "contract", None))
        exec_id = str(getattr(execution, "execId", "") or "").strip()
        if not exec_id:
            return None

        existing = self._fills_by_exec_id.get(exec_id)
        if existing is not None and existing.details_seen:
            # Strict idempotency: duplicate execDetails for same execId is ignored
            return None

        ibkr_order_id = int(getattr(execution, "orderId", 0) or 0)
        order_ref = str(getattr(execution, "orderRef", "") or "")
        tracked_id = self._order_id_by_ibkr_id.get(ibkr_order_id) or self._order_id_by_client_id.get(order_ref)
        tracked = self._orders_by_id.get(tracked_id) if tracked_id else None

        shares = round(float(getattr(execution, "shares", 0.0) or 0.0))
        raw_price = float(getattr(execution, "price", 0.0) or 0.0)
        price_micros = round(raw_price * 1_000_000)
        raw_side = str(getattr(execution, "side", "BOT") or "BOT").upper()
        side = "sell" if raw_side in ("SLD", "SELL") else "buy"

        # Convert execution price into canonical NetDebitMicros
        net_debit_price_micros = price_micros
        if tracked is not None and len(tracked.legs) == 1 and tracked.legs[0].side == "sell":
            net_debit_price_micros = -abs(price_micros)

        symbol = ""
        if contract is not None:
            try:
                symbol = ibkr_contract_to_occ(contract)
            except IbkrBridgeError:
                symbol = str(getattr(contract, "symbol", "") or "").upper()

        now_ms = self._now_ms()
        if existing is None:
            record = DeduplicatedFill(
                exec_id=exec_id,
                order_id=tracked.order_id if tracked else f"ext-{ibkr_order_id}",
                client_order_id=tracked.client_order_id if tracked else order_ref,
                ibkr_order_id=ibkr_order_id,
                symbol=symbol,
                side=side,
                shares=shares,
                price_micros=net_debit_price_micros,
                occurred_at_utc_ms=now_ms,
                details_seen=True,
            )
            self._fills_by_exec_id[exec_id] = record
        else:
            record = existing
            record.order_id = tracked.order_id if tracked else record.order_id
            record.client_order_id = tracked.client_order_id if tracked else record.client_order_id
            record.ibkr_order_id = ibkr_order_id
            record.symbol = symbol or record.symbol
            record.side = side
            record.shares = shares
            record.price_micros = net_debit_price_micros
            record.occurred_at_utc_ms = now_ms
            record.details_seen = True

        exec_sec_type = (
            str(getattr(contract, "secType", "") or "").upper()
            if contract is not None
            else ""
        )
        is_leg_fill = (
            tracked is not None
            and len(tracked.legs) >= 2
            and exec_sec_type != ""
            and exec_sec_type != "BAG"
        )

        if tracked is not None and exec_id not in tracked.exec_ids and shares > 0:
            tracked.exec_ids.add(exec_id)
            if not is_leg_fill:
                gcd_divisor = max(1, tracked.built.ratio_gcd)
                tracked.filled_effective_shares += shares
                tracked.filled_qty = min(tracked.qty, tracked.filled_effective_shares // gcd_divisor)
                tracked.fill_notional_sum_micros += net_debit_price_micros * shares
                if tracked.filled_effective_shares > 0:
                    tracked.avg_fill_net_debit_micros = round(
                        tracked.fill_notional_sum_micros / tracked.filled_effective_shares
                    )
                if tracked.filled_qty >= tracked.qty:
                    tracked.state = "FILLED"
                elif tracked.filled_qty > 0 and tracked.state in ("PENDING_NEW", "PRE_SUBMITTED", "WORKING"):
                    tracked.state = "PARTIALLY_FILLED"
            if record.commission_micros is not None:
                tracked.total_fee_micros = self._recompute_order_fee_micros(tracked)
            tracked.updated_at_utc_ms = now_ms

        payload = {
            "executionId": record.exec_id,
            "orderId": record.order_id,
            "clientOrderId": record.client_order_id,
            "venueOrderId": str(record.ibkr_order_id),
            "symbol": record.symbol,
            "side": record.side,
            "filledQty": record.shares,
            "fillNetDebitMicros": str(record.price_micros),
            "isComboLegFill": is_leg_fill,
            "cumulativeFilledQty": tracked.filled_qty if tracked is not None else record.shares,
            "avgFillNetDebitMicros": (
                str(tracked.avg_fill_net_debit_micros)
                if (tracked is not None and tracked.avg_fill_net_debit_micros is not None)
                else str(record.price_micros)
            ),
            "totalFeeMicros": str(record.commission_micros) if record.commission_micros is not None else None,
            "occurredAtUtcMs": record.occurred_at_utc_ms,
        }
        self._emit_event("execDetails", payload)
        return payload

    def handle_commission_report(self, trade: Any, fill: Any, report: Any) -> dict[str, Any] | None:
        del trade, fill
        exec_id = str(getattr(report, "execId", "") or "").strip()
        if not exec_id:
            return None
        comm_micros = _parse_finite_micros(getattr(report, "commission", None))
        if comm_micros is None:
            return None

        record = self._fills_by_exec_id.get(exec_id)
        if record is not None and record.commission_seen and record.commission_micros == comm_micros:
            return None

        if record is None:
            record = DeduplicatedFill(
                exec_id=exec_id,
                order_id="",
                client_order_id="",
                ibkr_order_id=0,
                symbol="",
                side="buy",
                shares=0,
                price_micros=0,
                commission_micros=comm_micros,
                occurred_at_utc_ms=self._now_ms(),
                details_seen=False,
                commission_seen=True,
            )
            self._fills_by_exec_id[exec_id] = record
        else:
            record.commission_micros = comm_micros
            record.commission_seen = True

        tracked = self._orders_by_id.get(record.order_id) if record.order_id else None
        if tracked is not None:
            tracked.total_fee_micros = self._recompute_order_fee_micros(tracked)
            tracked.updated_at_utc_ms = self._now_ms()

        payload = {
            "executionId": exec_id,
            "orderId": record.order_id or None,
            "clientOrderId": record.client_order_id or None,
            "commissionMicros": str(comm_micros),
            "orderTotalFeeMicros": (
                str(tracked.total_fee_micros)
                if (tracked is not None and tracked.total_fee_micros is not None)
                else None
            ),
            "currency": str(getattr(report, "currency", "USD") or "USD"),
        }
        self._emit_event("commissionReport", payload)
        return payload

    def _recompute_order_fee_micros(self, tracked: TrackedOrder) -> int | None:
        total = 0
        seen_any = False
        for eid in tracked.exec_ids:
            rec = self._fills_by_exec_id.get(eid)
            if rec is not None and rec.commission_micros is not None:
                total += rec.commission_micros
                seen_any = True
        return total if seen_any else None

    async def resolve_contract(
        self,
        symbol: str,
        *,
        asset_class: str | None = None,
        is_binary: bool = False,
        additional_underlyings: list[Any] | None = None,
        force_refresh: bool = False,
    ) -> ResolvedContract:
        ib = self._require_connected()
        return await self.mapper.resolve_symbol(
            ib,
            symbol,
            asset_class=asset_class,
            is_binary=is_binary,
            additional_underlyings=additional_underlyings,
            force_refresh=force_refresh,
        )

    async def get_account(self) -> dict[str, Any]:
        ib = self._require_connected()
        await self._refresh_account_summary(ib)
        cash = self._account_values.get("TotalCashValue", 0)
        nlv = self._account_values.get("NetLiquidation", cash)
        elv = self._account_values.get("EquityWithLoanValue", nlv)
        init_m = self._account_values.get("InitMarginReq", 0)
        maint_m = self._account_values.get("MaintMarginReq", 0)
        avail = self._account_values.get("AvailableFunds", elv - init_m)
        excess = self._account_values.get("ExcessLiquidity", elv - maint_m)
        imd = max(0, -excess)
        return {
            "venue": self.config.venue,
            "accountId": self.account_id or f"{self.config.venue}-DEFAULT",
            "asOfUtcMs": self._now_ms(),
            "cashBalanceMicros": str(cash),
            "netLiquidationMicros": str(nlv),
            "equityWithLoanMicros": str(elv),
            "initialMarginReqMicros": str(init_m),
            "maintenanceMarginReqMicros": str(maint_m),
            "openOrderReserveMicros": "0",
            "availableFundsMicros": str(avail),
            "excessLiquidityMicros": str(excess),
            "intradayMarginDeficitMicros": str(imd),
            "marginCallActive": imd > 0,
        }

    async def list_positions(self) -> list[dict[str, Any]]:
        ib = self._require_connected()
        await self._refresh_positions(ib)
        return list(self._positions)

    def list_orders(self) -> list[dict[str, Any]]:
        return [o.to_status_dto() for o in self._orders_by_id.values()]

    def get_order_status(self, order_id: str) -> dict[str, Any]:
        tracked = self._orders_by_id.get(order_id)
        if tracked is None:
            raise IbkrBridgeError("ORDER_NOT_FOUND", f"Order not found: {order_id}", http_status=404)
        return tracked.to_status_dto()

    async def _resolve_and_build(
        self,
        payload: dict[str, Any],
        *,
        what_if: bool,
        force_refresh_rules: bool = False,
    ) -> tuple[BuiltIbkrOrder, list[LegSpecInput]]:
        raw_legs = payload.get("legs") or []
        resolved_legs: list[LegSpecInput] = []
        for leg in raw_legs:
            res = await self.resolve_contract(
                str(leg["symbol"]),
                asset_class=leg.get("assetClass"),
                is_binary=bool(leg.get("isBinary", False)),
                additional_underlyings=leg.get("additionalUnderlyings"),
                force_refresh=force_refresh_rules,
            )
            resolved_legs.append(
                LegSpecInput(
                    resolved=res,
                    side=str(leg["side"]).lower(),
                    ratio_qty=int(leg.get("ratioQty", 1)),
                )
            )

        native_conds: list[NativePriceConditionInput] = []
        for raw_c in payload.get("nativeConditions") or []:
            if str(raw_c.get("type", "")).upper() != "PRICE":
                continue
            cond_sym = str(raw_c.get("symbol") or payload["underlying"])
            cond_contract = await self.resolve_contract(cond_sym, asset_class="US_EQUITY")
            trig = str(raw_c.get("triggerMethod", "ABOVE")).upper()
            is_more = trig not in ("BELOW", "LESS", "LT", "LE")
            native_conds.append(
                NativePriceConditionInput(
                    con_id=cond_contract.con_id,
                    exchange=cond_contract.exchange,
                    is_more=is_more,
                    price=float(raw_c["value"]),
                    conjunction=str(raw_c.get("conjunction", "AND")),
                )
            )

        raw_combo_tick = payload.get("comboTickMicros")
        combo_tick = int(raw_combo_tick) if raw_combo_tick is not None else None

        built = build_ibkr_order(
            underlying=str(payload["underlying"]),
            legs=resolved_legs,
            qty=int(payload["qty"]),
            limit_net_debit_micros=int(payload["limitNetDebitMicros"]),
            time_in_force=str(payload.get("timeInForce", "DAY")),
            expire_at_utc_ms=(
                int(payload["expireAtUtcMs"])
                if payload.get("expireAtUtcMs") is not None
                else None
            ),
            oca_group_id=payload.get("ocaGroupId"),
            native_price_conditions=native_conds or None,
            client_order_id=str(payload.get("clientOrderId") or ""),
            what_if=what_if,
            non_guaranteed=bool(payload.get("nonGuaranteed", False)),
            combo_tick_micros=combo_tick,
        )
        return built, resolved_legs

    async def what_if(self, payload: dict[str, Any]) -> dict[str, Any]:
        ib = self._require_connected()
        built, _ = await self._resolve_and_build(payload, what_if=True)
        acct = await self.get_account()
        fn = getattr(ib, "whatIfOrderAsync", None) or getattr(ib, "whatIfOrder", None)
        if fn is None:
            raise IbkrBridgeError("VENUE_UNAVAILABLE", "IB client missing whatIfOrder", http_status=503)

        state = await _maybe_await(fn(built.contract, built.order))
        init_change = _parse_finite_micros(getattr(state, "initMarginChange", 0.0)) or 0
        maint_change = _parse_finite_micros(getattr(state, "maintMarginChange", 0.0)) or 0
        init_after = _parse_finite_micros(getattr(state, "initMarginAfter", None))
        maint_after = _parse_finite_micros(getattr(state, "maintMarginAfter", None))
        elv_after = _parse_finite_micros(getattr(state, "equityWithLoanAfter", None))
        comm = _parse_finite_micros(getattr(state, "commission", None))
        if comm is None:
            comm = _parse_finite_micros(getattr(state, "maxCommission", 0.0)) or 0

        cash_now = int(acct["cashBalanceMicros"])
        elv_now = int(acct["equityWithLoanMicros"])
        init_now = int(acct["initialMarginReqMicros"])
        maint_now = int(acct["maintenanceMarginReqMicros"])

        resolved_elv_after = elv_after if elv_after is not None else elv_now - comm
        resolved_init_after = init_after if init_after is not None else init_now + init_change
        resolved_maint_after = maint_after if maint_after is not None else maint_now + maint_change
        avail_after = resolved_elv_after - resolved_init_after
        excess_after = resolved_elv_after - resolved_maint_after
        imd_after = max(0, -excess_after)

        warning = str(getattr(state, "warningText", "") or "").strip()
        ok = avail_after >= 0 and excess_after >= 0
        res: dict[str, Any] = {
            "ok": ok,
            "strategyKind": f"IBKR_{len(payload.get('legs') or [])}LEG",
            "initMarginChangeMicros": str(init_change),
            "maintMarginChangeMicros": str(maint_change),
            "cashBalanceAfterMicros": str(cash_now - comm),
            "equityWithLoanAfterMicros": str(resolved_elv_after),
            "initialMarginReqAfterMicros": str(resolved_init_after),
            "maintenanceMarginReqAfterMicros": str(resolved_maint_after),
            "availableFundsAfterMicros": str(avail_after),
            "excessLiquidityAfterMicros": str(excess_after),
            "intradayMarginDeficitAfterMicros": str(imd_after),
            "commissionEstimateMicros": str(comm),
            "roundedLimitNetDebitMicros": str(built.rounded_limit_net_debit_micros),
            "effectiveTickMicros": str(built.effective_tick_micros),
        }
        if not ok:
            res["rejectCode"] = "INSUFFICIENT_BUYING_POWER" if avail_after < 0 else "INSUFFICIENT_EXCESS_LIQUIDITY"
            res["rejectReason"] = warning or "Insufficient margin after IBKR whatIf simulation"
        return res

    async def submit_order(self, payload: dict[str, Any]) -> dict[str, Any]:
        ib = self._require_connected()
        client_order_id = str(payload.get("clientOrderId") or "").strip()
        if not client_order_id:
            raise IbkrBridgeError("INVALID_ORDER_INTENT", "clientOrderId is required")
        if client_order_id in self._order_id_by_client_id:
            raise IbkrBridgeError(
                "DUPLICATE_CLIENT_ORDER_ID",
                f"Duplicate clientOrderId: {client_order_id}",
                venue_code="103",
                http_status=409,
            )

        order_id = str(payload.get("orderId") or f"ibkr-{uuid.uuid4().hex[:12]}")
        built, legs = await self._resolve_and_build(
            payload,
            what_if=False,
            force_refresh_rules=bool(payload.get("forceRefreshRules", False)),
        )

        ibkr_id = self._allocate_ibkr_order_id(ib)
        built.order.orderId = ibkr_id
        trade = await _maybe_await(ib.placeOrder(built.contract, built.order))

        # Inspect immediate synchronous error from IB / mock trade
        err_code = getattr(trade, "errorCode", None)
        if isinstance(err_code, int) and err_code > 0:
            err_msg = str(getattr(trade, "errorString", f"IBKR error {err_code}"))
            code, retryable, status = map_ibkr_error_code(err_code)
            raise IbkrBridgeError(
                code,
                err_msg,
                venue_code=str(err_code),
                retryable=retryable,
                http_status=status,
                details={"ibkrOrderId": ibkr_id},
            )

        status_obj = getattr(trade, "orderStatus", None)
        raw_status = str(getattr(status_obj, "status", "Submitted") or "Submitted")
        raw_filled = round(float(getattr(status_obj, "filled", 0.0) or 0.0))
        filled = min(int(payload["qty"]), raw_filled // max(1, built.ratio_gcd))
        state = map_ibkr_status(raw_status, filled, int(payload["qty"]))

        raw_combo_tick = payload.get("comboTickMicros")
        explicit_combo_tick = int(raw_combo_tick) if raw_combo_tick is not None else None
        tracked = TrackedOrder(
            order_id=order_id,
            client_order_id=client_order_id,
            venue=self.config.venue,
            ibkr_order_id=ibkr_id,
            underlying=str(payload["underlying"]).upper(),
            qty=int(payload["qty"]),
            filled_qty=filled,
            limit_net_debit_micros=built.rounded_limit_net_debit_micros,
            avg_fill_net_debit_micros=None,
            total_fee_micros=None,
            state=state,
            revision=1,
            updated_at_utc_ms=self._now_ms(),
            built=built,
            legs=legs,
            explicit_combo_tick_micros=explicit_combo_tick,
        )
        self._orders_by_id[order_id] = tracked
        self._order_id_by_client_id[client_order_id] = order_id
        self._order_id_by_ibkr_id[ibkr_id] = order_id

        dto = tracked.to_status_dto()
        self._emit_event("orderStatus", dto)
        return dto

    async def replace_order(self, order_id: str, patch: dict[str, Any]) -> dict[str, Any]:
        ib = self._require_connected()
        tracked = self._orders_by_id.get(order_id)
        if tracked is None:
            raise IbkrBridgeError("ORDER_NOT_FOUND", f"Order not found: {order_id}", http_status=404)
        if tracked.state in ("FILLED", "CANCELED", "REJECTED", "EXPIRED"):
            raise IbkrBridgeError(
                "UNSUPPORTED_ORDER_STATE",
                f"Cannot replace terminal order {order_id} in state {tracked.state}",
                http_status=409,
            )

        new_limit = (
            int(patch["limitNetDebitMicros"])
            if patch.get("limitNetDebitMicros") is not None
            else tracked.limit_net_debit_micros
        )
        new_qty = int(patch["qty"]) if patch.get("qty") is not None else tracked.qty
        if new_qty <= tracked.filled_qty:
            raise IbkrBridgeError("INVALID_ORDER_INTENT", "Replaced qty must exceed filledQty")

        if len(tracked.legs) == 1:
            tick = tracked.legs[0].resolved.tick_for_price_micros(abs(new_limit))
            rounded = floor_to_tick_micros(new_limit, tick)
            if tracked.legs[0].side == "buy":
                if rounded <= 0:
                    raise IbkrBridgeError("INVALID_ORDER_INTENT", "Single-leg BUY limit must be > 0")
                lmt_price = rounded / 1_000_000
            else:
                if rounded >= 0:
                    raise IbkrBridgeError("INVALID_ORDER_INTENT", "Single-leg SELL limit must be < 0")
                lmt_price = abs(rounded) / 1_000_000
        else:
            if tracked.explicit_combo_tick_micros is not None and tracked.explicit_combo_tick_micros > 0:
                tick = tracked.explicit_combo_tick_micros
            else:
                leg_ticks = [leg.resolved.tick_for_price_micros(abs(new_limit)) for leg in tracked.legs]
                tick = max(COMBO_DEFAULT_TICK_MICROS, min(leg_ticks))
            rounded = floor_to_tick_micros(new_limit, tick)
            lmt_price = rounded / 1_000_000

        prev_lmt = tracked.built.order.lmtPrice
        prev_qty = tracked.built.order.totalQuantity
        tracked.built.order.lmtPrice = lmt_price
        tracked.built.order.totalQuantity = float(new_qty * tracked.built.ratio_gcd)
        try:
            trade = await _maybe_await(ib.placeOrder(tracked.built.contract, tracked.built.order))
        except Exception:
            tracked.built.order.lmtPrice = prev_lmt
            tracked.built.order.totalQuantity = prev_qty
            raise
        err_code = getattr(trade, "errorCode", None)
        if isinstance(err_code, int) and err_code > 0:
            tracked.built.order.lmtPrice = prev_lmt
            tracked.built.order.totalQuantity = prev_qty
            err_msg = str(getattr(trade, "errorString", f"IBKR error {err_code}"))
            code, retryable, status = map_ibkr_error_code(err_code)
            raise IbkrBridgeError(code, err_msg, venue_code=str(err_code), retryable=retryable, http_status=status)

        tracked.limit_net_debit_micros = rounded
        tracked.qty = new_qty
        tracked.revision += 1
        tracked.updated_at_utc_ms = self._now_ms()
        dto = tracked.to_status_dto()
        self._emit_event("orderStatus", dto)
        return dto

    async def cancel_order(self, order_id: str) -> dict[str, Any]:
        ib = self._require_connected()
        tracked = self._orders_by_id.get(order_id)
        if tracked is None:
            raise IbkrBridgeError("ORDER_NOT_FOUND", f"Order not found: {order_id}", http_status=404)
        if tracked.state in ("FILLED", "CANCELED", "REJECTED", "EXPIRED"):
            return tracked.to_status_dto()

        await _maybe_await(ib.cancelOrder(tracked.built.order))
        tracked.state = "CANCELED"
        tracked.updated_at_utc_ms = self._now_ms()
        dto = tracked.to_status_dto()
        self._emit_event("orderStatus", dto)
        return dto

    def _allocate_ibkr_order_id(self, ib: Any) -> int:
        client = getattr(ib, "client", None)
        get_req_id = getattr(client, "getReqId", None)
        if callable(get_req_id):
            val = int(get_req_id())
            if val > 0:
                return val
        self._next_local_ibkr_order_id += 1
        return self._next_local_ibkr_order_id
