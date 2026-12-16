"""FastAPI loopback HTTP + WebSocket server for the IBKR sidecar (`127.0.0.1:8789`).

Security invariants:
- Strictly bound to loopback (`127.0.0.1`, `localhost`, `::1`).
- Optional shared secret `IBKR_BRIDGE_TOKEN` verified in constant time via
  `hmac.compare_digest` on `X-IBKR-Bridge-Token` header (never logged).
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import hmac
import os
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .gateway_client import ALLOWED_LOOPBACK_HOSTS, GatewayConfig, IbkrGatewayClient
from .ib_types import IbkrBridgeError

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8789


class ResolveContractRequest(BaseModel):
    symbol: str
    assetClass: str | None = None
    isBinary: bool = False
    additionalUnderlyings: list[Any] | None = None
    forceRefresh: bool = False


class OrderLegPayload(BaseModel):
    symbol: str
    side: str
    ratioQty: int = Field(default=1, ge=1)
    assetClass: str | None = None
    positionIntent: str | None = None
    isBinary: bool = False
    additionalUnderlyings: list[Any] | None = None


class OrderSubmitPayload(BaseModel):
    orderId: str | None = None
    clientOrderId: str
    underlying: str
    qty: int = Field(ge=1)
    legs: list[OrderLegPayload] = Field(min_length=1, max_length=4)
    limitNetDebitMicros: str | int
    timeInForce: str = "DAY"
    expireAtUtcMs: int | None = None
    ocaGroupId: str | None = None
    nativeConditions: list[dict[str, Any]] | None = None
    nonGuaranteed: bool = False
    comboTickMicros: str | int | None = None
    forceRefreshRules: bool = False


class WhatIfPayload(BaseModel):
    underlying: str
    qty: int = Field(ge=1)
    legs: list[OrderLegPayload] = Field(min_length=1, max_length=4)
    limitNetDebitMicros: str | int
    timeInForce: str = "DAY"
    expireAtUtcMs: int | None = None
    ocaGroupId: str | None = None
    nativeConditions: list[dict[str, Any]] | None = None
    nonGuaranteed: bool = False
    comboTickMicros: str | int | None = None


class OrderReplacePayload(BaseModel):
    limitNetDebitMicros: str | int | None = None
    qty: int | None = Field(default=None, ge=1)


def _check_token(provided: str | None, expected: str | None) -> bool:
    if not expected:
        return True
    if not provided:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))


def create_app(
    gateway: IbkrGatewayClient,
    *,
    bridge_token: str | None = None,
    auto_connect: bool = False,
) -> FastAPI:
    expected_token = (
        bridge_token
        if bridge_token is not None
        else os.environ.get("IBKR_BRIDGE_TOKEN", "").strip() or None
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if auto_connect and not gateway.connected:
            try:
                await gateway.connect()
            except IbkrBridgeError:
                pass
        try:
            yield
        finally:
            if auto_connect and gateway.connected:
                await gateway.disconnect()

    app = FastAPI(title="QOT IBKR Bridge Sidecar", version="0.1.0", lifespan=lifespan)

    @app.exception_handler(IbkrBridgeError)
    async def _handle_bridge_error(_request: Any, exc: IbkrBridgeError) -> JSONResponse:
        return JSONResponse(status_code=exc.http_status, content=exc.to_payload())

    def require_token(
        x_ibkr_bridge_token: str | None = Header(default=None, alias="X-IBKR-Bridge-Token"),
    ) -> None:
        if not _check_token(x_ibkr_bridge_token, expected_token):
            raise HTTPException(
                status_code=401,
                detail={"code": "UNAUTHORIZED", "message": "Invalid or missing bridge token"},
            )

    @app.get("/health", dependencies=[Depends(require_token)])
    async def get_health() -> dict[str, Any]:
        return gateway.get_health()

    @app.get("/account", dependencies=[Depends(require_token)])
    async def get_account() -> dict[str, Any]:
        return await gateway.get_account()

    @app.get("/positions", dependencies=[Depends(require_token)])
    async def get_positions() -> dict[str, Any]:
        return {"positions": await gateway.list_positions()}

    @app.get("/orders", dependencies=[Depends(require_token)])
    async def get_orders() -> dict[str, Any]:
        return {"orders": gateway.list_orders()}

    @app.get("/orders/{order_id}", dependencies=[Depends(require_token)])
    async def get_order(order_id: str) -> dict[str, Any]:
        return gateway.get_order_status(order_id)

    @app.post("/contracts/resolve", dependencies=[Depends(require_token)])
    async def resolve_contract(body: ResolveContractRequest) -> dict[str, Any]:
        resolved = await gateway.resolve_contract(
            body.symbol,
            asset_class=body.assetClass,
            is_binary=body.isBinary,
            additional_underlyings=body.additionalUnderlyings,
            force_refresh=body.forceRefresh,
        )
        return resolved.to_dto()

    @app.post("/whatif", dependencies=[Depends(require_token)])
    async def what_if(body: WhatIfPayload) -> dict[str, Any]:
        return await gateway.what_if(body.model_dump())

    @app.post("/orders/submit", dependencies=[Depends(require_token)])
    async def submit_order(body: OrderSubmitPayload) -> dict[str, Any]:
        return await gateway.submit_order(body.model_dump())

    @app.post("/orders/{order_id}/replace", dependencies=[Depends(require_token)])
    async def replace_order(order_id: str, body: OrderReplacePayload) -> dict[str, Any]:
        return await gateway.replace_order(order_id, body.model_dump(exclude_none=True))

    @app.post("/orders/{order_id}/cancel", dependencies=[Depends(require_token)])
    async def cancel_order(order_id: str) -> dict[str, Any]:
        return await gateway.cancel_order(order_id)

    @app.websocket("/ws/events")
    async def ws_events(websocket: WebSocket) -> None:
        header_token = websocket.headers.get("x-ibkr-bridge-token")
        query_token = websocket.query_params.get("token")
        if not _check_token(header_token or query_token, expected_token):
            await websocket.close(code=4401)
            return
        await websocket.accept()
        q = gateway.subscribe_events()
        try:
            await websocket.send_json(
                {
                    "type": "health",
                    "venue": gateway.config.venue,
                    "occurredAtUtcMs": gateway._now_ms(),
                    "data": gateway.get_health(),
                }
            )
            while True:
                event = await q.get()
                await websocket.send_json(event)
        except (WebSocketDisconnect, asyncio.CancelledError):
            pass
        finally:
            gateway.unsubscribe_events(q)

    return app


def run_server(
    *,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    venue: str = "IBKR_PAPER",
) -> None:  # pragma: no cover - runtime CLI entrypoint
    import uvicorn

    if host not in ALLOWED_LOOPBACK_HOSTS:
        raise ValueError(f"Refusing to bind IBKR bridge to non-loopback host: {host!r}")
    gateway = IbkrGatewayClient(
        GatewayConfig(
            venue=venue,
            host="127.0.0.1",
            contract_cache_path=os.environ.get(
                "IBKR_CONTRACT_CACHE_PATH",
                "sidecars/ibkr_bridge/.ibkr_contracts.sqlite",
            ),
        )
    )
    app = create_app(gateway, auto_connect=True)
    uvicorn.run(app, host=host, port=port, log_level="info")


if __name__ == "__main__":  # pragma: no cover
    run_server(
        host=os.environ.get("IBKR_BRIDGE_HOST", DEFAULT_HOST),
        port=int(os.environ.get("IBKR_BRIDGE_PORT", str(DEFAULT_PORT))),
        venue=os.environ.get("IBKR_VENUE", "IBKR_PAPER"),
    )
