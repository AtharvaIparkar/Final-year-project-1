from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from app.api.routes.analysis import router as analysis_router
from app.api.routes.embeddings import router as embeddings_router
from app.api.routes.health import router as health_router
from app.api.routes.ingestion import router as ingestion_router
from app.api.routes.qa import router as qa_router
from app.core.config import Settings
from app.core.logging import configure_logging, redact_secrets, request_id_ctx
from app.core.middleware import RequestIdMiddleware
from app.schemas.ingestion import IngestionServiceError


def create_app(settings: Settings | None = None) -> FastAPI:
    """Create and configure the stateless FastAPI AI microservice application."""
    resolved_settings = settings or Settings()
    configure_logging(resolved_settings.log_level)

    app = FastAPI(
        title="Legal Research Assistant AI Service",
        version="0.1.0",
        docs_url=None if resolved_settings.app_env == "production" else "/docs",
        redoc_url=None,
    )
    app.state.settings = resolved_settings
    app.add_middleware(RequestIdMiddleware)

    @app.exception_handler(IngestionServiceError)
    async def handle_ingestion_error(
        request: Request,
        exc: IngestionServiceError,
    ) -> JSONResponse:
        error_payload: dict[str, object] = {
            "code": exc.code,
            "message": redact_secrets(exc.message),
        }
        if exc.details is not None:
            error_payload["details"] = exc.details
        request_id = getattr(request.state, "request_id", None) or request_id_ctx.get()
        return JSONResponse(
            status_code=exc.status_code,
            content={"error": error_payload, "request_id": request_id},
        )

    app.include_router(health_router)
    app.include_router(ingestion_router)
    app.include_router(embeddings_router)
    app.include_router(qa_router)
    app.include_router(analysis_router)
    return app
