from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

from app.schemas.ingestion import IngestionServiceError

LlmErrorCode = Literal[
    "PROVIDER_CONFIG_ERROR",
    "PROVIDER_QUOTA_EXCEEDED",
    "PROVIDER_RATE_LIMITED",
    "PROVIDER_MODEL_UNAVAILABLE",
    "PROVIDER_UNAVAILABLE",
    "INVALID_PROVIDER_RESPONSE",
]

VerificationStatus = Literal["VERIFIED", "PARTIAL", "UNVERIFIED", "NO_CITATIONS"]


class LlmServiceError(IngestionServiceError):
    """Typed error raised by hosted LLM adapters without silent paid fallbacks."""

    def __init__(
        self,
        *,
        status_code: int,
        code: LlmErrorCode,
        message: str,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            status_code=status_code,
            code=code,
            message=message,
            details=details,
        )


class RetrievedChunkContext(BaseModel):
    """Retrieved private judgment passage passed cleanly into Q&A context."""

    chunk_id: str = Field(min_length=1)
    judgment_id: str = Field(min_length=1)
    case_title: str | None = None
    court_name: str | None = None
    neutral_citation: str | None = None
    page_start: int = Field(ge=1)
    page_end: int = Field(ge=1)
    paragraph_start: int | None = None
    paragraph_end: int | None = None
    section_label: str | None = None
    content: str = Field(min_length=1)


class ConversationTurn(BaseModel):
    """Prior multi-turn conversation message included for contextual continuity."""

    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=8000)


class QaRequest(BaseModel):
    """Validated internal request contract for POST /internal/v1/qa."""

    question: str = Field(min_length=1, max_length=4000)
    chunks: list[RetrievedChunkContext] = Field(min_length=1, max_length=25)
    conversation_history: list[ConversationTurn] = Field(default_factory=list, max_length=12)

    @field_validator("question")
    @classmethod
    def validate_non_blank_question(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("question must not be blank")
        return stripped


class RawLlmCitation(BaseModel):
    """Unverified structured citation emitted by an LLM before deterministic checks."""

    chunk_id: str
    quoted_text: str = ""
    claim: str | None = None


class VerifiedCitationRecord(BaseModel):
    """Citation verification outcome bound to exact retrieved chunk spans."""

    chunk_id: str
    judgment_id: str | None = None
    quoted_text: str
    claim: str | None = None
    verified: bool
    verification_reason: str
    similarity_score: float | None = None
    page_start: int | None = None
    page_end: int | None = None
    paragraph_start: int | None = None
    paragraph_end: int | None = None


class QaUsageMetadata(BaseModel):
    """Best-effort token usage metadata reported by hosted LLM providers."""

    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None


class QaResponse(BaseModel):
    """SSE-ready synchronous grounded legal Q&A response returned to Node backend."""

    answer: str
    citations: list[VerifiedCitationRecord]
    verification_status: VerificationStatus
    unverified_claims_detected: bool
    provider: Literal["gemini", "openrouter"]
    model: str
    usage: QaUsageMetadata = Field(default_factory=QaUsageMetadata)
