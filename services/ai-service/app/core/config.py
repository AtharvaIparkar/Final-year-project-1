from typing import Literal

from pydantic import SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Validated runtime configuration for the stateless AI microservice."""

    model_config = SettingsConfigDict(
        env_file=None,
        case_sensitive=False,
        extra="ignore",
    )

    app_env: Literal["development", "test", "production"] = "development"
    service_name: str = "ai-service"
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"

    ai_service_internal_token: SecretStr

    llm_provider: Literal["gemini", "openrouter"] = "gemini"
    llm_model: str = "gemini-2.0-flash"
    openrouter_api_base_url: str = "https://openrouter.ai/api/v1"
    llm_timeout_seconds: float = 60.0
    llm_max_retries: int = 2
    embedding_provider: Literal["gemini"] = "gemini"
    embedding_model: str = "gemini-embedding-001"
    embedding_model_version: str = "001"
    embedding_dim: int = 768
    embedding_batch_size: int = 16
    embedding_max_retries: int = 3
    embedding_timeout_seconds: float = 30.0
    gemini_api_base_url: str = "https://generativelanguage.googleapis.com/v1beta"
    ocr_provider: Literal["tesseract", "external", "disabled", "ocr_space", "custom_webhook"] = (
        "tesseract"
    )
    ocr_enabled: bool = True
    ocr_text_density_threshold: int = 80
    ocr_dpi: int = 200
    ocr_languages: str = "eng"
    ocr_timeout_seconds: float = 30.0
    ocr_external_url: str | None = None
    ocr_external_api_key: SecretStr | None = None
    max_upload_mb: int = 50
    max_pdf_pages: int = 500
    allow_paid_fallback: bool = False

    gemini_api_key: SecretStr | None = None
    openrouter_api_key: SecretStr | None = None
    hf_api_token: SecretStr | None = None

    @field_validator("ai_service_internal_token")
    @classmethod
    def validate_internal_token_non_empty(cls, value: SecretStr) -> SecretStr:
        if not value.get_secret_value().strip():
            raise ValueError("AI_SERVICE_INTERNAL_TOKEN must not be empty")
        return value

    @field_validator("allow_paid_fallback")
    @classmethod
    def disallow_silent_paid_fallback(cls, value: bool) -> bool:
        if value:
            raise ValueError("ALLOW_PAID_FALLBACK must remain false")
        return value

    @field_validator("ocr_text_density_threshold")
    @classmethod
    def validate_ocr_threshold(cls, value: int) -> int:
        if value < 0:
            raise ValueError("OCR_TEXT_DENSITY_THRESHOLD must be >= 0")
        return value

    @field_validator("ocr_dpi")
    @classmethod
    def validate_ocr_dpi(cls, value: int) -> int:
        if not 72 <= value <= 600:
            raise ValueError("OCR_DPI must be between 72 and 600")
        return value

    @field_validator("ocr_languages")
    @classmethod
    def validate_ocr_languages(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("OCR_LANGUAGES must not be empty")
        return cleaned

    @field_validator("ocr_timeout_seconds")
    @classmethod
    def validate_ocr_timeout(cls, value: float) -> float:
        if not 0 < value <= 300:
            raise ValueError("OCR_TIMEOUT_SECONDS must be between 0 and 300")
        return value

    @field_validator("max_upload_mb")
    @classmethod
    def validate_max_upload_mb(cls, value: int) -> int:
        if not 1 <= value <= 200:
            raise ValueError("MAX_UPLOAD_MB must be between 1 and 200")
        return value

    @field_validator("max_pdf_pages")
    @classmethod
    def validate_max_pdf_pages(cls, value: int) -> int:
        if not 1 <= value <= 5000:
            raise ValueError("MAX_PDF_PAGES must be between 1 and 5000")
        return value

    @field_validator("embedding_dim")
    @classmethod
    def validate_embedding_dim(cls, value: int) -> int:
        if not 1 <= value <= 2000:
            raise ValueError("EMBEDDING_DIM must be between 1 and 2000")
        return value

    @field_validator("embedding_batch_size")
    @classmethod
    def validate_embedding_batch_size(cls, value: int) -> int:
        if not 1 <= value <= 16:
            raise ValueError("EMBEDDING_BATCH_SIZE must be between 1 and 16")
        return value

    @field_validator("embedding_max_retries")
    @classmethod
    def validate_embedding_max_retries(cls, value: int) -> int:
        if not 0 <= value <= 3:
            raise ValueError("EMBEDDING_MAX_RETRIES must be between 0 and 3")
        return value

    @field_validator("embedding_timeout_seconds")
    @classmethod
    def validate_embedding_timeout(cls, value: float) -> float:
        if not 0 < value <= 300:
            raise ValueError("EMBEDDING_TIMEOUT_SECONDS must be between 0 and 300")
        return value

    @field_validator("gemini_api_base_url")
    @classmethod
    def validate_gemini_base_url(cls, value: str) -> str:
        cleaned = value.strip().rstrip("/")
        if not cleaned.startswith(("http://", "https://")):
            raise ValueError("GEMINI_API_BASE_URL must start with http:// or https://")
        return cleaned

    @field_validator("openrouter_api_base_url")
    @classmethod
    def validate_openrouter_base_url(cls, value: str) -> str:
        cleaned = value.strip().rstrip("/")
        if not cleaned.startswith(("http://", "https://")):
            raise ValueError("OPENROUTER_API_BASE_URL must start with http:// or https://")
        return cleaned

    @field_validator("llm_timeout_seconds")
    @classmethod
    def validate_llm_timeout(cls, value: float) -> float:
        if not 0 < value <= 300:
            raise ValueError("LLM_TIMEOUT_SECONDS must be between 0 and 300")
        return value

    @field_validator("llm_max_retries")
    @classmethod
    def validate_llm_max_retries(cls, value: int) -> int:
        if not 0 <= value <= 3:
            raise ValueError("LLM_MAX_RETRIES must be between 0 and 3")
        return value
