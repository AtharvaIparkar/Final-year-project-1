import fitz

from app.core.config import Settings
from app.schemas.ingestion import PageExtractionRecord, PdfExtractionResult
from app.services.ocr_adapter import OCRAdapter, build_ocr_adapter
from app.services.pdf_validator import validate_pdf_bytes


def _count_lines_and_words(text: str) -> tuple[int, int]:
    if not text:
        return 0, 0
    lines = [line for line in text.splitlines() if line.strip()]
    words = text.split()
    return len(lines), len(words)


async def extract_pdf_pages(
    pdf_bytes: bytes,
    *,
    settings: Settings,
    ocr_adapter: OCRAdapter | None = None,
    request_id: str | None = None,
) -> PdfExtractionResult:
    """Extract PDF text page-by-page using PyMuPDF with configurable per-page OCR fallback."""
    validation = validate_pdf_bytes(
        pdf_bytes,
        max_upload_mb=settings.max_upload_mb,
        max_pdf_pages=settings.max_pdf_pages,
    )

    resolved_adapter: OCRAdapter | None = ocr_adapter
    pages: list[PageExtractionRecord] = []
    native_count = 0
    ocr_count = 0
    skipped_count = 0

    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        for index in range(validation.page_count):
            page_number = index + 1
            page: fitz.Page | None = doc.load_page(index)
            assert page is not None

            raw_text = page.get_text("text", sort=True)
            stripped_text = raw_text.strip()

            if len(stripped_text) >= settings.ocr_text_density_threshold:
                line_count, word_count = _count_lines_and_words(stripped_text)
                pages.append(
                    PageExtractionRecord(
                        page_number=page_number,
                        method="native",
                        ocr_provider=None,
                        char_count=len(stripped_text),
                        line_count=line_count,
                        word_count=word_count,
                        confidence=None,
                        text=stripped_text,
                    )
                )
                native_count += 1
            elif not settings.ocr_enabled:
                line_count, word_count = _count_lines_and_words(stripped_text)
                pages.append(
                    PageExtractionRecord(
                        page_number=page_number,
                        method="skipped_low_text",
                        ocr_provider=None,
                        char_count=len(stripped_text),
                        line_count=line_count,
                        word_count=word_count,
                        confidence=None,
                        text=stripped_text,
                    )
                )
                skipped_count += 1
            else:
                if resolved_adapter is None:
                    resolved_adapter = build_ocr_adapter(settings)

                pix: fitz.Pixmap | None = None
                try:
                    pix = page.get_pixmap(dpi=settings.ocr_dpi, alpha=False)
                    png_bytes = pix.tobytes("png")
                finally:
                    # Explicitly drop pixmap buffers after each page to avoid multi-hundred-page RAM bloat.
                    pix = None

                ocr_result = await resolved_adapter.extract_text(
                    image_bytes=png_bytes,
                    page_number=page_number,
                    request_id=request_id,
                )
                ocr_text = ocr_result.text.strip()
                line_count, word_count = _count_lines_and_words(ocr_text)
                pages.append(
                    PageExtractionRecord(
                        page_number=page_number,
                        method="ocr",
                        ocr_provider=ocr_result.provider,
                        char_count=len(ocr_text),
                        line_count=line_count,
                        word_count=word_count,
                        confidence=ocr_result.confidence,
                        text=ocr_text,
                    )
                )
                ocr_count += 1

            page = None
            if page_number % 25 == 0:
                doc.store_shrink(100)
    finally:
        doc.close()

    return PdfExtractionResult(
        page_count=validation.page_count,
        native_page_count=native_count,
        ocr_page_count=ocr_count,
        skipped_page_count=skipped_count,
        pages=pages,
    )
