import io
from unittest.mock import patch

import fitz
import httpx
from httpx import ASGITransport, AsyncClient
from PIL import Image, ImageDraw
from pydantic import ValidationError
import pytesseract
import pytest

from app.core.auth import InternalPrincipal, verify_internal_token
from app.core.config import Settings
from app.main import create_app
from app.schemas.ingestion import IngestionServiceError
from app.services.ocr_adapter import (
    DisabledOCRAdapter,
    ExternalOCRAdapter,
    OcrResult,
    OcrSpaceOCRAdapter,
    TesseractOCRAdapter,
    build_ocr_adapter,
)
from app.services.pdf_extractor import extract_pdf_pages

TEST_INTERNAL_TOKEN = "test-internal-token-phase2-3"
TEST_OCR_API_KEY = "ocr-secret-key-must-never-leak"


def make_settings(**overrides: object) -> Settings:
    defaults: dict[str, object] = {
        "app_env": "test",
        "ai_service_internal_token": TEST_INTERNAL_TOKEN,
        "ocr_provider": "tesseract",
        "ocr_enabled": True,
        "ocr_text_density_threshold": 80,
        "ocr_dpi": 150,
        "ocr_languages": "eng",
        "ocr_timeout_seconds": 15.0,
        "max_upload_mb": 5,
        "max_pdf_pages": 10,
    }
    defaults.update(overrides)
    return Settings(**defaults)


def make_png_bytes(label: str = "SYNTHETIC SCAN") -> bytes:
    img = Image.new("RGB", (400, 120), color=(255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.text((20, 40), label, fill=(0, 0, 0))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    img.close()
    return buf.getvalue()


def make_text_pdf(pages_text: list[str], *, password: str | None = None) -> bytes:
    doc = fitz.open()
    try:
        for text in pages_text:
            page = doc.new_page()
            page.insert_text((72, 72), text, fontsize=11)
        if password is not None:
            return doc.tobytes(
                encryption=fitz.PDF_ENCRYPT_AES_256,
                owner_pw=f"owner-{password}",
                user_pw=password,
                permissions=0,
            )
        return doc.tobytes()
    finally:
        doc.close()


def make_scanned_pdf(page_count: int = 1) -> bytes:
    doc = fitz.open()
    png_bytes = make_png_bytes()
    try:
        for idx in range(page_count):
            page = doc.new_page()
            page.insert_image(fitz.Rect(50, 50, 350, 170), stream=png_bytes)
        return doc.tobytes()
    finally:
        doc.close()


def make_mixed_pdf(native_text: str) -> bytes:
    doc = fitz.open()
    png_bytes = make_png_bytes("PAGE TWO SCAN")
    try:
        page1 = doc.new_page()
        page1.insert_text((72, 72), native_text, fontsize=11)
        page2 = doc.new_page()
        page2.insert_image(fitz.Rect(50, 50, 350, 170), stream=png_bytes)
        return doc.tobytes()
    finally:
        doc.close()


def make_blank_pdf() -> bytes:
    doc = fitz.open()
    try:
        doc.new_page()
        return doc.tobytes()
    finally:
        doc.close()


class _FakeOcrAdapter:
    def __init__(self, *, provider_name: str = "fake-ocr", text: str = "OCR extracted legal text") -> None:
        self.provider_name = provider_name
        self.text = text
        self.calls: list[int] = []

    async def extract_text(
        self,
        *,
        image_bytes: bytes,
        page_number: int,
        request_id: str | None = None,
    ) -> OcrResult:
        assert len(image_bytes) > 0
        self.calls.append(page_number)
        return OcrResult(text=self.text, confidence=0.92, provider=self.provider_name)


def test_settings_bounds_and_ocr_secret_masking() -> None:
    settings = make_settings(ocr_external_api_key=TEST_OCR_API_KEY)
    assert TEST_OCR_API_KEY not in repr(settings)

    with pytest.raises(ValidationError):
        make_settings(ocr_dpi=30)

    with pytest.raises(ValidationError):
        make_settings(max_upload_mb=0)

    with pytest.raises(ValidationError):
        make_settings(max_pdf_pages=0)

    with pytest.raises(ValidationError):
        make_settings(ocr_languages="   ")


async def test_validate_pdf_endpoint_accepts_valid_and_scanned_pdfs() -> None:
    app = create_app(make_settings())
    native_pdf = make_text_pdf(
        [
            "In the Supreme Court of India. Synthetic appeal judgment page one text exceeding threshold.",
            "Second page of synthetic Indian High Court decision holding.",
        ]
    )
    scanned_pdf = make_scanned_pdf(page_count=1)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
        res_native = await client.post(
            "/internal/v1/validate-pdf",
            files={"file": ("judgment.pdf", native_pdf, "application/pdf")},
            headers={"X-Internal-Token": TEST_INTERNAL_TOKEN, "X-Request-Id": "req-val-1"},
        )
        res_scanned = await client.post(
            "/internal/v1/validate-pdf",
            files={"file": ("scanned.pdf", scanned_pdf, "application/pdf")},
            headers={"X-Internal-Token": TEST_INTERNAL_TOKEN, "X-Request-Id": "req-val-2"},
        )

    assert res_native.status_code == 200
    assert res_native.headers.get("x-request-id") == "req-val-1"
    assert res_native.json() == {
        "valid": True,
        "page_count": 2,
        "is_encrypted": False,
        "file_size_bytes": len(native_pdf),
    }

    assert res_scanned.status_code == 200
    assert res_scanned.headers.get("x-request-id") == "req-val-2"
    assert res_scanned.json()["page_count"] == 1


async def test_validate_pdf_rejects_invalid_signature_corrupt_empty_blank_encrypted_size_and_pages() -> None:
    app = create_app(make_settings(max_upload_mb=1, max_pdf_pages=2))
    headers = {"X-Internal-Token": TEST_INTERNAL_TOKEN, "X-Request-Id": "req-err-case"}

    bad_sig = b"<html>not a pdf</html>"
    corrupt_pdf = b"%PDF-1.7\nthis-is-corrupted-binary-payload\n%%EOF"
    empty_pdf = b""
    blank_pdf = make_blank_pdf()
    encrypted_pdf = make_text_pdf(["Confidential synthetic page"], password="locked")
    oversized_pages_pdf = make_text_pdf(["Page 1 text", "Page 2 text", "Page 3 text"])
    oversized_bytes = b"%PDF-1.7\n" + (b"0" * (1024 * 1024 + 128))

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
        cases = [
            ("bad_sig.pdf", bad_sig, 422, "INVALID_PDF"),
            ("corrupt.pdf", corrupt_pdf, 422, "INVALID_PDF"),
            ("empty.pdf", empty_pdf, 422, "INVALID_PDF"),
            ("blank.pdf", blank_pdf, 422, "INVALID_PDF"),
            ("encrypted.pdf", encrypted_pdf, 422, "PDF_ENCRYPTED"),
            ("too_many_pages.pdf", oversized_pages_pdf, 422, "PDF_PAGE_LIMIT_EXCEEDED"),
            ("too_large.pdf", oversized_bytes, 413, "PDF_SIZE_LIMIT_EXCEEDED"),
        ]
        for filename, content, expected_status, expected_code in cases:
            res = await client.post(
                "/internal/v1/validate-pdf",
                files={"file": (filename, content, "application/pdf")},
                headers=headers,
            )
            assert res.status_code == expected_status, filename
            assert res.headers.get("x-request-id") == "req-err-case"
            body = res.json()
            assert body["error"]["code"] == expected_code, filename


async def test_validate_pdf_enforces_internal_auth_and_scope() -> None:
    app = create_app(make_settings())
    pdf_bytes = make_text_pdf(["Valid synthetic legal judgment paragraph."])

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
        missing = await client.post(
            "/internal/v1/validate-pdf",
            files={"file": ("doc.pdf", pdf_bytes, "application/pdf")},
        )
        invalid = await client.post(
            "/internal/v1/validate-pdf",
            files={"file": ("doc.pdf", pdf_bytes, "application/pdf")},
            headers={"X-Internal-Token": "wrong-token"},
        )

    assert missing.status_code == 401
    assert invalid.status_code == 401

    app.dependency_overrides[verify_internal_token] = lambda: InternalPrincipal(
        service="backend",
        scopes=("internal:read",),
    )
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
        forbidden = await client.post(
            "/internal/v1/validate-pdf",
            files={"file": ("doc.pdf", pdf_bytes, "application/pdf")},
        )
    assert forbidden.status_code == 403


async def test_extract_pdf_pages_handles_native_scanned_mixed_and_ocr_disabled() -> None:
    native_text = (
        "Supreme Court of India Synthetic Judgment Text Paragraph One. "
        "Section 302 IPC discussion with ample character density."
    )
    mixed_pdf = make_mixed_pdf(native_text)
    fake_adapter = _FakeOcrAdapter(provider_name="tesseract", text="OCR recovered paragraph on page 2.")

    result = await extract_pdf_pages(
        mixed_pdf,
        settings=make_settings(ocr_enabled=True, ocr_text_density_threshold=80),
        ocr_adapter=fake_adapter,
        request_id="req-extract-1",
    )

    assert result.page_count == 2
    assert result.native_page_count == 1
    assert result.ocr_page_count == 1
    assert result.skipped_page_count == 0
    assert fake_adapter.calls == [2]
    assert result.pages[0].page_number == 1
    assert result.pages[0].method == "native"
    assert result.pages[0].line_count >= 1
    assert result.pages[0].word_count > 5
    assert result.pages[1].page_number == 2
    assert result.pages[1].method == "ocr"
    assert result.pages[1].ocr_provider == "tesseract"
    assert result.pages[1].confidence == pytest.approx(0.92)
    assert "OCR recovered paragraph" in result.pages[1].text

    # When ocr_enabled=False, low-text pages are preserved cleanly as skipped_low_text (never dropped).
    skipped_res = await extract_pdf_pages(
        mixed_pdf,
        settings=make_settings(ocr_enabled=False, ocr_text_density_threshold=80),
    )
    assert skipped_res.page_count == 2
    assert skipped_res.native_page_count == 1
    assert skipped_res.skipped_page_count == 1
    assert skipped_res.pages[1].method == "skipped_low_text"
    assert skipped_res.pages[1].ocr_provider is None

    # When ocr_provider='disabled', native PDFs still work while scanned pages fail explicitly.
    native_only = await extract_pdf_pages(
        make_text_pdf([native_text]),
        settings=make_settings(ocr_provider="disabled", ocr_enabled=True),
    )
    assert native_only.native_page_count == 1

    with pytest.raises(IngestionServiceError) as exc_info:
        await extract_pdf_pages(
            make_scanned_pdf(page_count=1),
            settings=make_settings(ocr_provider="disabled", ocr_enabled=True),
        )
    assert exc_info.value.code == "OCR_FAILED"
    assert "disabled" in exc_info.value.message.lower()


async def test_tesseract_ocr_adapter_parses_confidence_and_handles_missing_binary() -> None:
    png_bytes = make_png_bytes()
    adapter = TesseractOCRAdapter(languages="eng", timeout_seconds=10.0)

    mock_data = {
        "text": ["", "Section", "302", "IPC", ""],
        "conf": ["-1", "95", "85", "90", "-1"],
    }
    with patch("app.services.ocr_adapter.pytesseract.image_to_data", return_value=mock_data):
        result = await adapter.extract_text(image_bytes=png_bytes, page_number=1)

    assert result.provider == "tesseract"
    assert result.text == "Section 302 IPC"
    assert result.confidence == pytest.approx(0.9)

    with patch(
        "app.services.ocr_adapter.pytesseract.image_to_data",
        side_effect=pytesseract.TesseractNotFoundError(),
    ):
        with pytest.raises(IngestionServiceError) as missing_exc:
            await adapter.extract_text(image_bytes=png_bytes, page_number=1)
    assert missing_exc.value.code == "OCR_FAILED"


async def test_external_and_ocr_space_adapters_validate_responses_timeouts_and_redaction() -> None:
    png_bytes = make_png_bytes()

    # Unconfigured external webhook fails fast with PROVIDER_CONFIG_ERROR
    with pytest.raises(IngestionServiceError) as bad_cfg:
        build_ocr_adapter(make_settings(ocr_provider="custom_webhook", ocr_external_url=None))
    assert bad_cfg.value.code == "PROVIDER_CONFIG_ERROR"

    with pytest.raises(IngestionServiceError) as bad_space_cfg:
        build_ocr_adapter(make_settings(ocr_provider="ocr_space", ocr_external_api_key=None))
    assert bad_space_cfg.value.code == "PROVIDER_CONFIG_ERROR"

    # Custom webhook success
    captured_headers: dict[str, str] = {}

    def webhook_ok(request: httpx.Request) -> httpx.Response:
        captured_headers.update(dict(request.headers))
        return httpx.Response(200, json={"text": "Custom OCR text", "confidence": 0.88})

    async with httpx.AsyncClient(transport=httpx.MockTransport(webhook_ok)) as client:
        webhook_adapter = ExternalOCRAdapter(
            endpoint_url="https://ocr.internal.test/parse",
            api_key=make_settings(ocr_external_api_key=TEST_OCR_API_KEY).ocr_external_api_key,
            provider_name="custom_webhook",
            http_client=client,
        )
        ok_res = await webhook_adapter.extract_text(
            image_bytes=png_bytes,
            page_number=1,
            request_id="req-webhook-1",
        )
    assert ok_res == OcrResult(text="Custom OCR text", confidence=0.88, provider="custom_webhook")
    assert captured_headers.get("x-request-id") == "req-webhook-1"
    assert captured_headers.get("authorization") == f"Bearer {TEST_OCR_API_KEY}"

    # Malformed webhook JSON & timeout must fail cleanly without leaking key
    def webhook_malformed(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"unexpected": "shape"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(webhook_malformed)) as client:
        webhook_adapter = ExternalOCRAdapter(
            endpoint_url="https://ocr.internal.test/parse",
            api_key=make_settings(ocr_external_api_key=TEST_OCR_API_KEY).ocr_external_api_key,
            provider_name="custom_webhook",
            http_client=client,
        )
        with pytest.raises(IngestionServiceError) as malformed_exc:
            await webhook_adapter.extract_text(image_bytes=png_bytes, page_number=1)
    assert malformed_exc.value.code == "OCR_FAILED"
    assert TEST_OCR_API_KEY not in malformed_exc.value.message

    def webhook_timeout(_request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out")

    async with httpx.AsyncClient(transport=httpx.MockTransport(webhook_timeout)) as client:
        webhook_adapter = ExternalOCRAdapter(
            endpoint_url="https://ocr.internal.test/parse",
            api_key=make_settings(ocr_external_api_key=TEST_OCR_API_KEY).ocr_external_api_key,
            provider_name="custom_webhook",
            http_client=client,
        )
        with pytest.raises(IngestionServiceError) as timeout_exc:
            await webhook_adapter.extract_text(image_bytes=png_bytes, page_number=1)
    assert timeout_exc.value.status_code == 504
    assert timeout_exc.value.code == "OCR_FAILED"
    assert TEST_OCR_API_KEY not in timeout_exc.value.message

    # OCR.space success and error rejection
    space_headers: dict[str, str] = {}

    def ocr_space_ok(request: httpx.Request) -> httpx.Response:
        space_headers.update(dict(request.headers))
        return httpx.Response(
            200,
            json={
                "OCRExitCode": 1,
                "IsErroredOnProcessing": False,
                "ParsedResults": [{"ParsedText": "OCR.space synthetic legal judgment text"}],
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(ocr_space_ok)) as client:
        space_adapter = OcrSpaceOCRAdapter(
            api_key=make_settings(ocr_external_api_key=TEST_OCR_API_KEY).ocr_external_api_key,
            http_client=client,
        )
        space_res = await space_adapter.extract_text(
            image_bytes=png_bytes,
            page_number=1,
            request_id="req-space-1",
        )
    assert space_res.provider == "ocr_space"
    assert space_res.text == "OCR.space synthetic legal judgment text"
    assert space_headers.get("apikey") == TEST_OCR_API_KEY

    def ocr_space_errored(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "OCRExitCode": 99,
                "IsErroredOnProcessing": True,
                "ParsedResults": [],
                "ErrorMessage": ["Engine error"],
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(ocr_space_errored)) as client:
        space_adapter = OcrSpaceOCRAdapter(
            api_key=make_settings(ocr_external_api_key=TEST_OCR_API_KEY).ocr_external_api_key,
            http_client=client,
        )
        with pytest.raises(IngestionServiceError) as space_err:
            await space_adapter.extract_text(image_bytes=png_bytes, page_number=1)
    assert space_err.value.code == "OCR_FAILED"
    assert TEST_OCR_API_KEY not in space_err.value.message


def test_disabled_ocr_adapter_factory() -> None:
    adapter = build_ocr_adapter(make_settings(ocr_provider="disabled"))
    assert isinstance(adapter, DisabledOCRAdapter)
