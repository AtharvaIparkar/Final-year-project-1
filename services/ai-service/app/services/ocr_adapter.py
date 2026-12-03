import asyncio
import io
from typing import Any, Protocol
from urllib.parse import urlparse

import httpx
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field, SecretStr, ValidationError
import pytesseract

from app.core.config import Settings
from app.core.logging import redact_secrets
from app.schemas.ingestion import IngestionServiceError

DEFAULT_OCR_SPACE_URL = "https://api.ocr.space/parse/image"


class OcrResult(BaseModel):
    """Normalized page OCR output returned by any configured OCRAdapter."""

    text: str
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    provider: str


class _CustomWebhookResponse(BaseModel):
    text: str
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)


class _OcrSpaceParsedItem(BaseModel):
    ParsedText: str


class _OcrSpaceResponse(BaseModel):
    OCRExitCode: int
    IsErroredOnProcessing: bool = False
    ParsedResults: list[_OcrSpaceParsedItem] = Field(default_factory=list)
    ErrorMessage: list[str] | str | None = None


class OCRAdapter(Protocol):
    """Protocol for configurable page-level OCR backends."""

    provider_name: str

    async def extract_text(
        self,
        *,
        image_bytes: bytes,
        page_number: int,
        request_id: str | None = None,
    ) -> OcrResult: ...


def _validate_http_url(url: str | None, *, provider: str) -> str:
    if not url or not url.strip():
        raise IngestionServiceError(
            status_code=503,
            code="PROVIDER_CONFIG_ERROR",
            message=f"OCR provider '{provider}' requires OCR_EXTERNAL_URL to be configured",
        )
    cleaned = url.strip()
    parsed = urlparse(cleaned)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise IngestionServiceError(
            status_code=503,
            code="PROVIDER_CONFIG_ERROR",
            message=f"OCR provider '{provider}' requires a valid http/https OCR_EXTERNAL_URL",
        )
    return cleaned


class DisabledOCRAdapter:
    """Fails explicitly whenever OCR is invoked while provider is set to 'disabled'."""

    provider_name = "disabled"

    async def extract_text(
        self,
        *,
        image_bytes: bytes,
        page_number: int,
        request_id: str | None = None,
    ) -> OcrResult:
        raise IngestionServiceError(
            status_code=422,
            code="OCR_FAILED",
            message="OCR is disabled (OCR_PROVIDER=disabled) and required for low-text pages",
            details={"page_number": page_number, "ocr_provider": self.provider_name},
        )


class TesseractOCRAdapter:
    """Local Tesseract OCR adapter running off the async event loop with bounded timeouts."""

    provider_name = "tesseract"

    def __init__(self, *, languages: str = "eng", timeout_seconds: float = 30.0) -> None:
        self.languages = languages
        self.timeout_seconds = timeout_seconds

    def _run_tesseract_sync(self, image_bytes: bytes) -> OcrResult:
        image: Image.Image | None = None
        try:
            image = Image.open(io.BytesIO(image_bytes))
            raw_data: dict[str, list[Any]] = pytesseract.image_to_data(
                image,
                lang=self.languages,
                output_type=pytesseract.Output.DICT,
                timeout=self.timeout_seconds,
            )
        except pytesseract.TesseractNotFoundError as exc:
            raise IngestionServiceError(
                status_code=502,
                code="OCR_FAILED",
                message="Tesseract binary is unavailable on the server",
            ) from exc
        except (
            pytesseract.TesseractError,
            UnidentifiedImageError,
            RuntimeError,
            OSError,
            TimeoutError,
            ValueError,
        ) as exc:
            raise IngestionServiceError(
                status_code=502,
                code="OCR_FAILED",
                message="Tesseract OCR failed while processing page image",
            ) from exc
        finally:
            if image is not None:
                image.close()

        words: list[str] = []
        confidences: list[float] = []
        raw_texts = raw_data.get("text", [])
        raw_confs = raw_data.get("conf", [])

        for idx, token in enumerate(raw_texts):
            word = str(token).strip()
            if not word:
                continue
            words.append(word)
            if idx < len(raw_confs):
                try:
                    conf_val = float(raw_confs[idx])
                except (TypeError, ValueError):
                    continue
                if conf_val >= 0.0:
                    confidences.append(min(max(conf_val / 100.0, 0.0), 1.0))

        avg_confidence = (
            round(sum(confidences) / len(confidences), 4) if confidences else None
        )
        return OcrResult(
            text=" ".join(words),
            confidence=avg_confidence,
            provider=self.provider_name,
        )

    async def extract_text(
        self,
        *,
        image_bytes: bytes,
        page_number: int,
        request_id: str | None = None,
    ) -> OcrResult:
        return await asyncio.to_thread(self._run_tesseract_sync, image_bytes)


class ExternalOCRAdapter:
    """HTTP adapter for custom external OCR webhooks ('external' / 'custom_webhook')."""

    def __init__(
        self,
        *,
        endpoint_url: str | None,
        api_key: SecretStr | None = None,
        languages: str = "eng",
        timeout_seconds: float = 30.0,
        provider_name: str = "custom_webhook",
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.provider_name = provider_name
        self.endpoint_url = _validate_http_url(endpoint_url, provider=provider_name)
        self.api_key = api_key
        self.languages = languages
        self.timeout_seconds = timeout_seconds
        self._http_client = http_client

    async def extract_text(
        self,
        *,
        image_bytes: bytes,
        page_number: int,
        request_id: str | None = None,
    ) -> OcrResult:
        headers: dict[str, str] = {}
        if request_id:
            headers["X-Request-Id"] = request_id
        if self.api_key is not None and self.api_key.get_secret_value().strip():
            headers["Authorization"] = f"Bearer {self.api_key.get_secret_value().strip()}"

        files = {"file": (f"page-{page_number}.png", image_bytes, "image/png")}
        data = {"page_number": str(page_number), "languages": self.languages}

        try:
            if self._http_client is not None:
                response = await self._http_client.post(
                    self.endpoint_url,
                    files=files,
                    data=data,
                    headers=headers,
                    timeout=self.timeout_seconds,
                )
            else:
                async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
                    response = await client.post(
                        self.endpoint_url,
                        files=files,
                        data=data,
                        headers=headers,
                    )
        except httpx.TimeoutException as exc:
            raise IngestionServiceError(
                status_code=504,
                code="OCR_FAILED",
                message=f"External OCR provider '{self.provider_name}' timed out",
                details={"page_number": page_number, "ocr_provider": self.provider_name},
            ) from exc
        except httpx.RequestError as exc:
            raise IngestionServiceError(
                status_code=502,
                code="OCR_FAILED",
                message=redact_secrets(
                    f"External OCR provider '{self.provider_name}' network request failed"
                ),
                details={"page_number": page_number, "ocr_provider": self.provider_name},
            ) from exc

        if response.status_code >= 400:
            raise IngestionServiceError(
                status_code=502,
                code="OCR_FAILED",
                message=(
                    f"External OCR provider '{self.provider_name}' returned "
                    f"HTTP {response.status_code}"
                ),
                details={
                    "page_number": page_number,
                    "ocr_provider": self.provider_name,
                    "upstream_status": response.status_code,
                },
            )

        try:
            payload = _CustomWebhookResponse.model_validate(response.json())
        except (ValueError, ValidationError) as exc:
            raise IngestionServiceError(
                status_code=502,
                code="OCR_FAILED",
                message=f"External OCR provider '{self.provider_name}' returned invalid JSON",
                details={"page_number": page_number, "ocr_provider": self.provider_name},
            ) from exc

        return OcrResult(
            text=payload.text.strip(),
            confidence=payload.confidence,
            provider=self.provider_name,
        )


class OcrSpaceOCRAdapter:
    """HTTP adapter for OCR.space external OCR provider."""

    provider_name = "ocr_space"

    def __init__(
        self,
        *,
        api_key: SecretStr | None,
        endpoint_url: str | None = None,
        languages: str = "eng",
        timeout_seconds: float = 30.0,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        if api_key is None or not api_key.get_secret_value().strip():
            raise IngestionServiceError(
                status_code=503,
                code="PROVIDER_CONFIG_ERROR",
                message="OCR provider 'ocr_space' requires OCR_EXTERNAL_API_KEY to be configured",
            )
        self.api_key = api_key
        self.endpoint_url = _validate_http_url(
            endpoint_url or DEFAULT_OCR_SPACE_URL,
            provider=self.provider_name,
        )
        self.languages = languages
        self.timeout_seconds = timeout_seconds
        self._http_client = http_client

    async def extract_text(
        self,
        *,
        image_bytes: bytes,
        page_number: int,
        request_id: str | None = None,
    ) -> OcrResult:
        headers: dict[str, str] = {"apikey": self.api_key.get_secret_value().strip()}
        if request_id:
            headers["X-Request-Id"] = request_id

        files = {"file": (f"page-{page_number}.png", image_bytes, "image/png")}
        data = {
            "language": self.languages,
            "isOverlayRequired": "false",
        }

        try:
            if self._http_client is not None:
                response = await self._http_client.post(
                    self.endpoint_url,
                    files=files,
                    data=data,
                    headers=headers,
                    timeout=self.timeout_seconds,
                )
            else:
                async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
                    response = await client.post(
                        self.endpoint_url,
                        files=files,
                        data=data,
                        headers=headers,
                    )
        except httpx.TimeoutException as exc:
            raise IngestionServiceError(
                status_code=504,
                code="OCR_FAILED",
                message="External OCR provider 'ocr_space' timed out",
                details={"page_number": page_number, "ocr_provider": self.provider_name},
            ) from exc
        except httpx.RequestError as exc:
            raise IngestionServiceError(
                status_code=502,
                code="OCR_FAILED",
                message="External OCR provider 'ocr_space' network request failed",
                details={"page_number": page_number, "ocr_provider": self.provider_name},
            ) from exc

        if response.status_code >= 400:
            raise IngestionServiceError(
                status_code=502,
                code="OCR_FAILED",
                message=f"External OCR provider 'ocr_space' returned HTTP {response.status_code}",
                details={
                    "page_number": page_number,
                    "ocr_provider": self.provider_name,
                    "upstream_status": response.status_code,
                },
            )

        try:
            parsed = _OcrSpaceResponse.model_validate(response.json())
        except (ValueError, ValidationError) as exc:
            raise IngestionServiceError(
                status_code=502,
                code="OCR_FAILED",
                message="External OCR provider 'ocr_space' returned invalid JSON",
                details={"page_number": page_number, "ocr_provider": self.provider_name},
            ) from exc

        if parsed.IsErroredOnProcessing or parsed.OCRExitCode not in {1, 2} or not parsed.ParsedResults:
            raise IngestionServiceError(
                status_code=502,
                code="OCR_FAILED",
                message="External OCR provider 'ocr_space' rejected or failed to parse page image",
                details={
                    "page_number": page_number,
                    "ocr_provider": self.provider_name,
                    "exit_code": parsed.OCRExitCode,
                },
            )

        combined_text = "\n".join(item.ParsedText.strip() for item in parsed.ParsedResults).strip()
        return OcrResult(
            text=combined_text,
            confidence=None,
            provider=self.provider_name,
        )


def build_ocr_adapter(
    settings: Settings,
    *,
    http_client: httpx.AsyncClient | None = None,
) -> OCRAdapter:
    """Instantiate the explicitly configured OCR adapter without silent provider switching."""
    match settings.ocr_provider:
        case "disabled":
            return DisabledOCRAdapter()
        case "tesseract":
            return TesseractOCRAdapter(
                languages=settings.ocr_languages,
                timeout_seconds=settings.ocr_timeout_seconds,
            )
        case "external" | "custom_webhook":
            return ExternalOCRAdapter(
                endpoint_url=settings.ocr_external_url,
                api_key=settings.ocr_external_api_key,
                languages=settings.ocr_languages,
                timeout_seconds=settings.ocr_timeout_seconds,
                provider_name=settings.ocr_provider,
                http_client=http_client,
            )
        case "ocr_space":
            return OcrSpaceOCRAdapter(
                api_key=settings.ocr_external_api_key,
                endpoint_url=settings.ocr_external_url,
                languages=settings.ocr_languages,
                timeout_seconds=settings.ocr_timeout_seconds,
                http_client=http_client,
            )
        case _:
            raise IngestionServiceError(
                status_code=503,
                code="PROVIDER_CONFIG_ERROR",
                message=f"Unsupported OCR provider: {settings.ocr_provider}",
            )
