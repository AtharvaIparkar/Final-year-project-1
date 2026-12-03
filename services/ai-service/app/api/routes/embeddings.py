from fastapi import APIRouter, Depends, Request

from app.core.auth import InternalPrincipal, require_internal_scope
from app.core.config import Settings
from app.core.logging import request_id_ctx
from app.schemas.embeddings import (
    EmbeddingRequest,
    EmbeddingResponse,
    QueryEmbeddingRequest,
    QueryEmbeddingResponse,
)
from app.services.gemini_embeddings import EmbeddingClient, GeminiEmbeddingAdapter

router = APIRouter()


def get_embedding_client(request: Request) -> EmbeddingClient:
    """Build the configured hosted Gemini embedding client from validated settings."""
    settings: Settings = request.app.state.settings
    return GeminiEmbeddingAdapter(settings)


@router.post(
    "/internal/v1/embeddings",
    response_model=EmbeddingResponse,
    tags=["internal-embeddings"],
)
async def create_embeddings_endpoint(
    request: Request,
    payload: EmbeddingRequest,
    _principal: InternalPrincipal = Depends(require_internal_scope("internal:ingest")),
    client: EmbeddingClient = Depends(get_embedding_client),
) -> EmbeddingResponse:
    """Generate dimension-verified, L2-normalized embeddings via hosted Gemini API."""
    request_id = getattr(request.state, "request_id", None) or request_id_ctx.get()
    return await client.embed_texts(
        payload.texts,
        input_type=payload.input_type,
        request_id=request_id,
    )


@router.post(
    "/internal/v1/embed-query",
    response_model=QueryEmbeddingResponse,
    tags=["internal-embeddings"],
)
async def embed_query_endpoint(
    request: Request,
    payload: QueryEmbeddingRequest,
    _principal: InternalPrincipal = Depends(require_internal_scope("internal:read")),
    client: EmbeddingClient = Depends(get_embedding_client),
) -> QueryEmbeddingResponse:
    """Generate a single dimension-verified RETRIEVAL_QUERY embedding vector."""
    request_id = getattr(request.state, "request_id", None) or request_id_ctx.get()
    res = await client.embed_texts(
        [payload.query],
        input_type="query",
        request_id=request_id,
    )
    return QueryEmbeddingResponse(
        provider=res.provider,
        model=res.model,
        model_version=res.model_version,
        dimensions=res.dimensions,
        task_type="RETRIEVAL_QUERY",
        normalized_by=res.normalized_by,
        vector=res.vectors[0],
    )
