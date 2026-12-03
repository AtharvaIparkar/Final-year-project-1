from typing import Any, Literal

from pydantic import BaseModel, Field

from app.schemas.qa import (
    QaUsageMetadata,
    RetrievedChunkContext,
    VerificationStatus,
    VerifiedCitationRecord,
)

EntityCategory = Literal[
    "CASE_CITATION",
    "STATUTE",
    "SECTION",
    "COURT",
    "JUDGE",
    "PARTY",
    "ACT",
    "PROVISION",
]


class SummarizeRequest(BaseModel):
    """Validated internal request contract for POST /internal/v1/summarize."""

    judgment_id: str = Field(min_length=1)
    title: str | None = Field(default=None, max_length=500)
    chunks: list[RetrievedChunkContext] = Field(min_length=1, max_length=35)


class SummaryArguments(BaseModel):
    """Structured submissions split between petitioner/appellant and respondent/state."""

    petitioner: list[str] = Field(default_factory=list)
    respondent: list[str] = Field(default_factory=list)


class SummarizeResponse(BaseModel):
    """Grounded structured Indian legal judgment summary with verified citations."""

    judgment_id: str
    facts: str
    issues: list[str] = Field(default_factory=list)
    arguments: SummaryArguments
    holding: str
    ratio_decidendi: str
    cited_precedents: list[str] = Field(default_factory=list)
    citations: list[VerifiedCitationRecord] = Field(default_factory=list)
    verification_status: VerificationStatus
    unverified_claims_detected: bool
    provider: str
    model: str
    usage: QaUsageMetadata


class CompareJudgmentInput(BaseModel):
    """One judgment slice supplied to multi-judgment comparison."""

    judgment_id: str = Field(min_length=1)
    title: str | None = Field(default=None, max_length=500)
    court_name: str | None = Field(default=None, max_length=250)
    neutral_citation: str | None = Field(default=None, max_length=200)
    chunks: list[RetrievedChunkContext] = Field(min_length=1, max_length=12)


class CompareRequest(BaseModel):
    """Validated request contract for POST /internal/v1/compare (2 to 5 judgments)."""

    judgments: list[CompareJudgmentInput] = Field(min_length=2, max_length=5)
    focus_question: str | None = Field(default=None, max_length=2000)


class ComparisonDivergence(BaseModel):
    """Topic-level comparison highlighting alignment, distinction, or overruling."""

    topic: str
    analysis: str
    judgment_ids: list[str] = Field(default_factory=list)


class CompareResponse(BaseModel):
    """Grounded multi-judgment comparison response with deterministic citation verification."""

    shared_issues: list[str] = Field(default_factory=list)
    divergences: list[ComparisonDivergence] = Field(default_factory=list)
    precedents_cross_cited: list[str] = Field(default_factory=list)
    synthesis: str
    citations: list[VerifiedCitationRecord] = Field(default_factory=list)
    verification_status: VerificationStatus
    unverified_claims_detected: bool
    provider: str
    model: str
    usage: QaUsageMetadata


class ExtractAnalysisRequest(BaseModel):
    """Validated request contract for POST /internal/v1/extract-entities-timeline."""

    judgment_id: str = Field(min_length=1)
    title: str | None = Field(default=None, max_length=500)
    chunks: list[RetrievedChunkContext] = Field(min_length=1, max_length=35)


class ExtractedEntityRecord(BaseModel):
    """Structured legal entity verified against a source chunk where available."""

    entity_type: EntityCategory
    name: str
    normalized_name: str | None = None
    context_snippet: str | None = None
    chunk_id: str | None = None
    page_number: int | None = None
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    verified: bool = False


class ExtractedTimelineEvent(BaseModel):
    """Chronological case event grounded to its source chunk quote."""

    event_date: str
    sort_order: int = 0
    title: str
    description: str
    source_quote: str | None = None
    chunk_id: str | None = None
    page_number: int | None = None
    verified: bool = False


class ExtractAnalysisResponse(BaseModel):
    """Extracted legal entities and chronological case timeline response."""

    judgment_id: str
    entities: list[ExtractedEntityRecord] = Field(default_factory=list)
    timeline: list[ExtractedTimelineEvent] = Field(default_factory=list)
    verification_status: VerificationStatus
    provider: str
    model: str
    usage: QaUsageMetadata
