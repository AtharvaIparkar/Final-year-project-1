from fastapi import APIRouter, Depends, Request

from app.core.auth import InternalPrincipal, require_internal_scope
from app.core.config import Settings
from app.core.logging import request_id_ctx
from app.schemas.qa import QaRequest, QaResponse
from app.services.llm_adapter import LlmClient, build_llm_client, run_grounded_qa

router = APIRouter()


def get_llm_client(request: Request) -> LlmClient:
    """Instantiate configured hosted LLM adapter (Gemini or OpenRouter) cleanly."""
    settings: Settings = request.app.state.settings
    return build_llm_client(settings)


@router.post(
    "/internal/v1/qa",
    response_model=QaResponse,
    tags=["internal-qa"],
)
async def legal_qa_endpoint(
    request: Request,
    payload: QaRequest,
    _principal: InternalPrincipal = Depends(require_internal_scope("internal:read")),
    client: LlmClient = Depends(get_llm_client),
) -> QaResponse:
    """Answer legal question strictly from retrieved passages with deterministic citation checks."""
    settings: Settings = request.app.state.settings
    request_id = getattr(request.state, "request_id", None) or request_id_ctx.get()
    return await run_grounded_qa(
        payload,
        settings=settings,
        llm_client=client,
        request_id=request_id,
    )
