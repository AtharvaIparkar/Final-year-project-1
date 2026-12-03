from __future__ import annotations

import json
import math
from pathlib import Path

import httpx
import pytest

from scripts.hf_embedding_spike import (
    CandidateSpec,
    MissingCredentialError,
    SpikeProtocolError,
    main,
    render_spike_markdown,
    run_compatibility_spike,
    validate_embedding_payload,
)

FAKE_HF_TOKEN = "hf_test_secret_token_never_leak_987654"


def _unit_vector(dim: int, scale: float = 1.0) -> list[float]:
    val = scale / math.sqrt(dim)
    return [val for _ in range(dim)]


def test_missing_hf_token_fails_fast_with_zero_http_requests(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    calls = 0

    def fail_if_called(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json=[[0.1, 0.2]])

    transport = httpx.MockTransport(fail_if_called)

    with pytest.raises(MissingCredentialError):
        run_compatibility_spike(env={}, transport=transport)
    with pytest.raises(MissingCredentialError):
        run_compatibility_spike(env={"HF_API_TOKEN": "   "}, transport=transport)

    assert calls == 0

    monkeypatch.delenv("HF_API_TOKEN", raising=False)
    report_path = tmp_path / "should-not-exist.md"
    exit_code = main(["--report", str(report_path)])
    captured = capsys.readouterr()

    assert exit_code == 2
    assert "HF_API_TOKEN is missing" in captured.err
    assert not report_path.exists()


def test_validate_embedding_payload_guards_shapes_norms_and_limits() -> None:
    vecs = [_unit_vector(768), _unit_vector(768)]
    ok = validate_embedding_payload(vecs, expected_batch_size=2)
    assert ok.dimensions == 768
    assert ok.batch_size == 2
    assert ok.provider_normalized is True

    # Unnormalized 2D vector must be reported truthfully (no silent normalization)
    unnorm = validate_embedding_payload([_unit_vector(4, scale=5.0)], expected_batch_size=1)
    assert unnorm.provider_normalized is False
    assert unnorm.min_norm == pytest.approx(5.0, abs=1e-4)

    # 3D token-level tensor must be rejected — never mean-pooled
    with pytest.raises(SpikeProtocolError) as token_exc:
        validate_embedding_payload([[[0.1, 0.2], [0.3, 0.4]]], expected_batch_size=1)
    assert token_exc.value.code == "UNSUPPORTED_TOKEN_EMBEDDING"

    # Ragged vector dimension mismatch
    with pytest.raises(SpikeProtocolError) as dim_exc:
        validate_embedding_payload([[0.1, 0.2], [0.1, 0.2, 0.3]], expected_batch_size=2)
    assert dim_exc.value.code == "EMBEDDING_DIMENSION_MISMATCH"

    # Over pgvector 2000 limit
    with pytest.raises(SpikeProtocolError) as limit_exc:
        validate_embedding_payload([[0.01] * 2001], expected_batch_size=1)
    assert limit_exc.value.code == "EXCEEDS_PGVECTOR_HNSW_LIMIT"

    # Non-finite values rejected
    with pytest.raises(SpikeProtocolError) as nan_exc:
        validate_embedding_payload([[float("nan"), 0.5]], expected_batch_size=1)
    assert nan_exc.value.code == "INVALID_PROVIDER_RESPONSE"


def test_staged_batches_prefix_pooling_revision_and_3d_rejection() -> None:
    seen_payloads: list[tuple[str, int, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        assert request.headers.get("authorization") == f"Bearer {FAKE_HF_TOKEN}"

        if url == "https://huggingface.co/api/models/intfloat/e5-large-v2":
            return httpx.Response(
                200,
                json={"sha": "abc123456789deadbeef", "pipeline_tag": "feature-extraction"},
            )
        if url == "https://huggingface.co/intfloat/e5-large-v2/raw/main/1_Pooling/config.json":
            return httpx.Response(200, json={"pooling_mode_mean_tokens": True})
        if url.startswith("https://huggingface.co/"):
            return httpx.Response(404, json={"error": "not found"})

        body = json.loads(request.content.decode("utf-8"))
        inputs = body["inputs"]
        assert body["normalize"] is True
        assert body["truncate"] is True

        if "e5-large-v2" in url:
            assert all(item.startswith("passage: ") for item in inputs)
            seen_payloads.append(("e5", len(inputs), inputs[0]))
            return httpx.Response(200, json=[_unit_vector(1024) for _ in inputs])

        if "InLegalBERT" in url:
            seen_payloads.append(("inlegalbert", len(inputs), inputs[0]))
            # 3D unpooled [batch][seq_len][768] response
            return httpx.Response(200, json=[[[0.1] * 768, [0.2] * 768] for _ in inputs])

        return httpx.Response(404)

    candidates = (
        CandidateSpec(
            model_id="intfloat/e5-large-v2",
            legal_fit_notes="E5 candidate",
            passage_prefix="passage: ",
        ),
        CandidateSpec(
            model_id="law-ai/InLegalBERT",
            legal_fit_notes="Token output diagnostic",
            diagnostic_only=True,
        ),
    )

    report = run_compatibility_spike(
        env={"HF_API_TOKEN": FAKE_HF_TOKEN},
        candidates=candidates,
        transport=httpx.MockTransport(handler),
    )

    e5_res, bert_res = report.candidates
    assert e5_res.compatible is True
    assert e5_res.verdict == "COMPATIBLE_2D"
    assert e5_res.model_revision == "abc123456789deadbeef"
    assert e5_res.documented_pooling == "mean"
    assert [b.stage_label for b in e5_res.batch_results] == [
        "batch_1",
        "batch_8",
        "batch_16",
        "long_excerpt_truncation",
        "batch_32_conditional",
    ]
    assert all(b.dimensions == 1024 and b.provider_normalized is True for b in e5_res.batch_results)

    assert bert_res.compatible is False
    assert bert_res.verdict == "INCOMPATIBLE_3D_TOKEN_OUTPUT"
    assert bert_res.model_revision == "UNVERIFIED"
    assert bert_res.documented_pooling == "UNVERIFIED"
    assert len(bert_res.batch_results) == 1
    assert bert_res.batch_results[0].error_code == "UNSUPPORTED_TOKEN_EMBEDDING"
    assert bert_res.batch_results[0].output_rank == 3
    assert [item[1] for item in seen_payloads if item[0] == "e5"] == [1, 8, 16, 1, 32]


def test_quota_402_stops_immediately_and_redacts_token_everywhere() -> None:
    inference_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal inference_calls
        if str(request.url).startswith("https://huggingface.co/"):
            return httpx.Response(404)
        inference_calls += 1
        return httpx.Response(
            402,
            text=f"Payment required while using token {FAKE_HF_TOKEN}",
        )

    candidates = (
        CandidateSpec(model_id="BAAI/bge-base-en-v1.5", legal_fit_notes="first"),
        CandidateSpec(model_id="BAAI/bge-m3", legal_fit_notes="second"),
    )

    report = run_compatibility_spike(
        env={"HF_API_TOKEN": FAKE_HF_TOKEN},
        candidates=candidates,
        transport=httpx.MockTransport(handler),
    )

    assert inference_calls == 1
    assert report.aborted_reason == "HTTP 402 quota exhausted"
    assert report.candidates[0].verdict == "ABORTED_QUOTA_402"
    assert report.candidates[1].verdict == "SKIPPED (HTTP 402 quota exhausted)"

    markdown = render_spike_markdown(report)
    serialized = json.dumps(report.to_dict())
    assert FAKE_HF_TOKEN not in markdown
    assert FAKE_HF_TOKEN not in serialized


def test_repeated_429_aborts_before_exhausting_candidates() -> None:
    calls_by_model: dict[str, list[int]] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.startswith("https://huggingface.co/"):
            return httpx.Response(404)
        body = json.loads(request.content.decode("utf-8"))
        batch_len = len(body["inputs"])
        model = url.split("/models/")[1].split("/pipeline/")[0]
        calls_by_model.setdefault(model, []).append(batch_len)

        if model == "BAAI/bge-base-en-v1.5" and batch_len == 1:
            return httpx.Response(200, json=[_unit_vector(768)])
        return httpx.Response(429, text="Too many requests")

    candidates = (
        CandidateSpec(model_id="BAAI/bge-base-en-v1.5", legal_fit_notes="c1"),
        CandidateSpec(model_id="BAAI/bge-m3", legal_fit_notes="c2"),
        CandidateSpec(model_id="BAAI/bge-large-en-v1.5", legal_fit_notes="c3"),
    )

    report = run_compatibility_spike(
        env={"HF_API_TOKEN": FAKE_HF_TOKEN},
        candidates=candidates,
        transport=httpx.MockTransport(handler),
    )

    # First candidate hit 429 on batch_8 (never jumped to batch_16); second hit 429 -> global abort; third skipped.
    assert calls_by_model["BAAI/bge-base-en-v1.5"] == [1, 8]
    assert calls_by_model["BAAI/bge-m3"] == [1]
    assert "BAAI/bge-large-en-v1.5" not in calls_by_model
    assert report.candidates[0].verdict == "STOPPED_RATE_LIMITED_429"
    assert report.candidates[1].verdict == "ABORTED_RATE_LIMITED"
    assert report.candidates[2].verdict.startswith("SKIPPED")
