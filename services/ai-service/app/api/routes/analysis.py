from fastapi import APIRouter, Depends, Request

from app.core.auth import InternalPrincipal, require_internal_scope
from app.core.config import Settings
from app.core.logging import request_id_ctx
from app.api.routes.qa import get_llm_client
from app.schemas.analysis import (
    CompareRequest,
    CompareResponse,
    ExtractAnalysisRequest,
    ExtractAnalysisResponse,
    SummarizeRequest,
    SummarizeResponse,
)
from app.services.legal_analysis import (
    run_entities_timeline_extraction,
    run_judgment_comparison,
    run_structured_summarization,
)
from app.services.llm_adapter import LlmClient

router = APIRouter()


@router.post(
    "/internal/v1/summarize",
    response_model=SummarizeResponse,
    tags=["internal-analysis"],
)
async def summarize_judgment_endpoint(
    request: Request,
    payload: SummarizeRequest,
    _principal: InternalPrincipal = Depends(require_internal_scope("internal:read")),
    client: LlmClient = Depends(get_llm_client),
) -> SummarizeResponse:
    """Produce structured legal summary grounded in retrieved judgment chunks."""
    settings: Settings = request.app.state.settings
    request_id = getattr(request.state, "request_id", None) or request_id_ctx.get()
    return await run_structured_summarization(
        payload,
        settings=settings,
        llm_client=client,
        request_id=request_id,
    )


@router.post(
    "/internal/v1/compare",
    response_model=CompareResponse,
    tags=["internal-analysis"],
)
async def compare_judgments_endpoint(
    request: Request,
    payload: CompareRequest,
    _principal: InternalPrincipal = Depends(require_internal_scope("internal:read")),
    client: LlmClient = Depends(get_llm_client),
) -> CompareResponse:
    """Compare 2 to 5 court judgments across issues, divergences, and cross-citations."""
    settings: Settings = request.app.state.settings
    request_id = getattr(request.state, "request_id", None) or request_id_ctx.get()
    return await run_judgment_comparison(
        payload,
        settings=settings,
        llm_client=client,
        request_id=request_id,
    )


@router.post(
    "/internal/v1/extract-entities-timeline",
    response_model=ExtractAnalysisResponse,
    tags=["internal-analysis"],
)
async def extract_entities_timeline_endpoint(
    request: Request,
    payload: ExtractAnalysisRequest,
    _principal: InternalPrincipal = Depends(require_internal_scope("internal:read")),
    client: LlmClient = Depends(get_llm_client),
) -> ExtractAnalysisResponse:
    """Extract normalized legal entities and verified chronological events from judgment text."""
    settings: Settings = request.app.state.settings
    request_id = getattr(request.state, "request_id", None) or request_id_ctx.get()
    return await run_entities_timeline_extraction(
        payload,
        settings=settings,
        llm_client=client,
        request_id=request_id,
    )
