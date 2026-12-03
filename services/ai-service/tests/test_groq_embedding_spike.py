from __future__ import annotations

import json
import math
from pathlib import Path

import httpx
import pytest

from scripts.groq_embedding_spike import (
    CANDIDATE_MODEL_IDS,
    GROQ_EMBEDDINGS_ENDPOINT,
    GROQ_MODELS_ENDPOINT,
    OUTCOME_AMBIGUOUS_404,
    OUTCOME_AUTH_BLOCKED,
    OUTCOME_CATALOG_ABSENT_BUT_ENDPOINT_WORKS,
    OUTCOME_ENDPOINT_NOT_FOUND,
    OUTCOME_GROQ_EMBEDDINGS_VERIFIED,
    OUTCOME_MODEL_NOT_FOUND,
    OUTCOME_PROVIDER_UNAVAILABLE,
    OUTCOME_QUOTA_BLOCKED,
    OUTCOME_RATE_LIMITED,
    SEARCH_DOCUMENT_PREFIX,
    SEARCH_QUERY_PREFIX,
    MissingCredentialError,
    SpikeProtocolError,
    main,
    render_groq_spike_markdown,
    run_groq_compatibility_spike,
    validate_openai_embeddings_payload,
)

FAKE_GROQ_API_KEY = "gsk_test_secret_groq_key_never_leak_123456"


def _unit_vector(dim: int, scale: float = 1.0, bias_first: float = 0.0) -> list[float]:
    raw = [1.0 + (bias_first if idx == 0 else 0.0) for idx in range(dim)]
    norm = math.sqrt(sum(v * v for v in raw))
    return [scale * (v / norm) for v in raw]


def _make_openai_embedding_response(
    model_id: str,
    count: int,
    dim: int = 768,
    *,
    scale: float = 1.0,
    reverse_order: bool = False,
) -> dict[str, object]:
    indices = list(reversed(range(count))) if reverse_order else list(range(count))
    data = [
        {
            "object": "embedding",
            "index": idx,
            "embedding": _unit_vector(dim, scale=scale, bias_first=float(idx) * 0.05),
        }
        for idx in indices
    ]
    return {
        "object": "list",
        "data": data,
        "model": model_id,
        "usage": {"prompt_tokens": count * 12, "total_tokens": count * 12},
    }


def test_missing_groq_key_fails_fast_zero_http(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    calls = 0

    def fail_if_called(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={"data": []})

    transport = httpx.MockTransport(fail_if_called)

    with pytest.raises(MissingCredentialError):
        run_groq_compatibility_spike(env={}, transport=transport)
    with pytest.raises(MissingCredentialError):
        run_groq_compatibility_spike(env={"GROQ_API_KEY": "   \t  "}, transport=transport)

    assert calls == 0

    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    report_path = tmp_path / "no-groq-report.md"
    exit_code = main(["--report", str(report_path)])
    captured = capsys.readouterr()

    assert exit_code == 2
    assert "GROQ_API_KEY is missing" in captured.err
    assert not report_path.exists()


def test_404_model_not_found_distinguished_from_endpoint_not_found_and_ambiguous_404() -> None:
    # Case 1: Both IDs explicitly return HTTP 404 + model_not_found -> MODEL_NOT_FOUND
    seen_models_case1: list[str] = []

    def both_models_missing(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url == GROQ_MODELS_ENDPOINT:
            return httpx.Response(200, json={"object": "list", "data": [{"id": "llama-3.3-70b-versatile"}]})
        body = json.loads(request.content.decode("utf-8"))
        seen_models_case1.append(body["model"])
        return httpx.Response(
            404,
            json={
                "error": {
                    "message": f"The model `{body['model']}` does not exist or you do not have access to it.",
                    "type": "invalid_request_error",
                    "code": "model_not_found",
                }
            },
        )

    res1 = run_groq_compatibility_spike(
        env={"GROQ_API_KEY": FAKE_GROQ_API_KEY},
        transport=httpx.MockTransport(both_models_missing),
    )
    assert seen_models_case1 == list(CANDIDATE_MODEL_IDS)
    assert res1.outcome == OUTCOME_MODEL_NOT_FOUND
    assert res1.availability_status == "CONCLUSIVE_NO_GO"

    # Case 2: HTTP 404 with endpoint_not_found -> stops immediately without probing second model
    seen_models_case2: list[str] = []

    def endpoint_missing(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GROQ_MODELS_ENDPOINT:
            return httpx.Response(200, json={"object": "list", "data": []})
        body = json.loads(request.content.decode("utf-8"))
        seen_models_case2.append(body["model"])
        return httpx.Response(
            404,
            json={
                "error": {
                    "message": "Invalid URL (POST /openai/v1/embeddings)",
                    "type": "invalid_request_error",
                    "code": "endpoint_not_found",
                }
            },
        )

    res2 = run_groq_compatibility_spike(
        env={"GROQ_API_KEY": FAKE_GROQ_API_KEY},
        transport=httpx.MockTransport(endpoint_missing),
    )
    assert seen_models_case2 == ["nomic-embed-text-v1_5"]
    assert res2.outcome == OUTCOME_ENDPOINT_NOT_FOUND
    assert res2.availability_status == "CONCLUSIVE_NO_GO"

    # Case 3: Generic HTTP 404 lacking conclusive evidence -> AMBIGUOUS_404 (UNVERIFIED, not ENDPOINT_NOT_FOUND)
    def generic_ambiguous_404(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GROQ_MODELS_ENDPOINT:
            return httpx.Response(200, json={"object": "list", "data": []})
        return httpx.Response(404, json={"error": {"message": "Not found"}})

    res3 = run_groq_compatibility_spike(
        env={"GROQ_API_KEY": FAKE_GROQ_API_KEY},
        transport=httpx.MockTransport(generic_ambiguous_404),
    )
    assert res3.outcome == OUTCOME_AMBIGUOUS_404
    assert res3.availability_status == "UNVERIFIED"


def test_catalog_missing_but_direct_post_succeeds_for_v1_dot_5() -> None:
    post_models_seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        assert request.headers.get("authorization") == f"Bearer {FAKE_GROQ_API_KEY}"
        if url == GROQ_MODELS_ENDPOINT:
            return httpx.Response(200, json={"object": "list", "data": [{"id": "llama-3.1-8b-instant"}]})

        assert url == GROQ_EMBEDDINGS_ENDPOINT
        body = json.loads(request.content.decode("utf-8"))
        post_models_seen.append(body["model"])
        if body["model"] == "nomic-embed-text-v1_5":
            return httpx.Response(
                404,
                json={"error": {"message": "Model not found", "code": "model_not_found"}},
            )
        return httpx.Response(
            200,
            headers={
                "x-ratelimit-limit-requests": "60",
                "x-ratelimit-remaining-requests": "59",
                "x-ratelimit-limit-tokens": "100000",
                "x-ratelimit-remaining-tokens": "99800",
            },
            json=_make_openai_embedding_response(body["model"], len(body["input"]), dim=768),
        )

    report = run_groq_compatibility_spike(
        env={"GROQ_API_KEY": FAKE_GROQ_API_KEY},
        transport=httpx.MockTransport(handler),
    )

    assert report.outcome == OUTCOME_CATALOG_ABSENT_BUT_ENDPOINT_WORKS
    assert report.availability_status == "VERIFIED"
    assert report.verified_model_id == "nomic-embed-text-v1.5"
    assert report.model_revision == "UNVERIFIED"
    assert post_models_seen[0] == "nomic-embed-text-v1_5"
    assert all(m == "nomic-embed-text-v1.5" for m in post_models_seen[1:])
    assert [s.stage_label for s in report.stages] == [
        "batch_1",
        "batch_1",
        "query_1",
        "diagnostic_negative_doc",
        "batch_8",
        "batch_16",
        "long_excerpt",
        "batch_32_conditional",
    ]


def test_valid_2d_nomic_staged_batches_and_prefix_contract() -> None:
    captured_requests: list[tuple[str, list[str]]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GROQ_MODELS_ENDPOINT:
            return httpx.Response(
                200,
                json={
                    "object": "list",
                    "data": [
                        {
                            "id": "nomic-embed-text-v1_5",
                            "owned_by": "Nomic",
                            "created": 1730000000,
                            "context_window": 8192,
                        }
                    ],
                },
            )

        body = json.loads(request.content.decode("utf-8"))
        inputs = body["input"]
        captured_requests.append((body["model"], inputs))

        # Return out-of-order indices cleanly to verify index alignment
        payload = _make_openai_embedding_response(
            body["model"],
            len(inputs),
            dim=768,
            reverse_order=True,
        )
        return httpx.Response(
            200,
            headers={"x-ratelimit-remaining-requests": "50"},
            json=payload,
        )

    report = run_groq_compatibility_spike(
        env={"GROQ_API_KEY": FAKE_GROQ_API_KEY},
        transport=httpx.MockTransport(handler),
    )

    assert report.outcome == OUTCOME_GROQ_EMBEDDINGS_VERIFIED
    assert report.availability_status == "VERIFIED"
    assert report.verified_model_id == "nomic-embed-text-v1_5"
    assert report.catalog_check.listed_candidate_ids == ["nomic-embed-text-v1_5"]
    assert report.model_revision == "UNVERIFIED"
    assert report.diagnostic_cosine_similarity is not None

    stage_by_name = {s.stage_label: s for s in report.stages}
    assert stage_by_name["query_1"].prefix_applied == SEARCH_QUERY_PREFIX
    assert stage_by_name["batch_1"].prefix_applied == SEARCH_DOCUMENT_PREFIX
    assert stage_by_name["batch_1"].prompt_tokens == 12
    assert stage_by_name["batch_16"].dimensions == 768
    assert stage_by_name["batch_16"].provider_normalized is True
    assert stage_by_name["batch_32_conditional"].requested_count == 32

    for idx, (model_id, items) in enumerate(captured_requests):
        assert model_id == "nomic-embed-text-v1_5"
        if idx == 1:
            assert all(x.startswith(SEARCH_QUERY_PREFIX) for x in items)
        else:
            assert all(x.startswith(SEARCH_DOCUMENT_PREFIX) for x in items)


def test_unnormalized_and_3d_or_ragged_rejection() -> None:
    unnorm_payload = _make_openai_embedding_response("nomic-embed-text-v1_5", 2, dim=768, scale=4.0)
    ok_unnorm = validate_openai_embeddings_payload(unnorm_payload, expected_batch_size=2)
    assert ok_unnorm.provider_normalized is False
    assert ok_unnorm.min_norm == pytest.approx(4.0, abs=1e-4)

    # 3D nested token tensor must fail without silent mean-pooling
    token_3d_payload = {
        "data": [{"index": 0, "embedding": [[0.1] * 768, [0.2] * 768]}],
    }
    with pytest.raises(SpikeProtocolError) as exc_3d:
        validate_openai_embeddings_payload(token_3d_payload, expected_batch_size=1)
    assert exc_3d.value.code == "UNSUPPORTED_TOKEN_EMBEDDING"

    # Ragged lengths must fail
    ragged_payload = {
        "data": [
            {"index": 0, "embedding": [0.1, 0.2]},
            {"index": 1, "embedding": [0.1, 0.2, 0.3]},
        ],
    }
    with pytest.raises(SpikeProtocolError) as exc_dim:
        validate_openai_embeddings_payload(ragged_payload, expected_batch_size=2)
    assert exc_dim.value.code == "EMBEDDING_DIMENSION_MISMATCH"

    # NaN / Inf and bad indices must fail
    nan_payload = {"data": [{"index": 0, "embedding": [float("nan"), 0.5]}]}
    with pytest.raises(SpikeProtocolError) as exc_nan:
        validate_openai_embeddings_payload(nan_payload, expected_batch_size=1)
    assert exc_nan.value.code == "INVALID_PROVIDER_RESPONSE"

    dup_idx_payload = {
        "data": [
            {"index": 0, "embedding": [0.1, 0.2]},
            {"index": 0, "embedding": [0.1, 0.2]},
        ],
    }
    with pytest.raises(SpikeProtocolError):
        validate_openai_embeddings_payload(dup_idx_payload, expected_batch_size=2)


@pytest.mark.parametrize(
    ("status_code", "error_body", "expected_outcome"),
    [
        (401, {"error": {"code": "invalid_api_key", "message": f"Invalid key {FAKE_GROQ_API_KEY}"}}, OUTCOME_AUTH_BLOCKED),
        (402, {"error": {"code": "insufficient_quota", "message": f"Quota exhausted for {FAKE_GROQ_API_KEY}"}}, OUTCOME_QUOTA_BLOCKED),
        (429, {"error": {"code": "rate_limit_exceeded", "message": f"Slow down Bearer {FAKE_GROQ_API_KEY}"}}, OUTCOME_RATE_LIMITED),
        (503, {"error": {"code": "service_unavailable", "message": "Temporary overload"}}, OUTCOME_PROVIDER_UNAVAILABLE),
    ],
)
def test_auth_quota_ratelimit_5xx_classification_and_secret_redaction(
    status_code: int,
    error_body: dict[str, object],
    expected_outcome: str,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GROQ_MODELS_ENDPOINT:
            return httpx.Response(200, json={"object": "list", "data": []})
        return httpx.Response(status_code, json=error_body)

    report = run_groq_compatibility_spike(
        env={"GROQ_API_KEY": FAKE_GROQ_API_KEY},
        transport=httpx.MockTransport(handler),
    )

    assert report.outcome == expected_outcome
    assert report.availability_status == "UNVERIFIED"
    assert report.verified_model_id is None

    markdown = render_groq_spike_markdown(report)
    serialized = json.dumps(report.to_dict())
    assert FAKE_GROQ_API_KEY not in markdown
    assert FAKE_GROQ_API_KEY not in serialized
