import re
import uuid

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.logging import request_id_ctx

_VALID_REQUEST_ID = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


def resolve_request_id(raw_value: str | None) -> str:
    """Return validated X-Request-Id or generate a fresh UUID when missing/malformed."""
    if raw_value and _VALID_REQUEST_ID.fullmatch(raw_value):
        return raw_value
    return str(uuid.uuid4())


class RequestIdMiddleware:
    """ASGI middleware binding X-Request-Id to log context and every HTTP response."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        raw_header: str | None = None
        for name, value in scope.get("headers", []):
            if name.lower() == b"x-request-id":
                raw_header = value.decode("latin-1")
                break

        request_id = resolve_request_id(raw_header)
        scope.setdefault("state", {})["request_id"] = request_id
        token = request_id_ctx.set(request_id)

        async def send_with_request_id(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = [
                    (k, v)
                    for k, v in message.get("headers", [])
                    if k.lower() != b"x-request-id"
                ]
                headers.append((b"x-request-id", request_id.encode("ascii")))
                message["headers"] = headers
            await send(message)

        try:
            await self.app(scope, receive, send_with_request_id)
        finally:
            request_id_ctx.reset(token)
