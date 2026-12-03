from typing import Any, Literal

from pydantic import BaseModel, Field

IngestionErrorCode = Literal[
    "INVALID_PDF",
    "PDF_ENCRYPTED",
    "PDF_PAGE_LIMIT_EXCEEDED",
    "PDF_SIZE_LIMIT_EXCEEDED",
    "OCR_FAILED",
    "PROVIDER_CONFIG_ERROR",
]

PageExtractionMethod = Literal["native", "ocr", "skipped_low_text"]


class IngestionServiceError(Exception):
    """Typed domain error returned as structured JSON by internal AI endpoints."""

    def __init__(
        self,
        *,
        status_code: int,
        code: str,
        message: str,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.details = details


class PdfValidationResponse(BaseModel):
    """Structured result returned after verifying PDF header, structure, and limits."""

    valid: Literal[True] = True
    page_count: int
    is_encrypted: bool = False
    file_size_bytes: int


class PageExtractionRecord(BaseModel):
    """Page-level extracted text and provenance metadata preserved for chunking."""

    page_number: int
    method: PageExtractionMethod
    ocr_provider: str | None = None
    char_count: int
    line_count: int = 0
    word_count: int = 0
    confidence: float | None = None
    text: str


class PdfExtractionResult(BaseModel):
    """Complete page-by-page extraction payload suitable for downstream legal chunking."""

    page_count: int
    native_page_count: int
    ocr_page_count: int
    skipped_page_count: int
    pages: list[PageExtractionRecord]


class MetadataConfidenceField(BaseModel):
    """Confidence score and provenance marker for a single extracted legal metadata field."""

    confidence: float = Field(ge=0.0, le=1.0)
    source: str


class PartiesRecord(BaseModel):
    """Normalized petitioner/appellant vs respondent names extracted from judgment header."""

    petitioner: str | None = None
    respondent: str | None = None


class LegalMetadataRecord(BaseModel):
    """Deterministic Indian SC/HC metadata preserving null when fields are absent or uncertain."""

    case_title: str | None = None
    court_name: str | None = None
    case_number: str | None = None
    neutral_citation: str | None = None
    judgment_date: str | None = None
    judges: list[str] = Field(default_factory=list)
    parties: PartiesRecord | None = None
    statutes: list[str] = Field(default_factory=list)
    metadata_confidence: dict[str, MetadataConfidenceField] = Field(default_factory=dict)


class LegalChunkRecord(BaseModel):
    """Structure-aware legal judgment chunk with exact page, paragraph, and character spans."""

    chunk_index: int
    content: str
    section_label: str | None = None
    paragraph_start: int | None = None
    paragraph_end: int | None = None
    page_start: int
    page_end: int
    char_start: int
    char_end: int
    estimated_tokens: int


class IngestExtractResponse(BaseModel):
    """Structured payload returned by POST /internal/v1/ingest/extract for Node persistence."""

    page_count: int
    native_page_count: int
    ocr_page_count: int
    skipped_page_count: int
    pages: list[PageExtractionRecord]
    metadata: LegalMetadataRecord
    chunks: list[LegalChunkRecord]
