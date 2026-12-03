from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

from app.schemas.ingestion import IngestionServiceError

EmbeddingErrorCode = Literal[
    "PROVIDER_CONFIG_ERROR",
    "PROVIDER_QUOTA_EXCEEDED",
    "PROVIDER_RATE_LIMITED",
    "PROVIDER_MODEL_UNAVAILABLE",
    "PROVIDER_UNAVAILABLE",
    "INVALID_PROVIDER_RESPONSE",
    "EMBEDDING_DIMENSION_MISMATCH",
]

EmbeddingInputType = Literal["passage", "query"]
GeminiTaskType = Literal["RETRIEVAL_DOCUMENT", "RETRIEVAL_QUERY"]


class EmbeddingServiceError(IngestionServiceError):
    """Typed error raised by hosted embedding adapters and API handlers."""

    def __init__(
        self,
        *,
        status_code: int,
        code: EmbeddingErrorCode,
        message: str,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            status_code=status_code,
            code=code,
            message=message,
            details=details,
        )


class EmbeddingRequest(BaseModel):
    """Validated internal request payload for POST /internal/v1/embeddings."""

    texts: list[str] = Field(min_length=1, max_length=128)
    input_type: EmbeddingInputType

    @field_validator("texts")
    @classmethod
    def validate_non_blank_texts(cls, values: list[str]) -> list[str]:
        cleaned: list[str] = []
        for idx, item in enumerate(values):
            stripped = item.strip()
            if not stripped:
                raise ValueError(f"texts[{idx}] must not be blank")
            cleaned.append(stripped)
        return cleaned


class EmbeddingResponse(BaseModel):
    """Validated, L2-normalized embedding output contract aligned with DECISION-015."""

    provider: Literal["gemini"] = "gemini"
    model: str
    model_version: str
    dimensions: int
    task_type: GeminiTaskType
    normalized_by: Literal["adapter_l2"] = "adapter_l2"
    vectors: list[list[float]]


class QueryEmbeddingRequest(BaseModel):
    """Single-query embedding request for hybrid search and RAG retrieval."""

    query: str = Field(min_length=1, max_length=4000)

    @field_validator("query")
    @classmethod
    def validate_non_blank_query(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("query must not be blank")
        return stripped


class QueryEmbeddingResponse(BaseModel):
    """Validated, L2-normalized RETRIEVAL_QUERY vector output."""

    provider: Literal["gemini"] = "gemini"
    model: str
    model_version: str
    dimensions: int
    task_type: Literal["RETRIEVAL_QUERY"] = "RETRIEVAL_QUERY"
    normalized_by: Literal["adapter_l2"] = "adapter_l2"
    vector: list[float]
