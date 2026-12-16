"""Decoupled ib_async type bindings with offline-compatible shims.

Uses real `ib_async` classes when installed, and structurally identical dataclasses
when running 100 % offline unit tests without `ib_async` installed locally.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

try:  # pragma: no cover - real ib_async path when installed
    import ib_async as _ib_async

    HAS_IB_ASYNC = True
    IB = _ib_async.IB
    Contract = _ib_async.Contract
    Option = _ib_async.Option
    Stock = _ib_async.Stock
    Bag = _ib_async.Bag
    ComboLeg = _ib_async.ComboLeg
    LimitOrder = _ib_async.LimitOrder
    Order = _ib_async.Order
    PriceCondition = _ib_async.PriceCondition
    TagValue = _ib_async.TagValue
except ImportError:
    HAS_IB_ASYNC = False

    @dataclass
    class TagValue:  # type: ignore[no-redef]
        tag: str = ""
        value: str = ""

    @dataclass
    class ComboLeg:  # type: ignore[no-redef]
        conId: int = 0
        ratio: int = 1
        action: str = "BUY"
        exchange: str = "SMART"
        openClose: int = 0
        shortSaleSlot: int = 0
        designatedLocation: str = ""
        exemptCode: int = -1

    @dataclass
    class Contract:  # type: ignore[no-redef]
        secType: str = ""
        conId: int = 0
        symbol: str = ""
        lastTradeDateOrContractMonth: str = ""
        strike: float = 0.0
        right: str = ""
        multiplier: str = ""
        exchange: str = ""
        primaryExchange: str = ""
        currency: str = ""
        localSymbol: str = ""
        tradingClass: str = ""
        comboLegs: list[ComboLeg] = field(default_factory=list)

    def Option(  # type: ignore[no-redef]
        symbol: str = "",
        lastTradeDateOrContractMonth: str = "",
        strike: float = 0.0,
        right: str = "",
        exchange: str = "SMART",
        multiplier: str = "100",
        currency: str = "USD",
        tradingClass: str = "",
    ) -> Contract:
        return Contract(
            secType="OPT",
            symbol=symbol,
            lastTradeDateOrContractMonth=lastTradeDateOrContractMonth,
            strike=strike,
            right=right,
            exchange=exchange,
            multiplier=multiplier,
            currency=currency,
            tradingClass=tradingClass,
        )

    def Stock(  # type: ignore[no-redef]
        symbol: str = "",
        exchange: str = "SMART",
        currency: str = "USD",
    ) -> Contract:
        return Contract(
            secType="STK",
            symbol=symbol,
            exchange=exchange,
            currency=currency,
        )

    def Bag(  # type: ignore[no-redef]
        symbol: str = "",
        exchange: str = "SMART",
        currency: str = "USD",
        comboLegs: list[ComboLeg] | None = None,
    ) -> Contract:
        return Contract(
            secType="BAG",
            symbol=symbol,
            exchange=exchange,
            currency=currency,
            comboLegs=list(comboLegs or []),
        )

    @dataclass
    class PriceCondition:  # type: ignore[no-redef]
        condType: int = 1
        conjunction: str = "a"
        isMore: bool = True
        price: float = 0.0
        conId: int = 0
        exch: str = "SMART"
        triggerMethod: int = 0

    @dataclass
    class Order:  # type: ignore[no-redef]
        orderId: int = 0
        permId: int = 0
        action: str = "BUY"
        totalQuantity: float = 0.0
        orderType: str = "LMT"
        lmtPrice: float = 0.0
        tif: str = "DAY"
        goodTillDate: str = ""
        ocaGroup: str = ""
        ocaType: int = 0
        orderRef: str = ""
        whatIf: bool = False
        transmit: bool = True
        smartComboRoutingParams: list[TagValue] = field(default_factory=list)
        conditions: list[Any] = field(default_factory=list)

    def LimitOrder(  # type: ignore[no-redef]
        action: str,
        totalQuantity: float,
        lmtPrice: float,
        **kwargs: Any,
    ) -> Order:
        return Order(
            action=action,
            totalQuantity=totalQuantity,
            orderType="LMT",
            lmtPrice=lmtPrice,
            **kwargs,
        )

    class IB:  # type: ignore[no-redef]
        """Placeholder IB class when `ib_async` is not installed locally."""

        def __init__(self) -> None:
            raise RuntimeError(
                "ib_async>=3.1.0 is required for live/paper IB Gateway connections. "
                "Install sidecars/ibkr_bridge dependencies or pass a mock IB client in tests."
            )


class IbkrBridgeError(Exception):
    """Structured domain error emitted by sidecar modules and HTTP endpoints."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        venue_code: str | None = None,
        retryable: bool = False,
        http_status: int = 400,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.venue_code = venue_code
        self.retryable = retryable
        self.http_status = http_status
        self.details = details or {}

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }
        if self.venue_code is not None:
            payload["venueCode"] = self.venue_code
        if self.details:
            payload["details"] = self.details
        return payload
