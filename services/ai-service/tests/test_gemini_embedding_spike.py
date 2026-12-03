from __future__ import annotations

import json
import math
from pathlib import Path

import httpx
import pytest

from scripts.gemini_embedding_spike import (
    GEMINI_BATCH_EMBED_ENDPOINT,
    GEMINI_EMBED_CONTENT_ENDPOINT,
    GEMINI_MODEL_ID,
    GEMINI_MODEL_RESOURCE,
    GEMINI_MODELS_ENDPOINT,
    OUTCOME_AMBIGUOUS_404,
    OUTCOME_AUTH_BLOCKED,
    OUTCOME_CATALOG_ABSENT_BUT_WORKS,
    OUTCOME_ENDPOINT_NOT_FOUND,
    OUTCOME_INVALID_REQUEST,
    OUTCOME_MODEL_NOT_FOUND,
    OUTCOME_PROVIDER_UNAVAILABLE,
    OUTCOME_QUOTA_BLOCKED,
    OUTCOME_RATE_LIMITED,
    OUTCOME_VERIFIED,
    TASK_TYPE_DOCUMENT,
    TASK_TYPE_QUERY,
    MissingCredentialError,
    SpikeProtocolError,
    main,
    render_gemini_spike_markdown,
    run_gemini_compatibility_spike,
    validate_batch_embed_response,
    validate_embed_content_response,
)

FAKE_GEMINI_API_KEY = "AIzaSyTestFakeSecretGeminiKeyNeverLeak999"


def _vector(dim: int, *, scale: float = 1.0, bias_first: float = 0.0) -> list[float]:
    raw = [1.0 + (bias_first if i == 0 else 0.0) for i in range(dim)]
    norm = math.sqrt(sum(v * v for v in raw))
    return [scale * (v / norm) for v in raw]


def _catalog_payload(
    *,
    include_embedding_model: bool = True,
    version: str | None = "1.0",
) -> dict[str, object]:
    models: list[dict[str, object]] = [
        {"name": "models/gemini-2.5-flash", "supportedGenerationMethods": ["generateContent"]}
    ]
    if include_embedding_model:
        entry: dict[str, object] = {
            "name": GEMINI_MODEL_RESOURCE,
            "supportedGenerationMethods": ["embedContent"],
            "inputTokenLimit": 2048,
            "outputTokenLimit": 1,
        }
        if version is not None:
            entry["version"] = version
        models.append(entry)
    return {"models": models}


# 1. Missing key produces zero HTTP requests.
def test_missing_gemini_key_produces_zero_http_requests(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    calls = 0

    def fail_if_called(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={})

    transport = httpx.MockTransport(fail_if_called)

    with pytest.raises(MissingCredentialError):
        run_gemini_compatibility_spike(env={}, transport=transport)
    with pytest.raises(MissingCredentialError):
        run_gemini_compatibility_spike(env={"GEMINI_API_KEY": "   \n "}, transport=transport)

    assert calls == 0

    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    report_path = tmp_path / "should-not-write.md"
    exit_code = main(["--report", str(report_path)])
    captured = capsys.readouterr()

    assert exit_code == 2
    assert "GEMINI_API_KEY is missing" in captured.err
    assert not report_path.exists()


# 2, 3, 4, 5, 13. Catalogue response, 768 & 1536 dims, query/document tasks, and batch validation.
def test_catalog_768_1536_task_types_and_staged_batches_succeed() -> None:
    observed_single: list[tuple[str, int, str]] = []
    observed_batches: list[tuple[int, int]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        assert "key=" not in url
        assert request.headers.get("x-goog-api-key") == FAKE_GEMINI_API_KEY

        if url == GEMINI_MODELS_ENDPOINT:
            return httpx.Response(200, json=_catalog_payload(include_embedding_model=True, version="001"))

        body = json.loads(request.content.decode("utf-8"))
        if url == GEMINI_EMBED_CONTENT_ENDPOINT:
            dim = body["outputDimensionality"]
            task_type = body["taskType"]
            text = body["content"]["parts"][0]["text"]
            observed_single.append((task_type, dim, text))
            assert body["model"] == GEMINI_MODEL_RESOURCE
            return httpx.Response(
                200,
                headers={"x-ratelimit-remaining-requests": "99"},
                json={
                    "embedding": {"values": _vector(dim, scale=1.0)},
                    "usageMetadata": {"promptTokenCount": 14, "totalTokenCount": 14},
                },
            )

        if url == GEMINI_BATCH_EMBED_ENDPOINT:
            reqs = body["requests"]
            dim = reqs[0]["outputDimensionality"]
            assert all(r["taskType"] == TASK_TYPE_DOCUMENT and r["outputDimensionality"] == dim for r in reqs)
            observed_batches.append((len(reqs), dim))
            return httpx.Response(
                200,
                headers={"x-ratelimit-remaining-tokens": "29500"},
                json={
                    "embeddings": [
                        {"values": _vector(dim, scale=1.0, bias_first=float(i) * 0.01)}
                        for i in range(len(reqs))
                    ],
                    "usageMetadata": {"promptTokenCount": len(reqs) * 10, "totalTokenCount": len(reqs) * 10},
                },
            )

        return httpx.Response(404)

    report = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=httpx.MockTransport(handler),
    )

    assert report.outcome == OUTCOME_VERIFIED
    assert report.availability_status == "VERIFIED"
    assert report.catalog_check.model_listed is True
    assert report.catalog_check.input_token_limit == 2048
    assert report.model_version == "001"
    assert report.verified_dimensions == [768, 1536]
    assert set(report.diagnostic_cosine_by_dim.keys()) == {768, 1536}
    assert any(t == TASK_TYPE_DOCUMENT and d == 768 for t, d, _ in observed_single)
    assert any(t == TASK_TYPE_QUERY and d == 768 for t, d, _ in observed_single)
    assert any(t == TASK_TYPE_DOCUMENT and d == 1536 for t, d, _ in observed_single)
    assert any(t == TASK_TYPE_QUERY and d == 1536 for t, d, _ in observed_single)
    assert observed_batches == [(8, 768), (16, 768), (32, 768), (8, 1536), (16, 1536), (32, 1536)]

    stage_map = {s.stage_label: s for s in report.stages}
    assert stage_map["doc_1_dim_768"].observed_dim == 768
    assert stage_map["doc_1_dim_1536"].observed_dim == 1536
    assert stage_map["batch_16_dim_768"].usage_metadata == {"promptTokenCount": 160, "totalTokenCount": 160}
    assert stage_map["batch_8_dim_768"].rate_limit_headers == {"x-ratelimit-remaining-tokens": "29500"}


def test_catalog_absent_still_runs_direct_probe() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GEMINI_MODELS_ENDPOINT:
            return httpx.Response(200, json=_catalog_payload(include_embedding_model=False))
        body = json.loads(request.content.decode("utf-8"))
        if str(request.url) == GEMINI_EMBED_CONTENT_ENDPOINT:
            return httpx.Response(200, json={"embedding": {"values": _vector(body["outputDimensionality"])}})
        reqs = body["requests"]
        return httpx.Response(
            200,
            json={"embeddings": [{"values": _vector(reqs[0]["outputDimensionality"])} for _ in reqs]},
        )

    report = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=httpx.MockTransport(handler),
        dimensions=(768,),
    )
    assert report.catalog_check.model_listed is False
    assert report.outcome == OUTCOME_CATALOG_ABSENT_BUT_WORKS
    assert report.availability_status == "VERIFIED"


# 6, 7, 8. Shape/finite validation, raw unnormalized L2 norm measurement (zero auto-normalization), malformed responses.
def test_shape_finite_unnormalized_l2_norm_and_malformed_validation() -> None:
    # Reduced MRL vectors returned unnormalized (scale=0.62) must NOT be normalized silently
    unnorm_single = validate_embed_content_response(
        {"embedding": {"values": _vector(768, scale=0.62)}},
        expected_dim=768,
    )
    assert unnorm_single.provider_normalized is False
    assert unnorm_single.min_norm == pytest.approx(0.62, abs=1e-4)
    assert unnorm_single.vectors[0] == pytest.approx(_vector(768, scale=0.62))

    unnorm_batch = validate_batch_embed_response(
        {
            "embeddings": [
                {"values": _vector(1536, scale=0.5)},
                {"values": _vector(1536, scale=2.0)},
            ]
        },
        expected_count=2,
        expected_dim=1536,
    )
    assert unnorm_batch.provider_normalized is False
    assert unnorm_batch.min_norm == pytest.approx(0.5, abs=1e-4)
    assert unnorm_batch.max_norm == pytest.approx(2.0, abs=1e-4)

    # Dimension mismatch
    with pytest.raises(SpikeProtocolError) as dim_err:
        validate_embed_content_response({"embedding": {"values": [0.1] * 384}}, expected_dim=768)
    assert dim_err.value.code == "EMBEDDING_DIMENSION_MISMATCH"

    # NaN / Infinity / bool rejected
    with pytest.raises(SpikeProtocolError) as nan_err:
        validate_embed_content_response({"embedding": {"values": [float("nan")] + [0.1] * 767}}, expected_dim=768)
    assert nan_err.value.code == "INVALID_PROVIDER_RESPONSE"

    with pytest.raises(SpikeProtocolError) as inf_err:
        validate_embed_content_response({"embedding": {"values": [float("inf")] + [0.1] * 767}}, expected_dim=768)
    assert inf_err.value.code == "INVALID_PROVIDER_RESPONSE"

    # Nested 3D token array inside embedding rejected
    with pytest.raises(SpikeProtocolError) as nested_err:
        validate_embed_content_response({"embedding": {"values": [[0.1, 0.2]]}}, expected_dim=1)
    assert nested_err.value.code == "UNSUPPORTED_TOKEN_EMBEDDING"

    # Missing embedding object / batch count mismatch
    with pytest.raises(SpikeProtocolError):
        validate_embed_content_response({"unexpected": []}, expected_dim=768)
    with pytest.raises(SpikeProtocolError):
        validate_batch_embed_response({"embeddings": [{"values": [0.1] * 768}]}, expected_count=2, expected_dim=768)


# 9, 14. Auth/permission errors & key redaction in logs/reports.
@pytest.mark.parametrize(
    ("status_code", "rpc_status"),
    [
        (401, "UNAUTHENTICATED"),
        (403, "PERMISSION_DENIED"),
    ],
)
def test_auth_and_permission_errors_abort_and_redact_key(
    status_code: int,
    rpc_status: str,
) -> None:
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        assert "key=" not in str(request.url)
        return httpx.Response(
            status_code,
            json={
                "error": {
                    "code": status_code,
                    "status": rpc_status,
                    "message": f"API key rejected: x-goog-api-key={FAKE_GEMINI_API_KEY} ?key={FAKE_GEMINI_API_KEY}",
                }
            },
        )

    report = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=httpx.MockTransport(handler),
    )
    assert calls == 1
    assert report.outcome == OUTCOME_AUTH_BLOCKED
    assert report.availability_status == "UNVERIFIED"

    md = render_gemini_spike_markdown(report)
    raw = json.dumps(report.to_dict())
    assert FAKE_GEMINI_API_KEY not in md
    assert FAKE_GEMINI_API_KEY not in raw
    assert "[REDACTED]" in md


# 10. Model-not-found vs endpoint-not-found vs ambiguous 404.
def test_404_distinguishes_model_endpoint_and_ambiguous() -> None:
    def mk_transport(message: str) -> httpx.MockTransport:
        def handler(request: httpx.Request) -> httpx.Response:
            if str(request.url) == GEMINI_MODELS_ENDPOINT:
                return httpx.Response(200, json=_catalog_payload(include_embedding_model=False))
            return httpx.Response(
                404,
                json={"error": {"code": 404, "status": "NOT_FOUND", "message": message}},
            )

        return httpx.MockTransport(handler)

    model_rep = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=mk_transport(f"models/{GEMINI_MODEL_ID} is not found for API version v1beta."),
    )
    assert model_rep.outcome == OUTCOME_MODEL_NOT_FOUND
    assert model_rep.availability_status == "CONCLUSIVE_NO_GO"

    endpoint_rep = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=mk_transport("Invalid URL path /v1beta/models/...:embedContent"),
    )
    assert endpoint_rep.outcome == OUTCOME_ENDPOINT_NOT_FOUND
    assert endpoint_rep.availability_status == "CONCLUSIVE_NO_GO"

    ambig_rep = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=mk_transport("Requested entity was not found."),
    )
    assert ambig_rep.outcome == OUTCOME_AMBIGUOUS_404
    assert ambig_rep.availability_status == "UNVERIFIED"
    assert "NO-GO" not in ambig_rep.recommendation


# 11. Quota/billing vs rate-limiting classification (+ 400 Invalid Request).
def test_quota_rate_limit_and_400_classification() -> None:
    def quota_handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GEMINI_MODELS_ENDPOINT:
            return httpx.Response(200, json=_catalog_payload())
        return httpx.Response(
            429,
            json={
                "error": {
                    "code": 429,
                    "status": "RESOURCE_EXHAUSTED",
                    "message": "Quota exceeded for metric: generativelanguage.googleapis.com/embed_content_requests, limit: 0",
                }
            },
        )

    quota_rep = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=httpx.MockTransport(quota_handler),
    )
    assert quota_rep.outcome == OUTCOME_QUOTA_BLOCKED
    assert quota_rep.availability_status == "UNVERIFIED"
    # Stopped immediately after dim 768 without hitting dim 1536
    assert len(quota_rep.stages) == 1

    def rate_limit_handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GEMINI_MODELS_ENDPOINT:
            return httpx.Response(200, json=_catalog_payload())
        return httpx.Response(
            429,
            headers={"retry-after": "15"},
            json={
                "error": {
                    "code": 429,
                    "status": "RESOURCE_EXHAUSTED",
                    "message": "Too many requests per minute, slow down and retry later.",
                }
            },
        )

    rl_rep = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=httpx.MockTransport(rate_limit_handler),
    )
    assert rl_rep.outcome == OUTCOME_RATE_LIMITED
    assert rl_rep.availability_status == "UNVERIFIED"
    assert rl_rep.stages[0].rate_limit_headers == {"retry-after": "15"}

    # Exact live Free Tier 100-RPM RESOURCE_EXHAUSTED payload must classify as RATE_LIMITED, not QUOTA_BLOCKED
    def live_free_tier_rpm_handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GEMINI_MODELS_ENDPOINT:
            return httpx.Response(200, json=_catalog_payload())
        return httpx.Response(
            429,
            json={
                "error": {
                    "code": 429,
                    "status": "RESOURCE_EXHAUSTED",
                    "message": (
                        "Quota exceeded for metric: generativelanguage.googleapis.com/"
                        "embed_content_free_tier_requests, limit: 100, model: gemini-embedding-1.0, "
                        "description: Embed content requests per minute limit exceeded on Free Tier. "
                        "Please retry in 7.814318685s."
                    ),
                }
            },
        )

    rpm_rep = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=httpx.MockTransport(live_free_tier_rpm_handler),
    )
    assert rpm_rep.outcome == OUTCOME_RATE_LIMITED
    assert rpm_rep.availability_status == "UNVERIFIED"

    # Genuine exhausted daily quota or billing block must classify as QUOTA_BLOCKED
    def daily_quota_handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GEMINI_MODELS_ENDPOINT:
            return httpx.Response(200, json=_catalog_payload())
        return httpx.Response(
            429,
            json={
                "error": {
                    "code": 429,
                    "status": "RESOURCE_EXHAUSTED",
                    "message": (
                        "Quota exceeded for metric: embed_content_free_tier_requests, "
                        "limit: 1000, Embed content requests per day limit exceeded on Free Tier."
                    ),
                }
            },
        )

    daily_rep = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=httpx.MockTransport(daily_quota_handler),
    )
    assert daily_rep.outcome == OUTCOME_QUOTA_BLOCKED
    assert daily_rep.availability_status == "UNVERIFIED"

    def bad_arg_handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GEMINI_MODELS_ENDPOINT:
            return httpx.Response(200, json=_catalog_payload())
        return httpx.Response(
            400,
            json={"error": {"code": 400, "status": "INVALID_ARGUMENT", "message": "Invalid outputDimensionality"}},
        )

    bad_rep = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=httpx.MockTransport(bad_arg_handler),
        dimensions=(768,),
    )
    assert bad_rep.outcome == OUTCOME_INVALID_REQUEST
    assert bad_rep.availability_status == "UNVERIFIED"


# 12. Provider 5xx and network errors.
def test_provider_5xx_and_network_errors() -> None:
    def server_503(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GEMINI_MODELS_ENDPOINT:
            return httpx.Response(200, json=_catalog_payload())
        return httpx.Response(503, json={"error": {"code": 503, "status": "UNAVAILABLE", "message": "Overloaded"}})

    rep_503 = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=httpx.MockTransport(server_503),
    )
    assert rep_503.outcome == OUTCOME_PROVIDER_UNAVAILABLE
    assert rep_503.availability_status == "UNVERIFIED"

    def timeout_transport(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GEMINI_MODELS_ENDPOINT:
            return httpx.Response(200, json=_catalog_payload())
        raise httpx.ReadTimeout("Simulated socket timeout")

    rep_timeout = run_gemini_compatibility_spike(
        env={"GEMINI_API_KEY": FAKE_GEMINI_API_KEY},
        transport=httpx.MockTransport(timeout_transport),
    )
    assert rep_timeout.outcome == OUTCOME_PROVIDER_UNAVAILABLE
    assert rep_timeout.availability_status == "UNVERIFIED"
    assert rep_timeout.stages[0].status_label == "TIMEOUT"
