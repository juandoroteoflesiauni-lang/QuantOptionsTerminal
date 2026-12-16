"""100 % offline pytest suite for the isolated IBKR Gateway sidecar (EXEC-V2-P6)."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from fastapi.testclient import TestClient
import pytest

from ibkr_bridge.bag_builder import (
    LegSpecInput,
    NativePriceConditionInput,
    build_ibkr_order,
    floor_to_tick_micros,
)
from ibkr_bridge.contract_mapper import (
    ContractMapper,
    ibkr_contract_to_occ,
    parse_occ_symbol,
)
from ibkr_bridge.gateway_client import (
    GatewayConfig,
    IBKR_LIVE_PORT,
    IBKR_PAPER_PORT,
    IbkrGatewayClient,
)
from ibkr_bridge.ib_types import Contract, IbkrBridgeError, Option, Stock, TagValue
from ibkr_bridge.server import create_app


@dataclass
class FakeIncrement:
    lowEdge: float
    increment: float


class FakeEvent:
    def __init__(self) -> None:
        self.handlers: list[Any] = []

    def __iadd__(self, handler: Any) -> "FakeEvent":
        self.handlers.append(handler)
        return self

    def emit(self, *args: Any, **kwargs: Any) -> None:
        for h in list(self.handlers):
            h(*args, **kwargs)


class FakeIB:
    """100 % offline mock of `ib_async.IB`."""

    def __init__(self) -> None:
        self.connected = False
        self.connect_calls: list[tuple[str, int, int]] = []
        self.contract_detail_calls: list[Any] = []
        self.market_rule_calls: list[int] = []
        self.placed_orders: list[tuple[Any, Any]] = []
        self.canceled_orders: list[Any] = []
        self.whatif_calls: list[tuple[Any, Any]] = []
        self.account_summary_calls = 0
        self.positions_calls = 0
        self.open_orders_calls = 0
        self.executions_calls = 0
        self.current_time_calls = 0

        self.errorEvent = FakeEvent()
        self.orderStatusEvent = FakeEvent()
        self.execDetailsEvent = FakeEvent()
        self.commissionReportEvent = FakeEvent()
        self.disconnectedEvent = FakeEvent()

        self.market_rules: dict[int, list[FakeIncrement]] = {
            67: [FakeIncrement(0.0, 0.05), FakeIncrement(3.0, 0.10)],  # SPX/SPXW rule
            110: [FakeIncrement(0.0, 0.01)],  # Penny pilot SPY/QQQ
            26: [FakeIncrement(0.0, 0.01)],  # US equity
        }
        self.next_order_error: tuple[int, str] | None = None
        self.con_id_map: dict[tuple[str, str, str, float, str], int] = {
            ("SPX", "SPX", "20261218", 6000.0, "C"): 700001,
            ("SPX", "SPXW", "20261221", 6000.0, "C"): 700002,
            ("SPX", "SPXW", "20261218", 6000.0, "C"): 700003,
            ("XSP", "XSP", "20261218", 600.0, "P"): 700004,
            ("SPX", "SPX", "20261218", 6050.0, "C"): 700005,
            ("SPY", "SPY", "20261218", 580.0, "P"): 700101,
            ("SPY", "SPY", "20261218", 575.0, "P"): 700102,
            ("SPY", "SPY", "20261218", 620.0, "C"): 700103,
            ("SPY", "SPY", "20261218", 625.0, "C"): 700104,
        }
        self.stock_con_ids: dict[str, int] = {"SPY": 756733, "SPX": 416904}
        self.account_rows: list[Any] = [
            SimpleNamespace(account="DU1234567", tag="TotalCashValue", value="10000.00"),
            SimpleNamespace(account="DU1234567", tag="NetLiquidation", value="10000.00"),
            SimpleNamespace(account="DU1234567", tag="EquityWithLoanValue", value="10000.00"),
            SimpleNamespace(account="DU1234567", tag="InitMarginReq", value="500.00"),
            SimpleNamespace(account="DU1234567", tag="MaintMarginReq", value="500.00"),
            SimpleNamespace(account="DU1234567", tag="AvailableFunds", value="9500.00"),
            SimpleNamespace(account="DU1234567", tag="ExcessLiquidity", value="9500.00"),
        ]
        self.position_rows: list[Any] = [
            SimpleNamespace(
                account="DU1234567",
                contract=Option("SPY", "20261218", 580.0, "P", "SMART", "100", "USD", "SPY"),
                position=-1.0,
                avgCost=145.0,
            ),
            SimpleNamespace(
                account="DU1234567",
                contract=Stock("SPY", "SMART", "USD"),
                position=100.0,
                avgCost=600.0,
            ),
        ]
        self.execution_rows: list[Any] = []
        self._next_id = 500
        self.client = SimpleNamespace(getReqId=self._get_req_id)

    def _get_req_id(self) -> int:
        self._next_id += 1
        return self._next_id

    async def connectAsync(self, host: str, port: int, clientId: int = 1) -> None:
        self.connect_calls.append((host, port, clientId))
        self.connected = True

    def disconnect(self) -> None:
        self.connected = False

    def isConnected(self) -> bool:
        return self.connected

    async def reqCurrentTimeAsync(self) -> datetime:
        self.current_time_calls += 1
        return datetime(2026, 12, 16, 15, 0, 0, tzinfo=timezone.utc)

    async def accountSummaryAsync(self) -> list[Any]:
        self.account_summary_calls += 1
        return list(self.account_rows)

    async def reqPositionsAsync(self) -> list[Any]:
        self.positions_calls += 1
        return list(self.position_rows)

    async def reqOpenOrdersAsync(self) -> list[Any]:
        self.open_orders_calls += 1
        return []

    async def reqExecutionsAsync(self) -> list[Any]:
        self.executions_calls += 1
        return list(self.execution_rows)

    async def reqContractDetailsAsync(self, probe: Contract) -> list[Any]:
        self.contract_detail_calls.append(probe)
        if probe.secType == "STK":
            cid = self.stock_con_ids.get(probe.symbol, 900001)
            c = Stock(probe.symbol, "SMART", "USD")
            c.conId = cid
            return [SimpleNamespace(contract=c, marketRuleIds="26", validExchanges="SMART", minTick=0.01)]
        key = (
            probe.symbol,
            probe.tradingClass or probe.symbol,
            probe.lastTradeDateOrContractMonth,
            float(probe.strike),
            probe.right,
        )
        cid = self.con_id_map.get(key)
        if cid is None:
            return []
        c = Option(
            symbol=probe.symbol,
            lastTradeDateOrContractMonth=probe.lastTradeDateOrContractMonth,
            strike=probe.strike,
            right=probe.right,
            exchange="SMART",
            multiplier=probe.multiplier or "100",
            currency="USD",
            tradingClass=probe.tradingClass or probe.symbol,
        )
        c.conId = cid
        rule_id = "67" if probe.symbol == "SPX" else "110"
        return [
            SimpleNamespace(
                contract=c,
                marketRuleIds=f"{rule_id},{rule_id}",
                validExchanges="SMART,CBOE",
                minTick=0.05 if probe.symbol == "SPX" else 0.01,
            )
        ]

    async def reqMarketRuleAsync(self, rule_id: int) -> list[FakeIncrement]:
        self.market_rule_calls.append(rule_id)
        return list(self.market_rules.get(rule_id, [FakeIncrement(0.0, 0.01)]))

    async def whatIfOrderAsync(self, contract: Any, order: Any) -> Any:
        self.whatif_calls.append((contract, order))
        return SimpleNamespace(
            initMarginChange="400.00",
            maintMarginChange="400.00",
            initMarginAfter="900.00",
            maintMarginAfter="900.00",
            equityWithLoanAfter="9997.90",
            commission="2.10",
            warningText="",
        )

    def placeOrder(self, contract: Any, order: Any) -> Any:
        self.placed_orders.append((contract, order))
        if self.next_order_error is not None:
            code, msg = self.next_order_error
            self.next_order_error = None
            return SimpleNamespace(
                order=order,
                orderStatus=SimpleNamespace(orderId=order.orderId, status="Inactive", filled=0.0),
                errorCode=code,
                errorString=msg,
            )
        return SimpleNamespace(
            order=order,
            orderStatus=SimpleNamespace(orderId=order.orderId, status="Submitted", filled=0.0),
        )

    def cancelOrder(self, order: Any) -> None:
        self.canceled_orders.append(order)


def test_contract_mapper_spx_am_vs_spxw_pm_market_rule_cache_and_nonstandard_reject(tmp_path: Path) -> None:
    db_file = tmp_path / "contracts.sqlite"
    ib = FakeIB()
    mapper = ContractMapper(db_file)
    try:
        # 2026-12-18 is the 3rd Friday of December 2026 -> SPX AM monthly
        spx_am = asyncio.run(mapper.resolve_symbol(ib, "SPX261218C06000000"))
        assert spx_am.ibkr_symbol == "SPX"
        assert spx_am.trading_class == "SPX"
        assert spx_am.settlement_time == "AM"
        assert spx_am.exercise_style == "EUROPEAN"
        assert spx_am.settlement_type == "CASH"
        assert spx_am.con_id == 700001
        assert spx_am.min_tick_micros == 50_000  # $0.05 < $3.00
        assert spx_am.tick_for_price_micros(4_500_000) == 100_000  # $0.10 >= $3.00
        assert ibkr_contract_to_occ(spx_am.to_contract()) == "SPX261218C06000000"

        # 2026-12-21 is Monday -> SPXW PM weekly
        spxw_pm = asyncio.run(mapper.resolve_symbol(ib, "SPXW261221C06000000"))
        assert spxw_pm.ibkr_symbol == "SPX"
        assert spxw_pm.trading_class == "SPXW"
        assert spxw_pm.settlement_time == "PM"
        assert spxw_pm.con_id == 700002
        assert ibkr_contract_to_occ(spxw_pm.to_contract()) == "SPXW261221C06000000"

        # SPXW explicitly on 3rd Friday STILL stays SPXW PM!
        spxw_3rd_fri = asyncio.run(mapper.resolve_symbol(ib, "SPXW261218C06000000"))
        assert spxw_3rd_fri.trading_class == "SPXW"
        assert spxw_3rd_fri.settlement_time == "PM"
        assert spxw_3rd_fri.con_id == 700003

        # reqMarketRule(67) was queried STRICTLY ONCE across all 3 SPX/SPXW lookups!
        assert ib.market_rule_calls == [67]

        # Re-open SQLite cache on a fresh mapper -> zero IB calls on cache hit
        mapper.close()
        mapper2 = ContractMapper(db_file)
        cached_spx = asyncio.run(mapper2.resolve_symbol(ib, "SPX261218C06000000"))
        assert cached_spx.con_id == 700001
        assert len(ib.contract_detail_calls) == 3

        # force_refresh re-queries marketRule 67 cleanly (error 110 recovery path)
        ib.market_rules[67] = [FakeIncrement(0.0, 0.10)]
        refreshed = asyncio.run(mapper2.resolve_symbol(ib, "SPX261218C06000000", force_refresh=True))
        assert refreshed.min_tick_micros == 100_000
        assert ib.market_rule_calls == [67, 67]

        # Non-standard adjusted root and binary contract rejected
        with pytest.raises(IbkrBridgeError) as exc_adj:
            parse_occ_symbol("GME1261218C00025000")
        assert exc_adj.value.code == "NON_STANDARD_OR_BINARY_CONTRACT"

        with pytest.raises(IbkrBridgeError) as exc_bin:
            asyncio.run(mapper2.resolve_symbol(ib, "SPY261218P00580000", is_binary=True))
        assert exc_bin.value.code == "NON_STANDARD_OR_BINARY_CONTRACT"

        mapper2.close()
    finally:
        try:
            mapper.close()
        except Exception:
            pass


def test_bag_builder_invariants_credit_debit_single_leg_and_4leg_guaranteed() -> None:
    ib = FakeIB()
    mapper = ContractMapper(":memory:")
    p580 = asyncio.run(mapper.resolve_symbol(ib, "SPY261218P00580000"))
    p575 = asyncio.run(mapper.resolve_symbol(ib, "SPY261218P00575000"))
    c620 = asyncio.run(mapper.resolve_symbol(ib, "SPY261218C00620000"))
    c625 = asyncio.run(mapper.resolve_symbol(ib, "SPY261218C00625000"))
    spx_am = asyncio.run(mapper.resolve_symbol(ib, "SPX261218C06000000"))

    # Floor rounding toward -infinity
    assert floor_to_tick_micros(1_234_000, 50_000) == 1_200_000
    assert floor_to_tick_micros(-1_234_000, 50_000) == -1_250_000

    # 1. Credit spread BAG: Order.action == 'BUY' ALWAYS, negative signed lmtPrice, GCD ratio reduction
    credit_built = build_ibkr_order(
        underlying="SPY",
        legs=[
            LegSpecInput(resolved=p580, side="sell", ratio_qty=2),
            LegSpecInput(resolved=p575, side="buy", ratio_qty=2),
        ],
        qty=1,
        limit_net_debit_micros=-1_234_000,
        combo_tick_micros=50_000,
        time_in_force="GTD",
        expire_at_utc_ms=1_797_627_600_000,
        oca_group_id="OCA-SPREAD-1",
        native_price_conditions=[
            NativePriceConditionInput(con_id=756733, exchange="SMART", is_more=False, price=579.50)
        ],
        client_order_id="cid-credit-1",
    )
    assert credit_built.contract.secType == "BAG"
    assert credit_built.order.action == "BUY"
    assert credit_built.order.lmtPrice == pytest.approx(-1.25)
    assert credit_built.effective_qty == 2
    assert credit_built.ratio_gcd == 2
    assert [(cl.conId, cl.action, cl.ratio, cl.exchange) for cl in credit_built.contract.comboLegs] == [
        (700101, "SELL", 1, "SMART"),
        (700102, "BUY", 1, "SMART"),
    ]
    assert credit_built.order.tif == "GTD"
    assert credit_built.order.goodTillDate.endswith(" UTC")
    assert credit_built.order.ocaGroup == "OCA-SPREAD-1"
    assert credit_built.order.ocaType == 1
    assert len(credit_built.order.conditions) == 1
    assert credit_built.order.conditions[0].conId == 756733
    assert credit_built.order.conditions[0].isMore is False

    # 2. Debit spread BAG: Order.action == 'BUY', positive signed lmtPrice conservatively floored
    debit_built = build_ibkr_order(
        underlying="SPY",
        legs=[
            LegSpecInput(resolved=p580, side="buy", ratio_qty=1),
            LegSpecInput(resolved=p575, side="sell", ratio_qty=1),
        ],
        qty=1,
        limit_net_debit_micros=1_234_000,
        combo_tick_micros=50_000,
        what_if=True,
    )
    assert debit_built.contract.secType == "BAG"
    assert debit_built.order.action == "BUY"
    assert debit_built.order.lmtPrice == pytest.approx(1.20)
    assert debit_built.order.whatIf is True

    # 3. 4-leg Iron Condor: NonGuaranteed=1 MUST be rejected; default contains ZERO NonGuaranteed=1 tags
    with pytest.raises(IbkrBridgeError) as exc_ng:
        build_ibkr_order(
            underlying="SPY",
            legs=[
                LegSpecInput(resolved=p575, side="buy", ratio_qty=1),
                LegSpecInput(resolved=p580, side="sell", ratio_qty=1),
                LegSpecInput(resolved=c620, side="sell", ratio_qty=1),
                LegSpecInput(resolved=c625, side="buy", ratio_qty=1),
            ],
            qty=1,
            limit_net_debit_micros=-2_100_000,
            non_guaranteed=True,
        )
    assert exc_ng.value.code == "INVALID_ORDER_INTENT"

    ic_built = build_ibkr_order(
        underlying="SPY",
        legs=[
            LegSpecInput(resolved=p575, side="buy", ratio_qty=1),
            LegSpecInput(resolved=p580, side="sell", ratio_qty=1),
            LegSpecInput(resolved=c620, side="sell", ratio_qty=1),
            LegSpecInput(resolved=c625, side="buy", ratio_qty=1),
        ],
        qty=1,
        limit_net_debit_micros=-2_100_000,
    )
    assert ic_built.contract.secType == "BAG"
    assert ic_built.order.action == "BUY"
    assert ic_built.order.lmtPrice == pytest.approx(-2.10)
    assert not any(
        isinstance(tv, TagValue) and tv.tag == "NonGuaranteed" and str(tv.value) == "1"
        for tv in ic_built.order.smartComboRoutingParams
    )

    # 4. Single-leg (N == 1): direct Option (NOT BAG), strictly positive lmtPrice with conservative FLOOR
    single_buy = build_ibkr_order(
        underlying="SPX",
        legs=[LegSpecInput(resolved=spx_am, side="buy", ratio_qty=1)],
        qty=1,
        limit_net_debit_micros=1_234_000,
    )
    assert single_buy.contract.secType == "OPT"
    assert single_buy.order.action == "BUY"
    assert single_buy.order.lmtPrice == pytest.approx(1.20)

    single_sell = build_ibkr_order(
        underlying="SPX",
        legs=[LegSpecInput(resolved=spx_am, side="sell", ratio_qty=1)],
        qty=1,
        limit_net_debit_micros=-1_234_000,
    )
    assert single_sell.contract.secType == "OPT"
    assert single_sell.order.action == "SELL"
    assert single_sell.order.lmtPrice == pytest.approx(1.25)
    mapper.close()


def test_gateway_client_live_guard_reconciliation_1100_1101_1102_and_exec_idempotency() -> None:
    ib = FakeIB()
    # Live blocked without EXEC_ALLOW_LIVE=true
    live_gw = IbkrGatewayClient(
        GatewayConfig(venue="IBKR_LIVE", host="127.0.0.1", allow_live=False, truth_probe_interval_s=0),
        ib_client=ib,
    )
    assert live_gw.config.resolved_port() == IBKR_LIVE_PORT
    with pytest.raises(IbkrBridgeError) as exc_live:
        asyncio.run(live_gw.connect())
    assert exc_live.value.code == "LIVE_NOT_ARMED"

    # Non-loopback host rejected
    with pytest.raises(IbkrBridgeError) as exc_host:
        IbkrGatewayClient(GatewayConfig(venue="IBKR_PAPER", host="10.0.0.2"), ib_client=ib)
    assert exc_host.value.code == "VENUE_UNAVAILABLE"

    # Paper connects to port 4002
    paper_gw = IbkrGatewayClient(
        GatewayConfig(venue="IBKR_PAPER", host="127.0.0.1", truth_probe_interval_s=0),
        ib_client=ib,
    )
    assert paper_gw.config.resolved_port() == IBKR_PAPER_PORT
    events: list[dict[str, Any]] = []
    paper_gw.add_event_listener(events.append)

    asyncio.run(paper_gw.connect())
    assert ib.connect_calls == [("127.0.0.1", 4002, 17)]
    assert paper_gw.connected is True
    assert paper_gw.synchronized is True
    assert paper_gw.full_resync_count == 1

    # Submit an order and test idempotent execDetails + commissionReport deduplication
    order_dto = asyncio.run(
        paper_gw.submit_order(
            {
                "orderId": "ord-p6-1",
                "clientOrderId": "cid-p6-1",
                "underlying": "SPY",
                "qty": 2,
                "legs": [
                    {"symbol": "SPY261218P00580000", "side": "sell", "ratioQty": 1},
                    {"symbol": "SPY261218P00575000", "side": "buy", "ratioQty": 1},
                ],
                "limitNetDebitMicros": "-1250000",
                "timeInForce": "DAY",
            }
        )
    )
    ibkr_oid = int(order_dto["venueOrderId"])

    fake_fill_1 = SimpleNamespace(
        contract=Contract(secType="BAG", symbol="SPY"),
        execution=SimpleNamespace(
            execId="0001e0d5.678901.01.01",
            orderId=ibkr_oid,
            orderRef="cid-p6-1",
            shares=1.0,
            price=-1.25,
            side="BOT",
        ),
    )
    # Emit same execId TWICE -> strictly idempotent (filledQty stays 1, only 1 execDetails event)
    assert paper_gw.handle_exec_details(None, fake_fill_1) is not None
    assert paper_gw.handle_exec_details(None, fake_fill_1) is None
    st = paper_gw.get_order_status("ord-p6-1")
    assert st["filledQty"] == 1
    assert st["state"] == "PARTIALLY_FILLED"
    assert st["avgFillNetDebitMicros"] == "-1250000"
    assert st["totalFeeMicros"] is None

    # Commission report with IBKR UNSET_DOUBLE ignored, real commission merged idempotently
    assert paper_gw.handle_commission_report(
        None, fake_fill_1, SimpleNamespace(execId="0001e0d5.678901.01.01", commission=1.7976931348623157e+308)
    ) is None
    assert paper_gw.handle_commission_report(
        None, fake_fill_1, SimpleNamespace(execId="0001e0d5.678901.01.01", commission=2.06, currency="USD")
    ) is not None
    assert paper_gw.handle_commission_report(
        None, fake_fill_1, SimpleNamespace(execId="0001e0d5.678901.01.01", commission=2.06, currency="USD")
    ) is None
    assert paper_gw.get_order_status("ord-p6-1")["totalFeeMicros"] == "2060000"

    # Connectivity reconciliation: 1100 -> 1101 (full resync) -> 1102 (state maintained)
    asyncio.run(paper_gw.handle_ib_error(-1, 1100, "Connectivity between IB and TWS has been lost."))
    assert paper_gw.connected is False
    assert paper_gw.synchronized is False

    resyncs_before = paper_gw.full_resync_count
    acct_calls_before = ib.account_summary_calls
    asyncio.run(paper_gw.handle_ib_error(-1, 1101, "Connectivity restored - data lost."))
    assert paper_gw.connected is True
    assert paper_gw.synchronized is True
    assert paper_gw.full_resync_count == resyncs_before + 1
    assert ib.account_summary_calls == acct_calls_before + 1

    resyncs_after_1101 = paper_gw.full_resync_count
    asyncio.run(paper_gw.handle_ib_error(-1, 1102, "Connectivity restored - data maintained."))
    assert paper_gw.connected is True
    assert paper_gw.synchronized is True
    assert paper_gw.full_resync_count == resyncs_after_1101
    assert paper_gw.retained_reconnect_count == 1

    # Truth probe executes reqCurrentTime + accountSummary + openOrders
    probe_health = asyncio.run(paper_gw.run_truth_probe())
    assert probe_health["truthProbeCount"] == 1
    assert ib.current_time_calls == 1
    assert probe_health["lastGatewayTimeUtcSec"] == int(datetime(2026, 12, 16, 15, 0, 0, tzinfo=timezone.utc).timestamp())


def test_fastapi_server_token_auth_endpoints_and_ws_events() -> None:
    ib = FakeIB()
    gw = IbkrGatewayClient(
        GatewayConfig(venue="IBKR_PAPER", host="127.0.0.1", truth_probe_interval_s=0),
        ib_client=ib,
    )
    asyncio.run(gw.connect())
    secret_token = "test-loopback-token-999"
    app = create_app(gw, bridge_token=secret_token)
    client = TestClient(app)

    # Unauthorized requests blocked
    assert client.get("/health").status_code == 401
    assert client.get("/health", headers={"X-IBKR-Bridge-Token": "wrong"}).status_code == 401

    headers = {"X-IBKR-Bridge-Token": secret_token}
    health = client.get("/health", headers=headers)
    assert health.status_code == 200
    assert health.json()["connected"] is True

    acct = client.get("/account", headers=headers)
    assert acct.status_code == 200
    assert acct.json()["netLiquidationMicros"] == "10000000000"

    pos = client.get("/positions", headers=headers)
    assert pos.status_code == 200
    assert len(pos.json()["positions"]) == 2
    assert {p["assetClass"] for p in pos.json()["positions"]} == {"US_OPTION", "US_EQUITY"}

    resolved = client.post(
        "/contracts/resolve",
        headers=headers,
        json={"symbol": "SPX261218C06000000"},
    )
    assert resolved.status_code == 200
    assert resolved.json()["tradingClass"] == "SPX"
    assert resolved.json()["ibkrConId"] == 700001

    whatif = client.post(
        "/whatif",
        headers=headers,
        json={
            "underlying": "SPY",
            "qty": 1,
            "legs": [
                {"symbol": "SPY261218P00580000", "side": "sell", "ratioQty": 1},
                {"symbol": "SPY261218P00575000", "side": "buy", "ratioQty": 1},
            ],
            "limitNetDebitMicros": "-1250000",
        },
    )
    assert whatif.status_code == 200
    assert whatif.json()["ok"] is True
    assert whatif.json()["commissionEstimateMicros"] == "2100000"

    # Submit, replace, cancel + WS stream check
    with client.websocket_connect(f"/ws/events?token={secret_token}") as ws:
        initial = ws.receive_json()
        assert initial["type"] == "health"

        sub = client.post(
            "/orders/submit",
            headers=headers,
            json={
                "orderId": "ord-http-1",
                "clientOrderId": "cid-http-1",
                "underlying": "SPY",
                "qty": 1,
                "legs": [
                    {"symbol": "SPY261218P00580000", "side": "sell", "ratioQty": 1},
                    {"symbol": "SPY261218P00575000", "side": "buy", "ratioQty": 1},
                ],
                "limitNetDebitMicros": "-1250000",
                "timeInForce": "DAY",
            },
        )
        assert sub.status_code == 200
        assert sub.json()["state"] == "WORKING"

        ev1 = ws.receive_json()
        assert ev1["type"] == "orderStatus"
        assert ev1["data"]["orderId"] == "ord-http-1"

        rep = client.post(
            "/orders/ord-http-1/replace",
            headers=headers,
            json={"limitNetDebitMicros": "-1200000"},
        )
        assert rep.status_code == 200
        assert rep.json()["revision"] == 2
        assert rep.json()["limitNetDebitMicros"] == "-1200000"

        ev2 = ws.receive_json()
        assert ev2["type"] == "orderStatus"
        assert ev2["data"]["revision"] == 2

        can = client.post("/orders/ord-http-1/cancel", headers=headers)
        assert can.status_code == 200
        assert can.json()["state"] == "CANCELED"

        ev3 = ws.receive_json()
        assert ev3["type"] == "orderStatus"
        assert ev3["data"]["state"] == "CANCELED"

    # Error 110 maps to HTTP 422 INVALID_TICK_SIZE
    ib.next_order_error = (110, "The price does not conform to the minimum price variation for this contract.")
    bad_tick = client.post(
        "/orders/submit",
        headers=headers,
        json={
            "orderId": "ord-tick-err",
            "clientOrderId": "cid-tick-err",
            "underlying": "SPY",
            "qty": 1,
            "legs": [
                {"symbol": "SPY261218P00580000", "side": "sell", "ratioQty": 1},
                {"symbol": "SPY261218P00575000", "side": "buy", "ratioQty": 1},
            ],
            "limitNetDebitMicros": "-1250000",
        },
    )
    assert bad_tick.status_code == 422
    assert bad_tick.json()["code"] == "INVALID_TICK_SIZE"
    assert bad_tick.json()["venueCode"] == "110"


def test_combo_bag_vs_opt_leg_fills_ratio_gcd_and_replace_rollback_tick_tier() -> None:
    ib = FakeIB()
    gw = IbkrGatewayClient(
        GatewayConfig(venue="IBKR_PAPER", host="127.0.0.1", truth_probe_interval_s=0),
        ib_client=ib,
    )
    events: list[dict[str, Any]] = []
    gw.add_event_listener(events.append)
    asyncio.run(gw.connect())

    # 1. BAG fill (1 of 2 lots) followed by 2 OPT leg fills + commissionReport on the OPT legs
    order_dto = asyncio.run(
        gw.submit_order(
            {
                "orderId": "ord-bag-opt",
                "clientOrderId": "cid-bag-opt",
                "underlying": "SPY",
                "qty": 2,
                "legs": [
                    {"symbol": "SPY261218P00580000", "side": "sell", "ratioQty": 1},
                    {"symbol": "SPY261218P00575000", "side": "buy", "ratioQty": 1},
                ],
                "limitNetDebitMicros": "-1250000",
                "timeInForce": "DAY",
            }
        )
    )
    assert order_dto["totalFeeMicros"] is None
    ibkr_oid = int(order_dto["venueOrderId"])

    bag_fill = SimpleNamespace(
        contract=Contract(secType="BAG", symbol="SPY"),
        execution=SimpleNamespace(
            execId="exec-bag-001",
            orderId=ibkr_oid,
            orderRef="cid-bag-opt",
            shares=1.0,
            price=-1.25,
            side="BOT",
        ),
    )
    leg_fill_short = SimpleNamespace(
        contract=Option("SPY", "20261218", 580.0, "P", "SMART", "100", "USD", "SPY"),
        execution=SimpleNamespace(
            execId="exec-opt-short-001",
            orderId=ibkr_oid,
            orderRef="cid-bag-opt",
            shares=1.0,
            price=1.80,
            side="SLD",
        ),
    )
    leg_fill_long = SimpleNamespace(
        contract=Option("SPY", "20261218", 575.0, "P", "SMART", "100", "USD", "SPY"),
        execution=SimpleNamespace(
            execId="exec-opt-long-001",
            orderId=ibkr_oid,
            orderRef="cid-bag-opt",
            shares=1.0,
            price=0.55,
            side="BOT",
        ),
    )

    ev_bag = gw.handle_exec_details(None, bag_fill)
    assert ev_bag is not None
    assert ev_bag["isComboLegFill"] is False
    assert ev_bag["cumulativeFilledQty"] == 1
    assert ev_bag["avgFillNetDebitMicros"] == "-1250000"

    ev_leg_s = gw.handle_exec_details(None, leg_fill_short)
    ev_leg_l = gw.handle_exec_details(None, leg_fill_long)
    assert ev_leg_s is not None and ev_leg_s["isComboLegFill"] is True
    assert ev_leg_l is not None and ev_leg_l["isComboLegFill"] is True
    assert ev_leg_s["cumulativeFilledQty"] == 1
    assert ev_leg_s["avgFillNetDebitMicros"] == "-1250000"

    st_before_comm = gw.get_order_status("ord-bag-opt")
    assert st_before_comm["filledQty"] == 1
    assert st_before_comm["state"] == "PARTIALLY_FILLED"
    assert st_before_comm["avgFillNetDebitMicros"] == "-1250000"
    assert st_before_comm["totalFeeMicros"] is None

    # Commissions arrive on the OPT leg execIds and sum cleanly onto the parent combo order
    gw.handle_commission_report(
        None, leg_fill_short, SimpleNamespace(execId="exec-opt-short-001", commission=1.04, currency="USD")
    )
    gw.handle_commission_report(
        None, leg_fill_long, SimpleNamespace(execId="exec-opt-long-001", commission=1.02, currency="USD")
    )
    st_after_comm = gw.get_order_status("ord-bag-opt")
    assert st_after_comm["filledQty"] == 1
    assert st_after_comm["state"] == "PARTIALLY_FILLED"
    assert st_after_comm["avgFillNetDebitMicros"] == "-1250000"
    assert st_after_comm["totalFeeMicros"] == "2060000"

    # 2. Combo with ratio_gcd == 2 (qty=1, ratioQty=2 on both legs) receiving BAG execution.shares == 2
    gcd_dto = asyncio.run(
        gw.submit_order(
            {
                "orderId": "ord-gcd-2",
                "clientOrderId": "cid-gcd-2",
                "underlying": "SPY",
                "qty": 1,
                "legs": [
                    {"symbol": "SPY261218P00580000", "side": "sell", "ratioQty": 2},
                    {"symbol": "SPY261218P00575000", "side": "buy", "ratioQty": 2},
                ],
                "limitNetDebitMicros": "-1250000",
                "timeInForce": "DAY",
            }
        )
    )
    gcd_ibkr_id = int(gcd_dto["venueOrderId"])
    assert ib.placed_orders[-1][1].totalQuantity == pytest.approx(2.0)

    gcd_bag_fill = SimpleNamespace(
        contract=Contract(secType="BAG", symbol="SPY"),
        execution=SimpleNamespace(
            execId="exec-gcd-bag-1",
            orderId=gcd_ibkr_id,
            orderRef="cid-gcd-2",
            shares=2.0,
            price=-1.25,
            side="BOT",
        ),
    )
    ev_gcd = gw.handle_exec_details(None, gcd_bag_fill)
    assert ev_gcd is not None
    assert ev_gcd["isComboLegFill"] is False
    assert ev_gcd["cumulativeFilledQty"] == 1
    assert ev_gcd["avgFillNetDebitMicros"] == "-1250000"
    st_gcd = gw.get_order_status("ord-gcd-2")
    assert st_gcd["filledQty"] == 1
    assert st_gcd["state"] == "FILLED"
    assert st_gcd["avgFillNetDebitMicros"] == "-1250000"

    # Subsequent orderStatus with IBKR effective filled=2.0 preserves logical filledQty == 1
    gw.handle_order_status(
        SimpleNamespace(
            order=SimpleNamespace(orderId=gcd_ibkr_id, orderRef="cid-gcd-2"),
            orderStatus=SimpleNamespace(orderId=gcd_ibkr_id, status="Filled", filled=2.0, avgFillPrice=-1.25),
        )
    )
    assert gw.get_order_status("ord-gcd-2")["filledQty"] == 1

    # 3. replace_order: error 110 atomic rollback + SPX price-tier tick crossing $2.95 -> $3.05 ($0.10 tick)
    spx_dto = asyncio.run(
        gw.submit_order(
            {
                "orderId": "ord-spx-tier",
                "clientOrderId": "cid-spx-tier",
                "underlying": "SPX",
                "qty": 2,
                "legs": [
                    {"symbol": "SPX261218C06000000", "side": "sell", "ratioQty": 1},
                    {"symbol": "SPX261218C06050000", "side": "buy", "ratioQty": 1},
                ],
                "limitNetDebitMicros": "-2950000",
                "timeInForce": "DAY",
            }
        )
    )
    assert spx_dto["limitNetDebitMicros"] == "-2950000"
    spx_order_obj = ib.placed_orders[-1][1]
    assert spx_order_obj.lmtPrice == pytest.approx(-2.95)
    assert spx_order_obj.totalQuantity == pytest.approx(2.0)

    # Error 110 on replace rolls back both lmtPrice and totalQuantity atomically
    ib.next_order_error = (110, "The price does not conform to the minimum price variation.")
    with pytest.raises(IbkrBridgeError) as exc_rep:
        asyncio.run(gw.replace_order("ord-spx-tier", {"limitNetDebitMicros": "-3050000", "qty": 3}))
    assert exc_rep.value.code == "INVALID_TICK_SIZE"
    assert spx_order_obj.lmtPrice == pytest.approx(-2.95)
    assert spx_order_obj.totalQuantity == pytest.approx(2.0)
    st_rolled = gw.get_order_status("ord-spx-tier")
    assert st_rolled["limitNetDebitMicros"] == "-2950000"
    assert st_rolled["qty"] == 2
    assert st_rolled["revision"] == 1

    # Successful replace crossing $3.00 switches SPX rule 67 from $0.05 to $0.10 -> FLOOR(-3.05, 0.10) = -3.10
    rep_ok = asyncio.run(gw.replace_order("ord-spx-tier", {"limitNetDebitMicros": "-3050000"}))
    assert rep_ok["limitNetDebitMicros"] == "-3100000"
    assert rep_ok["revision"] == 2
    assert spx_order_obj.lmtPrice == pytest.approx(-3.10)
