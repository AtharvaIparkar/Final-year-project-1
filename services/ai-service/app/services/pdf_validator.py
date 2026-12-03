import fitz
from fastapi import UploadFile

from app.schemas.ingestion import IngestionServiceError, PdfValidationResponse

_UPLOAD_CHUNK_BYTES = 1024 * 1024
_PDF_SIGNATURE = b"%PDF-"


async def read_bounded_upload(upload_file: UploadFile, *, max_upload_mb: int) -> bytes:
    """Read an uploaded multipart file in bounded chunks without buffering oversized payloads."""
    max_bytes = max_upload_mb * 1024 * 1024
    chunks: list[bytes] = []
    total_bytes = 0

    try:
        while True:
            chunk = await upload_file.read(_UPLOAD_CHUNK_BYTES)
            if not chunk:
                break
            total_bytes += len(chunk)
            if total_bytes > max_bytes:
                raise IngestionServiceError(
                    status_code=413,
                    code="PDF_SIZE_LIMIT_EXCEEDED",
                    message=f"PDF file exceeds maximum upload limit of {max_upload_mb} MB",
                    details={"max_upload_mb": max_upload_mb},
                )
            chunks.append(chunk)
    finally:
        await upload_file.close()

    if total_bytes == 0:
        raise IngestionServiceError(
            status_code=422,
            code="INVALID_PDF",
            message="Uploaded PDF file is empty",
        )

    return b"".join(chunks)


def _page_has_extractable_content(page: fitz.Page) -> bool:
    if page.get_text("text").strip():
        return True
    if page.get_images(full=False):
        return True
    if page.get_drawings():
        return True
    return False


def validate_pdf_bytes(
    pdf_bytes: bytes,
    *,
    max_upload_mb: int,
    max_pdf_pages: int,
) -> PdfValidationResponse:
    """Verify PDF signature, size, encryption status, page count, and non-blank content."""
    file_size_bytes = len(pdf_bytes)
    if file_size_bytes == 0:
        raise IngestionServiceError(
            status_code=422,
            code="INVALID_PDF",
            message="Uploaded PDF file is empty",
        )

    max_bytes = max_upload_mb * 1024 * 1024
    if file_size_bytes > max_bytes:
        raise IngestionServiceError(
            status_code=413,
            code="PDF_SIZE_LIMIT_EXCEEDED",
            message=f"PDF file exceeds maximum upload limit of {max_upload_mb} MB",
            details={"max_upload_mb": max_upload_mb, "file_size_bytes": file_size_bytes},
        )

    if not pdf_bytes.startswith(_PDF_SIGNATURE):
        raise IngestionServiceError(
            status_code=422,
            code="INVALID_PDF",
            message="Invalid file signature: file does not begin with %PDF-",
        )

    doc: fitz.Document | None = None
    try:
        try:
            doc = fitz.open(stream=pdf_bytes, filetype="pdf")
        except (fitz.FileDataError, RuntimeError, ValueError) as exc:
            raise IngestionServiceError(
                status_code=422,
                code="INVALID_PDF",
                message="Corrupted or malformed PDF structure",
            ) from exc

        if not doc.is_pdf:
            raise IngestionServiceError(
                status_code=422,
                code="INVALID_PDF",
                message="File content is not a valid PDF document",
            )

        if doc.needs_pass or doc.is_encrypted:
            raise IngestionServiceError(
                status_code=422,
                code="PDF_ENCRYPTED",
                message="Encrypted or password-protected PDFs are not supported",
            )

        page_count = doc.page_count
        if page_count <= 0:
            raise IngestionServiceError(
                status_code=422,
                code="INVALID_PDF",
                message="PDF document contains zero pages",
            )

        if page_count > max_pdf_pages:
            raise IngestionServiceError(
                status_code=422,
                code="PDF_PAGE_LIMIT_EXCEEDED",
                message=f"PDF page count ({page_count}) exceeds limit of {max_pdf_pages}",
                details={"page_count": page_count, "max_pdf_pages": max_pdf_pages},
            )

        has_content = False
        for index in range(page_count):
            page = doc.load_page(index)
            if _page_has_extractable_content(page):
                has_content = True
                break

        if not has_content:
            raise IngestionServiceError(
                status_code=422,
                code="INVALID_PDF",
                message="PDF contains no extractable text or visual content",
                details={"page_count": page_count},
            )

        return PdfValidationResponse(
            valid=True,
            page_count=page_count,
            is_encrypted=False,
            file_size_bytes=file_size_bytes,
        )
    finally:
        if doc is not None:
            doc.close()
