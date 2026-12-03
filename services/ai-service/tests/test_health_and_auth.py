import logging
import uuid

from fastapi import Depends
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError
import pytest

from app.core.auth import InternalPrincipal, require_internal_scope, verify_internal_token
from app.core.config import Settings
from app.core.logging import JsonLogFormatter
from app.main import create_app

TEST_INTERNAL_TOKEN = "test-internal-token-value-12345"
TEST_GEMINI_KEY = "gemini-secret-do-not-leak"
TEST_OPENROUTER_KEY = "openrouter-secret-do-not-leak"
TEST_HF_TOKEN = "hf-secret-do-not-leak"


def make_test_settings() -> Settings:
    return Settings(
        app_env="test",
        ai_service_internal_token=TEST_INTERNAL_TOKEN,
        gemini_api_key=TEST_GEMINI_KEY,
        openrouter_api_key=TEST_OPENROUTER_KEY,
        hf_api_token=TEST_HF_TOKEN,
    )


def test_config_requires_internal_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AI_SERVICE_INTERNAL_TOKEN", raising=False)
    with pytest.raises(ValidationError):
        Settings()

    monkeypatch.setenv("AI_SERVICE_INTERNAL_TOKEN", "   ")
    with pytest.raises(ValidationError):
        Settings()


def test_config_rejects_paid_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AI_SERVICE_INTERNAL_TOKEN", TEST_INTERNAL_TOKEN)
    monkeypatch.setenv("ALLOW_PAID_FALLBACK", "true")
    with pytest.raises(ValidationError):
        Settings()


def test_config_masks_secrets_in_repr_and_logs() -> None:
    settings = make_test_settings()
    serialized = repr(settings)
    for secret in (TEST_INTERNAL_TOKEN, TEST_GEMINI_KEY, TEST_OPENROUTER_KEY, TEST_HF_TOKEN):
        assert secret not in serialized

    formatter = JsonLogFormatter()
    record = logging.LogRecord(
        name="ai-service.test",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg=f"x-internal-token={TEST_INTERNAL_TOKEN} api_key={TEST_GEMINI_KEY}",
        args=(),
        exc_info=None,
    )
    formatted = formatter.format(record)
    assert TEST_INTERNAL_TOKEN not in formatted
    assert TEST_GEMINI_KEY not in formatted
    assert "[REDACTED]" in formatted


async def test_public_health_returns_ok_and_generates_request_id() -> None:
    app = create_app(make_test_settings())
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.get("/health")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
    generated_id = response.headers.get("x-request-id")
    assert generated_id is not None
    uuid.UUID(generated_id)


async def test_request_id_echoed_when_valid_and_replaced_when_malformed() -> None:
    app = create_app(make_test_settings())
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        valid_res = await client.get("/health", headers={"X-Request-Id": "req-abc_123.4"})
        assert valid_res.headers.get("x-request-id") == "req-abc_123.4"

        malformed_res = await client.get(
            "/health",
            headers={"X-Request-Id": "bad id with spaces;drop"},
        )
        replaced_id = malformed_res.headers.get("x-request-id")
        assert replaced_id is not None
        assert replaced_id != "bad id with spaces;drop"
        uuid.UUID(replaced_id)


async def test_internal_health_missing_token_returns_401_with_request_id() -> None:
    app = create_app(make_test_settings())
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.get(
            "/internal/v1/health",
            headers={"X-Request-Id": "req-missing-auth"},
        )

    assert response.status_code == 401
    assert response.headers.get("x-request-id") == "req-missing-auth"


async def test_internal_health_invalid_token_returns_401_with_request_id() -> None:
    app = create_app(make_test_settings())
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.get(
            "/internal/v1/health",
            headers={
                "X-Internal-Token": "wrong-token",
                "X-Request-Id": "req-invalid-auth",
            },
        )

    assert response.status_code == 401
    assert response.headers.get("x-request-id") == "req-invalid-auth"


async def test_internal_health_valid_token_returns_200_and_no_secrets() -> None:
    app = create_app(make_test_settings())
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.get(
            "/internal/v1/health",
            headers={
                "X-Internal-Token": TEST_INTERNAL_TOKEN,
                "X-Request-Id": "req-valid-auth",
            },
        )

    assert response.status_code == 200
    assert response.headers.get("x-request-id") == "req-valid-auth"
    data = response.json()
    assert data == {
        "status": "ok",
        "service": "ai-service",
        "environment": "test",
        "llm_provider": "gemini",
        "embedding_provider": "gemini",
        "ocr_provider": "tesseract",
        "allow_paid_fallback": False,
    }
    body_text = response.text
    for secret in (TEST_INTERNAL_TOKEN, TEST_GEMINI_KEY, TEST_OPENROUTER_KEY, TEST_HF_TOKEN):
        assert secret not in body_text


async def test_internal_scope_insufficient_permission_returns_403() -> None:
    app = create_app(make_test_settings())

    @app.get("/internal/v1/admin-only")
    async def admin_only(
        _principal: InternalPrincipal = Depends(require_internal_scope("internal:admin")),
    ) -> dict[str, str]:
        return {"status": "ok"}

    app.dependency_overrides[verify_internal_token] = lambda: InternalPrincipal(
        service="backend",
        scopes=("internal:read",),
    )

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.get("/internal/v1/admin-only")

    assert response.status_code == 403
