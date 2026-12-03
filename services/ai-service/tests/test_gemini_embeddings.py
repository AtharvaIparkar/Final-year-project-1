import json
import math

import httpx
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError
import pytest

from app.api.routes.embeddings import get_embedding_client
from app.core.auth import InternalPrincipal, verify_internal_token
from app.core.config import Settings
from app.main import create_app
from app.schemas.embeddings import EmbeddingServiceError
from app.services.gemini_embeddings import GeminiEmbeddingAdapter

TEST_INTERNAL_TOKEN = "test-internal-token-embeddings"
TEST_GEMINI_KEY = "gemini-secret-key-never-leak-24"


def make_settings(**overrides: object) -> Settings:
    defaults: dict[str, object] = {
        "app_env": "test",
        "ai_service_internal_token": TEST_INTERNAL_TOKEN,
        "gemini_api_key": TEST_GEMINI_KEY,
        "embedding_provider": "gemini",
        "embedding_model": "gemini-embedding-001",
        "embedding_model_version": "001",
        "embedding_dim": 768,
        "embedding_batch_size": 8,
        "embedding_max_retries": 3,
        "embedding_timeout_seconds": 10.0,
    }
    defaults.update(overrides)
    return Settings(**defaults)


def make_raw_vector(dim: int = 768, scale: float = 2.0, seed: int = 1) -> list[float]:
    return [scale * (((idx + seed) % 5) + 1) / float(dim) for idx in range(dim)]


def l2_norm(vec: list[float]) -> float:
    return math.sqrt(sum(v * v for v in vec))


def cosine(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b)) / (l2_norm(a) * l2_norm(b))


def test_embedding_settings_enforce_decision_015_bounds() -> None:
    s = make_settings()
    assert s.embedding_provider == "gemini"
    assert s.embedding_model == "gemini-embedding-001"
    assert s.embedding_model_version == "001"
    assert s.embedding_dim == 768
    assert s.allow_paid_fallback is False

    with pytest.raises(ValidationError):
        make_settings(embedding_batch_size=17)

    with pytest.raises(ValidationError):
        make_settings(embedding_dim=3072)

    with pytest.raises(ValidationError):
        make_settings(embedding_max_retries=4)


async def test_missing_gemini_key_fails_fast_with_zero_outbound_http_calls() -> None:
    calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        adapter = GeminiEmbeddingAdapter(make_settings(gemini_api_key=None), http_client=http_client)
        with pytest.raises(EmbeddingServiceError) as exc_info:
            await adapter.embed_texts(["Synthetic chunk"], input_type="passage")

    assert calls == 0
    assert exc_info.value.status_code == 500
    assert exc_info.value.code == "PROVIDER_CONFIG_ERROR"


async def test_batch_passages_and_query_apply_uniform_adapter_l2_and_header_auth() -> None:
    seen_requests: list[tuple[str, dict[str, str], dict[str, object]]] = []
    raw_doc = make_raw_vector(768, scale=3.5, seed=2)
    raw_query = make_raw_vector(768, scale=0.4, seed=7)

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        seen_requests.append((str(request.url), dict(request.headers), body))
        if str(request.url).endswith(":batchEmbedContents"):
            req_items = body["requests"]
            return httpx.Response(
                200,
                json={"embeddings": [{"values": raw_doc} for _ in req_items]},
            )
        assert str(request.url).endswith(":embedContent")
        return httpx.Response(200, json={"embedding": {"values": raw_query}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        adapter = GeminiEmbeddingAdapter(
            make_settings(embedding_batch_size=8),
            http_client=http_client,
        )
        # 10 synthetic passages -> splits into batches of 8 + 2 cleanly
        passages = [f"Synthetic Indian legal passage #{idx}" for idx in range(10)]
        doc_res = await adapter.embed_texts(
            passages,
            input_type="passage",
            request_id="req-emb-doc",
        )
        query_res = await adapter.embed_texts(
            ["Section 302 IPC circumstantial evidence"],
            input_type="query",
            request_id="req-emb-query",
        )

    assert len(seen_requests) == 3
    for url, headers, payload in seen_requests:
        assert "key=" not in url
        assert TEST_GEMINI_KEY not in url
        assert headers.get("x-goog-api-key") == TEST_GEMINI_KEY
        if url.endswith(":batchEmbedContents"):
            assert len(payload["requests"]) <= 8
            for item in payload["requests"]:
                assert item["taskType"] == "RETRIEVAL_DOCUMENT"
                assert item["outputDimensionality"] == 768
        else:
            assert payload["taskType"] == "RETRIEVAL_QUERY"
            assert payload["outputDimensionality"] == 768

    assert doc_res.normalized_by == "adapter_l2"
    assert doc_res.task_type == "RETRIEVAL_DOCUMENT"
    assert doc_res.model == "gemini-embedding-001"
    assert doc_res.model_version == "001"
    assert doc_res.dimensions == 768
    assert len(doc_res.vectors) == 10
    assert l2_norm(doc_res.vectors[0]) == pytest.approx(1.0, abs=1e-6)
    assert cosine(doc_res.vectors[0], raw_doc) == pytest.approx(1.0, abs=1e-6)

    assert query_res.normalized_by == "adapter_l2"
    assert query_res.task_type == "RETRIEVAL_QUERY"
    assert len(query_res.vectors) == 1
    assert l2_norm(query_res.vectors[0]) == pytest.approx(1.0, abs=1e-6)
    assert cosine(query_res.vectors[0], raw_query) == pytest.approx(1.0, abs=1e-6)


async def test_rejects_zero_norm_dimension_mismatch_nested_tensor_and_nan() -> None:
    bad_payloads = [
        ("zero_norm", {"embedding": {"values": [0.0] * 768}}, 502, "INVALID_PROVIDER_RESPONSE"),
        ("dim_mismatch", {"embedding": {"values": [1.0] * 384}}, 422, "EMBEDDING_DIMENSION_MISMATCH"),
        ("nested_tensor", {"embedding": {"values": [[1.0] * 768]}}, 502, "INVALID_PROVIDER_RESPONSE"),
    ]

    for label, payload, expected_status, expected_code in bad_payloads:
        def handler(_request: httpx.Request, resp_json: dict = payload) -> httpx.Response:
            return httpx.Response(200, json=resp_json)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
            adapter = GeminiEmbeddingAdapter(make_settings(), http_client=http_client)
            with pytest.raises(EmbeddingServiceError) as exc_info:
                await adapter.embed_texts([f"Synthetic {label}"], input_type="query")
        assert exc_info.value.status_code == expected_status, label
        assert exc_info.value.code == expected_code, label

    # Raw text containing NaN JSON token
    def nan_handler(_request: httpx.Request) -> httpx.Response:
        raw_vals = [1.0] * 767 + [float("nan")]
        return httpx.Response(
            200,
            content=json.dumps({"embedding": {"values": raw_vals}}, allow_nan=True).encode("utf-8"),
            headers={"content-type": "application/json"},
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(nan_handler)) as http_client:
        adapter = GeminiEmbeddingAdapter(make_settings(), http_client=http_client)
        with pytest.raises(EmbeddingServiceError) as nan_exc:
            await adapter.embed_texts(["Synthetic nan"], input_type="query")
    assert nan_exc.value.status_code == 502
    assert nan_exc.value.code == "INVALID_PROVIDER_RESPONSE"


async def test_quota_limit_zero_fails_fast_while_transient_429_uses_bounded_retries() -> None:
    # 1. limit: 0 / daily quota -> fails immediately after 1 HTTP call (0 retries, 402 PROVIDER_QUOTA_EXCEEDED)
    quota_calls = 0

    def quota_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal quota_calls
        quota_calls += 1
        return httpx.Response(
            429,
            json={
                "error": {
                    "code": 429,
                    "status": "RESOURCE_EXHAUSTED",
                    "message": f"Quota exceeded limit: 0 for api_key={TEST_GEMINI_KEY}",
                }
            },
        )

    sleep_durations: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleep_durations.append(seconds)

    async with httpx.AsyncClient(transport=httpx.MockTransport(quota_handler)) as http_client:
        adapter = GeminiEmbeddingAdapter(
            make_settings(embedding_max_retries=3),
            http_client=http_client,
            sleep_fn=fake_sleep,
        )
        with pytest.raises(EmbeddingServiceError) as quota_exc:
            await adapter.embed_texts(["Synthetic quota test"], input_type="query")

    assert quota_calls == 1
    assert sleep_durations == []
    assert quota_exc.value.status_code == 402
    assert quota_exc.value.code == "PROVIDER_QUOTA_EXCEEDED"
    assert TEST_GEMINI_KEY not in quota_exc.value.message

    # 2. Transient 429 RPM throttling retries up to 3 times honoring Retry-After, then returns 429 PROVIDER_RATE_LIMITED
    throttle_calls = 0
    throttle_sleeps: list[float] = []

    def throttle_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal throttle_calls
        throttle_calls += 1
        return httpx.Response(
            429,
            headers={"Retry-After": "2"},
            json={
                "error": {
                    "code": 429,
                    "status": "RESOURCE_EXHAUSTED",
                    "message": "Requests per minute rate limit exceeded. Please retry in 2s.",
                }
            },
        )

    async def record_sleep(seconds: float) -> None:
        throttle_sleeps.append(seconds)

    async with httpx.AsyncClient(transport=httpx.MockTransport(throttle_handler)) as http_client:
        adapter = GeminiEmbeddingAdapter(
            make_settings(embedding_max_retries=3),
            http_client=http_client,
            sleep_fn=record_sleep,
        )
        with pytest.raises(EmbeddingServiceError) as throttle_exc:
            await adapter.embed_texts(["Synthetic throttle test"], input_type="query")

    assert throttle_calls == 4  # 1 initial + 3 bounded retries
    assert throttle_sleeps == [2.0, 2.0, 2.0]
    assert throttle_exc.value.status_code == 429
    assert throttle_exc.value.code == "PROVIDER_RATE_LIMITED"

    # 3. Transient 503 succeeds on retry without silent paid fallback
    flaky_calls = 0
    valid_vec = make_raw_vector(768)

    def flaky_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal flaky_calls
        flaky_calls += 1
        if flaky_calls == 1:
            return httpx.Response(503, json={"error": {"status": "UNAVAILABLE", "message": "busy"}})
        return httpx.Response(200, json={"embedding": {"values": valid_vec}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(flaky_handler)) as http_client:
        adapter = GeminiEmbeddingAdapter(
            make_settings(embedding_max_retries=2),
            http_client=http_client,
            sleep_fn=record_sleep,
            jitter_fn=lambda _a, _b: 0.0,
        )
        recovered = await adapter.embed_texts(["Synthetic transient recovery"], input_type="query")

    assert flaky_calls == 2
    assert len(recovered.vectors[0]) == 768
    assert l2_norm(recovered.vectors[0]) == pytest.approx(1.0, abs=1e-6)


async def test_embeddings_endpoint_auth_and_error_redaction() -> None:
    settings = make_settings()
    app = create_app(settings)
    raw_doc = make_raw_vector(768)

    def handler(request: httpx.Request) -> httpx.Response:
        if "quota-trigger" in request.content.decode("utf-8"):
            return httpx.Response(
                401,
                json={"error": {"status": "UNAUTHENTICATED", "message": f"bad key {TEST_GEMINI_KEY}"}},
            )
        return httpx.Response(200, json={"embeddings": [{"values": raw_doc}]})

    mock_http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        app.dependency_overrides[get_embedding_client] = lambda: GeminiEmbeddingAdapter(
            settings,
            http_client=mock_http,
        )
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
            missing_auth = await client.post(
                "/internal/v1/embeddings",
                json={"texts": ["Synthetic text"], "input_type": "passage"},
            )
            ok = await client.post(
                "/internal/v1/embeddings",
                json={"texts": ["Synthetic passage"], "input_type": "passage"},
                headers={"X-Internal-Token": TEST_INTERNAL_TOKEN, "X-Request-Id": "req-emb-ok"},
            )
            auth_err = await client.post(
                "/internal/v1/embeddings",
                json={"texts": ["quota-trigger"], "input_type": "passage"},
                headers={"X-Internal-Token": TEST_INTERNAL_TOKEN, "X-Request-Id": "req-emb-err"},
            )

        assert missing_auth.status_code == 401
        assert ok.status_code == 200
        assert ok.headers.get("x-request-id") == "req-emb-ok"
        assert ok.json()["normalized_by"] == "adapter_l2"
        assert ok.json()["dimensions"] == 768

        assert auth_err.status_code == 500
        assert auth_err.json()["error"]["code"] == "PROVIDER_CONFIG_ERROR"
        assert TEST_GEMINI_KEY not in auth_err.text

        app.dependency_overrides[verify_internal_token] = lambda: InternalPrincipal(
            service="backend",
            scopes=("internal:read",),
        )
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
            forbidden = await client.post(
                "/internal/v1/embeddings",
                json={"texts": ["Synthetic text"], "input_type": "passage"},
            )
        assert forbidden.status_code == 403
    finally:
        await mock_http.aclose()
