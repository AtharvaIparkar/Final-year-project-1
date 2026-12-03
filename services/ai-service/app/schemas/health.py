from typing import Literal

from pydantic import BaseModel


class LivenessResponse(BaseModel):
    """Unauthenticated liveness payload."""

    status: Literal["ok"] = "ok"


class HealthResponse(BaseModel):
    """Safe operational health status without secret values."""

    status: Literal["ok"] = "ok"
    service: str
    environment: str
    llm_provider: str
    embedding_provider: str
    ocr_provider: str
    allow_paid_fallback: bool
