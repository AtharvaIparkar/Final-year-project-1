from fastapi import APIRouter, Depends, File, Request, UploadFile

from app.core.auth import InternalPrincipal, require_internal_scope
from app.core.config import Settings
from app.core.logging import request_id_ctx
from app.schemas.ingestion import IngestExtractResponse, PdfValidationResponse
from app.services.legal_chunker import chunk_judgment_pages
from app.services.legal_metadata import extract_legal_metadata
from app.services.pdf_extractor import extract_pdf_pages
from app.services.pdf_validator import read_bounded_upload, validate_pdf_bytes

router = APIRouter()


@router.post(
    "/internal/v1/validate-pdf",
    response_model=PdfValidationResponse,
    tags=["internal-ingestion"],
)
async def validate_pdf_endpoint(
    request: Request,
    file: UploadFile = File(...),
    _principal: InternalPrincipal = Depends(require_internal_scope("internal:ingest")),
) -> PdfValidationResponse:
    """Validate uploaded PDF signature, structure, encryption, size, and page count."""
    settings: Settings = request.app.state.settings
    pdf_bytes = await read_bounded_upload(file, max_upload_mb=settings.max_upload_mb)
    return validate_pdf_bytes(
        pdf_bytes,
        max_upload_mb=settings.max_upload_mb,
        max_pdf_pages=settings.max_pdf_pages,
    )


@router.post(
    "/internal/v1/ingest/extract",
    response_model=IngestExtractResponse,
    tags=["internal-ingestion"],
)
async def ingest_extract_endpoint(
    request: Request,
    file: UploadFile = File(...),
    _principal: InternalPrincipal = Depends(require_internal_scope("internal:ingest")),
) -> IngestExtractResponse:
    """Validate, extract pages, parse Indian legal metadata, and build structure-aware chunks."""
    settings: Settings = request.app.state.settings
    pdf_bytes = await read_bounded_upload(file, max_upload_mb=settings.max_upload_mb)
    request_id = getattr(request.state, "request_id", None) or request_id_ctx.get()

    extraction = await extract_pdf_pages(
        pdf_bytes,
        settings=settings,
        request_id=request_id,
    )
    metadata = extract_legal_metadata(extraction.pages)
    chunks = chunk_judgment_pages(extraction.pages)

    return IngestExtractResponse(
        page_count=extraction.page_count,
        native_page_count=extraction.native_page_count,
        ocr_page_count=extraction.ocr_page_count,
        skipped_page_count=extraction.skipped_page_count,
        pages=extraction.pages,
        metadata=metadata,
        chunks=chunks,
    )
