import hmac
from collections.abc import Callable

from fastapi import Depends, Header, HTTPException, Request, status
from pydantic import BaseModel

from app.core.config import Settings


class InternalPrincipal(BaseModel):
    """Authenticated internal caller identity and granted scopes."""

    service: str
    scopes: tuple[str, ...]


def verify_internal_token(
    request: Request,
    x_internal_token: str | None = Header(default=None, alias="X-Internal-Token"),
) -> InternalPrincipal:
    """Validate X-Internal-Token using constant-time comparison."""
    if x_internal_token is None or not x_internal_token.strip():
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing internal authentication token",
        )

    settings: Settings = request.app.state.settings
    expected = settings.ai_service_internal_token.get_secret_value().encode("utf-8")
    provided = x_internal_token.encode("utf-8")

    if not hmac.compare_digest(provided, expected):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid internal authentication token",
        )

    return InternalPrincipal(
        service="backend",
        scopes=("internal:read", "internal:write", "internal:ingest"),
    )


def require_internal_scope(required_scope: str) -> Callable[[InternalPrincipal], InternalPrincipal]:
    """Ensure an authenticated internal principal holds the required permission scope."""

    def _check_scope(
        principal: InternalPrincipal = Depends(verify_internal_token),
    ) -> InternalPrincipal:
        if required_scope not in principal.scopes:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Insufficient internal permissions",
            )
        return principal

    return _check_scope
