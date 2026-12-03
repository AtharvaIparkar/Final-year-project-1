from fastapi import APIRouter, Depends, Request

from app.core.auth import InternalPrincipal, require_internal_scope
from app.core.config import Settings
from app.schemas.health import HealthResponse, LivenessResponse

router = APIRouter()


@router.get("/health", response_model=LivenessResponse, tags=["health"])
async def public_health() -> LivenessResponse:
    """Public liveness probe exposing minimal status only."""
    return LivenessResponse(status="ok")


@router.get(
    "/internal/v1/health",
    response_model=HealthResponse,
    tags=["internal-health"],
)
async def internal_health(
    request: Request,
    _principal: InternalPrincipal = Depends(require_internal_scope("internal:read")),
) -> HealthResponse:
    """Authenticated internal readiness and safe provider metadata."""
    settings: Settings = request.app.state.settings
    return HealthResponse(
        status="ok",
        service=settings.service_name,
        environment=settings.app_env,
        llm_provider=settings.llm_provider,
        embedding_provider=settings.embedding_provider,
        ocr_provider=settings.ocr_provider,
        allow_paid_fallback=settings.allow_paid_fallback,
    )
