from __future__ import annotations

import argparse
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import sys
import time
from typing import Any

import httpx

HF_ROUTER_BASE_URL = "https://router.huggingface.co/hf-inference/models"
HF_HUB_API_BASE_URL = "https://huggingface.co/api/models"
HF_HUB_RAW_BASE_URL = "https://huggingface.co"
MAX_PGVECTOR_HNSW_DIM = 2000
NORMALIZATION_TOLERANCE = 1e-3
CORE_BATCH_STAGES: tuple[int, ...] = (1, 8, 16)
CONDITIONAL_MAX_BATCH = 32
MAX_TOTAL_429_BEFORE_GLOBAL_ABORT = 2


class MissingCredentialError(RuntimeError):
    """Raised when HF_API_TOKEN is missing or blank prior to any network call."""


class SpikeProtocolError(RuntimeError):
    """Raised when HF provider returns incompatible tensor rank, dim, or corrupt numbers."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class CandidateSpec:
    model_id: str
    legal_fit_notes: str
    passage_prefix: str = ""
    diagnostic_only: bool = False


CANDIDATE_SPECS: tuple[CandidateSpec, ...] = (
    CandidateSpec(
        model_id="BAAI/bge-base-en-v1.5",
        legal_fit_notes="Contrastive English retrieval baseline (expected 768-dim, 512 tokens)",
    ),
    CandidateSpec(
        model_id="BAAI/bge-m3",
        legal_fit_notes="Long-context (8192) multilingual dense retriever for English/Hindi excerpts",
    ),
    CandidateSpec(
        model_id="BAAI/bge-large-en-v1.5",
        legal_fit_notes="Higher-capacity English retrieval candidate (expected 1024-dim)",
    ),
    CandidateSpec(
        model_id="intfloat/e5-large-v2",
        legal_fit_notes="Instruction-prefixed retriever requiring documented 'passage: ' prefix",
        passage_prefix="passage: ",
    ),
    CandidateSpec(
        model_id="sentence-transformers/all-mpnet-base-v2",
        legal_fit_notes="Compact general English semantic similarity baseline",
    ),
    CandidateSpec(
        model_id="law-ai/InLegalBERT",
        legal_fit_notes="Diagnostic masked-LM legal encoder (check 2D pooled vs 3D token output)",
        diagnostic_only=True,
    ),
)

SAMPLE_LEGAL_PARAGRAPHS: tuple[str, ...] = (
    "IN THE SUPREME COURT OF INDIA. Criminal Appellate Jurisdiction. The appellant assails the conviction recorded under Section 302 read with Section 34 of the Indian Penal Code, 1860, contending that circumstantial links fail the five golden principles laid down in Sharad Birdhichand Sarda.",
    "Article 21 of the Constitution of India mandates that no person shall be deprived of life or personal liberty except according to procedure established by law that is fair, just, and reasonable.",
    "Where two views are reasonably possible on the appreciation of prosecution evidence, an appellate High Court shall not lightly overturn a well-reasoned judgment of acquittal unless findings are perverse.",
    "Under Section 482 of the Code of Criminal Procedure, 1973, inherent jurisdiction is exercised sparingly to prevent abuse of the process of any court or otherwise to secure the ends of justice.",
)

LONG_LEGAL_EXCERPT: str = " ".join(
    [
        f"Paragraph {idx}: The High Court examined documentary Exhibits P-{idx} along with statutory safeguards under Sections 161, 164, and 313 of the Code of Criminal Procedure, 1973, evaluating corroboration across contemporaneous seizure mahazars and forensic serology records."
        for idx in range(1, 35)
    ]
)


@dataclass(frozen=True)
class ValidatedVectors:
    batch_size: int
    dimensions: int
    min_norm: float
    max_norm: float
    provider_normalized: bool


@dataclass
class BatchProbeResult:
    stage_label: str
    requested_batch_size: int
    executed: bool
    http_status: int | None
    latency_ms: float | None
    status_label: str
    error_code: str | None = None
    output_rank: int | None = None
    dimensions: int | None = None
    min_norm: float | None = None
    max_norm: float | None = None
    provider_normalized: bool | None = None
    notes: str | None = None


@dataclass
class CandidateProbeResult:
    model_id: str
    diagnostic_only: bool
    passage_prefix: str
    model_revision: str = "UNVERIFIED"
    documented_pooling: str = "UNVERIFIED"
    pipeline_tag: str = "UNVERIFIED"
    compatible: bool = False
    verdict: str = "NOT_RUN"
    batch_results: list[BatchProbeResult] = field(default_factory=list)


@dataclass
class SpikeRunReport:
    executed_at_utc: str
    endpoint_template: str
    aborted_reason: str | None
    candidates: list[CandidateProbeResult]

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def redact_secret(text: str, token: str | None = None) -> str:
    """Remove any accidental secret token or Bearer header value from output text."""
    sanitized = text
    if token and token.strip():
        sanitized = sanitized.replace(token, "[REDACTED]")
    return sanitized


def require_hf_token(env: Mapping[str, str] | None = None) -> str:
    """Fail fast before any network call when HF_API_TOKEN is missing or blank."""
    source = os.environ if env is None else env
    raw = source.get("HF_API_TOKEN", "")
    token = raw.strip()
    if not token:
        raise MissingCredentialError(
            "HF_API_TOKEN is missing or blank. Zero Hugging Face HTTP requests were sent."
        )
    return token


def build_feature_extraction_url(model_id: str, base_url: str = HF_ROUTER_BASE_URL) -> str:
    return f"{base_url.rstrip('/')}/{model_id}/pipeline/feature-extraction"


def prepare_inputs(texts: Sequence[str], spec: CandidateSpec) -> list[str]:
    """Apply only explicitly documented candidate prefixes; reject blank input sets."""
    if not texts:
        raise ValueError("Input batch must not be empty")
    if spec.passage_prefix:
        return [f"{spec.passage_prefix}{item}" for item in texts]
    return list(texts)


def build_stage_inputs(count: int, spec: CandidateSpec) -> list[str]:
    raw = [
        f"{SAMPLE_LEGAL_PARAGRAPHS[idx % len(SAMPLE_LEGAL_PARAGRAPHS)]} [sample-{idx + 1}]"
        for idx in range(count)
    ]
    return prepare_inputs(raw, spec)


def validate_embedding_payload(payload: Any, expected_batch_size: int) -> ValidatedVectors:
    """Validate strictly 2D pooled float embeddings without silent mean-pooling or transforms."""
    if not isinstance(payload, list) or len(payload) == 0:
        raise SpikeProtocolError(
            "INVALID_PROVIDER_RESPONSE",
            "Expected non-empty top-level list of embedding vectors.",
        )

    first = payload[0]
    if not isinstance(first, list):
        raise SpikeProtocolError(
            "INVALID_PROVIDER_RESPONSE",
            "Expected 2D [batch][dim] array, got 1D scalar list.",
        )
    if len(first) == 0:
        raise SpikeProtocolError(
            "INVALID_PROVIDER_RESPONSE",
            "Expected non-empty embedding vectors, got empty inner list.",
        )
    if isinstance(first[0], list):
        raise SpikeProtocolError(
            "UNSUPPORTED_TOKEN_EMBEDDING",
            "Provider returned 3D token-level tensor [batch][seq_len][dim]; silent mean-pooling is forbidden.",
        )

    if len(payload) != expected_batch_size:
        raise SpikeProtocolError(
            "INVALID_PROVIDER_RESPONSE",
            f"Batch size mismatch: expected {expected_batch_size} vectors, got {len(payload)}.",
        )

    expected_dim = len(first)
    if expected_dim > MAX_PGVECTOR_HNSW_DIM:
        raise SpikeProtocolError(
            "EXCEEDS_PGVECTOR_HNSW_LIMIT",
            f"Vector dimension {expected_dim} exceeds pgvector HNSW limit of {MAX_PGVECTOR_HNSW_DIM}.",
        )

    norms: list[float] = []
    for row_index, vector in enumerate(payload):
        if not isinstance(vector, list):
            raise SpikeProtocolError(
                "INVALID_PROVIDER_RESPONSE",
                f"Row {row_index} is not a list.",
            )
        if vector and isinstance(vector[0], list):
            raise SpikeProtocolError(
                "UNSUPPORTED_TOKEN_EMBEDDING",
                f"Row {row_index} contains nested token vectors; silent mean-pooling is forbidden.",
            )
        if len(vector) != expected_dim:
            raise SpikeProtocolError(
                "EMBEDDING_DIMENSION_MISMATCH",
                f"Ragged vector length at row {row_index}: expected {expected_dim}, got {len(vector)}.",
            )
        squared_sum = 0.0
        for col_index, value in enumerate(vector):
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise SpikeProtocolError(
                    "INVALID_PROVIDER_RESPONSE",
                    f"Non-numeric value at [{row_index}][{col_index}].",
                )
            numeric = float(value)
            if not math.isfinite(numeric):
                raise SpikeProtocolError(
                    "INVALID_PROVIDER_RESPONSE",
                    f"Non-finite float at [{row_index}][{col_index}].",
                )
            squared_sum += numeric * numeric
        norms.append(math.sqrt(squared_sum))

    min_norm = min(norms)
    max_norm = max(norms)
    provider_normalized = all(abs(norm - 1.0) <= NORMALIZATION_TOLERANCE for norm in norms)
    return ValidatedVectors(
        batch_size=len(payload),
        dimensions=expected_dim,
        min_norm=min_norm,
        max_norm=max_norm,
        provider_normalized=provider_normalized,
    )


def classify_http_status(status_code: int) -> str:
    if status_code in (401, 403):
        return "PROVIDER_AUTH_ERROR"
    if status_code == 402:
        return "PROVIDER_QUOTA_EXCEEDED"
    if status_code == 429:
        return "PROVIDER_RATE_LIMITED"
    if status_code == 503:
        return "PROVIDER_UNAVAILABLE"
    if status_code == 504:
        return "PROVIDER_TIMEOUT"
    return f"HTTP_{status_code}"


def parse_pooling_config(config_json: Mapping[str, Any]) -> str:
    modes: list[str] = []
    for key, mode_name in (
        ("pooling_mode_cls_token", "cls"),
        ("pooling_mode_mean_tokens", "mean"),
        ("pooling_mode_max_tokens", "max"),
        ("pooling_mode_mean_sqrt_len_tokens", "mean_sqrt_len"),
    ):
        if bool(config_json.get(key)):
            modes.append(mode_name)
    return "+".join(modes) if modes else "UNVERIFIED"


def inspect_model_metadata(
    client: httpx.Client,
    model_id: str,
    headers: Mapping[str, str],
) -> tuple[str, str, str]:
    """Fetch Hub revision SHA, pipeline tag, and documented pooling config when available."""
    revision = "UNVERIFIED"
    pipeline_tag = "UNVERIFIED"
    pooling = "UNVERIFIED"

    try:
        meta_res = client.get(f"{HF_HUB_API_BASE_URL}/{model_id}", headers=headers)
        if meta_res.status_code == 200:
            meta = meta_res.json()
            if isinstance(meta, dict):
                sha = meta.get("sha")
                if isinstance(sha, str) and sha.strip():
                    revision = sha.strip()
                tag = meta.get("pipeline_tag")
                if isinstance(tag, str) and tag.strip():
                    pipeline_tag = tag.strip()
    except httpx.HTTPError:
        pass

    try:
        pool_res = client.get(
            f"{HF_HUB_RAW_BASE_URL}/{model_id}/raw/main/1_Pooling/config.json",
            headers=headers,
        )
        if pool_res.status_code == 200:
            pool_json = pool_res.json()
            if isinstance(pool_json, dict):
                pooling = parse_pooling_config(pool_json)
    except (httpx.HTTPError, ValueError):
        pass

    return revision, pipeline_tag, pooling


def probe_batch(
    client: httpx.Client,
    spec: CandidateSpec,
    headers: Mapping[str, str],
    stage_label: str,
    inputs: Sequence[str],
    token: str,
    base_url: str = HF_ROUTER_BASE_URL,
) -> tuple[BatchProbeResult, str | None]:
    """Execute one feature-extraction HTTP call and strictly validate returned vectors."""
    url = build_feature_extraction_url(spec.model_id, base_url=base_url)
    payload = {
        "inputs": list(inputs),
        "normalize": True,
        "truncate": True,
        "options": {"wait_for_model": True},
    }

    started = time.perf_counter()
    try:
        response = client.post(url, headers=headers, json=payload)
        elapsed_ms = (time.perf_counter() - started) * 1000.0
    except httpx.TimeoutException as exc:
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        return (
            BatchProbeResult(
                stage_label=stage_label,
                requested_batch_size=len(inputs),
                executed=True,
                http_status=None,
                latency_ms=round(elapsed_ms, 2),
                status_label="TIMEOUT",
                error_code="PROVIDER_TIMEOUT",
                notes=redact_secret(str(exc), token),
            ),
            None,
        )
    except httpx.HTTPError as exc:
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        return (
            BatchProbeResult(
                stage_label=stage_label,
                requested_batch_size=len(inputs),
                executed=True,
                http_status=None,
                latency_ms=round(elapsed_ms, 2),
                status_label="TRANSPORT_ERROR",
                error_code="PROVIDER_UNAVAILABLE",
                notes=redact_secret(str(exc), token),
            ),
            None,
        )

    header_commit = (
        response.headers.get("x-repo-commit")
        or response.headers.get("etag")
        or ""
    ).strip('" ')
    discovered_rev = header_commit if len(header_commit) >= 7 else None

    if response.status_code != 200:
        err_code = classify_http_status(response.status_code)
        return (
            BatchProbeResult(
                stage_label=stage_label,
                requested_batch_size=len(inputs),
                executed=True,
                http_status=response.status_code,
                latency_ms=round(elapsed_ms, 2),
                status_label="FAILED",
                error_code=err_code,
                notes=redact_secret(response.text[:160], token),
            ),
            discovered_rev,
        )

    try:
        parsed = response.json()
        validated = validate_embedding_payload(parsed, expected_batch_size=len(inputs))
    except ValueError as exc:
        return (
            BatchProbeResult(
                stage_label=stage_label,
                requested_batch_size=len(inputs),
                executed=True,
                http_status=response.status_code,
                latency_ms=round(elapsed_ms, 2),
                status_label="INCOMPATIBLE",
                error_code="INVALID_PROVIDER_RESPONSE",
                notes=redact_secret(f"Invalid JSON payload: {exc}", token),
            ),
            discovered_rev,
        )
    except SpikeProtocolError as exc:
        rank = 3 if exc.code == "UNSUPPORTED_TOKEN_EMBEDDING" else None
        return (
            BatchProbeResult(
                stage_label=stage_label,
                requested_batch_size=len(inputs),
                executed=True,
                http_status=response.status_code,
                latency_ms=round(elapsed_ms, 2),
                status_label="INCOMPATIBLE",
                error_code=exc.code,
                output_rank=rank,
                notes=redact_secret(str(exc), token),
            ),
            discovered_rev,
        )

    return (
        BatchProbeResult(
            stage_label=stage_label,
            requested_batch_size=validated.batch_size,
            executed=True,
            http_status=200,
            latency_ms=round(elapsed_ms, 2),
            status_label="OK",
            output_rank=2,
            dimensions=validated.dimensions,
            min_norm=round(validated.min_norm, 6),
            max_norm=round(validated.max_norm, 6),
            provider_normalized=validated.provider_normalized,
        ),
        discovered_rev,
    )


def run_compatibility_spike(
    *,
    env: Mapping[str, str] | None = None,
    candidates: Sequence[CandidateSpec] = CANDIDATE_SPECS,
    transport: httpx.BaseTransport | None = None,
    timeout_seconds: float = 45.0,
    allow_batch_32: bool = True,
) -> SpikeRunReport:
    """Run staged HF hosted embedding probes (1, 8, 16, conditional 32) stopping on 402/429."""
    token = require_hf_token(env)
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    }

    results: list[CandidateProbeResult] = []
    aborted_reason: str | None = None
    total_429_count = 0

    with httpx.Client(transport=transport, timeout=timeout_seconds) as client:
        for spec in candidates:
            if aborted_reason is not None:
                results.append(
                    CandidateProbeResult(
                        model_id=spec.model_id,
                        diagnostic_only=spec.diagnostic_only,
                        passage_prefix=spec.passage_prefix,
                        verdict=f"SKIPPED ({aborted_reason})",
                    )
                )
                continue

            revision, pipeline_tag, pooling = inspect_model_metadata(client, spec.model_id, headers)
            cand_result = CandidateProbeResult(
                model_id=spec.model_id,
                diagnostic_only=spec.diagnostic_only,
                passage_prefix=spec.passage_prefix,
                model_revision=revision,
                documented_pooling=pooling,
                pipeline_tag=pipeline_tag,
            )

            core_stages_ok = True

            for batch_size in CORE_BATCH_STAGES:
                inputs = build_stage_inputs(batch_size, spec)
                batch_res, header_rev = probe_batch(
                    client,
                    spec,
                    headers,
                    stage_label=f"batch_{batch_size}",
                    inputs=inputs,
                    token=token,
                )
                if cand_result.model_revision == "UNVERIFIED" and header_rev:
                    cand_result.model_revision = header_rev
                cand_result.batch_results.append(batch_res)

                if batch_res.status_label == "OK":
                    continue

                core_stages_ok = False
                if batch_res.error_code == "PROVIDER_QUOTA_EXCEEDED":
                    aborted_reason = "HTTP 402 quota exhausted"
                    cand_result.verdict = "ABORTED_QUOTA_402"
                    break
                if batch_res.error_code == "PROVIDER_AUTH_ERROR":
                    aborted_reason = "HTTP 401/403 authentication rejected"
                    cand_result.verdict = "ABORTED_AUTH_ERROR"
                    break
                if batch_res.error_code == "PROVIDER_RATE_LIMITED":
                    total_429_count += 1
                    if total_429_count >= MAX_TOTAL_429_BEFORE_GLOBAL_ABORT:
                        aborted_reason = "Repeated HTTP 429 rate limiting across requests"
                        cand_result.verdict = "ABORTED_RATE_LIMITED"
                    else:
                        cand_result.verdict = "STOPPED_RATE_LIMITED_429"
                    break

                if batch_res.error_code == "UNSUPPORTED_TOKEN_EMBEDDING":
                    cand_result.verdict = "INCOMPATIBLE_3D_TOKEN_OUTPUT"
                else:
                    cand_result.verdict = batch_res.error_code or batch_res.status_label
                break

            if aborted_reason is None and core_stages_ok:
                long_inputs = prepare_inputs([LONG_LEGAL_EXCERPT], spec)
                long_res, _ = probe_batch(
                    client,
                    spec,
                    headers,
                    stage_label="long_excerpt_truncation",
                    inputs=long_inputs,
                    token=token,
                )
                cand_result.batch_results.append(long_res)
                if long_res.error_code == "PROVIDER_QUOTA_EXCEEDED":
                    aborted_reason = "HTTP 402 quota exhausted"
                elif long_res.error_code == "PROVIDER_RATE_LIMITED":
                    total_429_count += 1
                    if total_429_count >= MAX_TOTAL_429_BEFORE_GLOBAL_ABORT:
                        aborted_reason = "Repeated HTTP 429 rate limiting across requests"

            if aborted_reason is None and core_stages_ok and allow_batch_32:
                inputs_32 = build_stage_inputs(CONDITIONAL_MAX_BATCH, spec)
                batch32_res, _ = probe_batch(
                    client,
                    spec,
                    headers,
                    stage_label="batch_32_conditional",
                    inputs=inputs_32,
                    token=token,
                )
                cand_result.batch_results.append(batch32_res)
                if batch32_res.error_code == "PROVIDER_QUOTA_EXCEEDED":
                    aborted_reason = "HTTP 402 quota exhausted"
                elif batch32_res.error_code == "PROVIDER_RATE_LIMITED":
                    total_429_count += 1
                    if total_429_count >= MAX_TOTAL_429_BEFORE_GLOBAL_ABORT:
                        aborted_reason = "Repeated HTTP 429 rate limiting across requests"

            if core_stages_ok:
                cand_result.compatible = True
                cand_result.verdict = (
                    "COMPATIBLE_2D"
                    if aborted_reason is None
                    else "COMPATIBLE_2D_UP_TO_16"
                )
            elif cand_result.verdict == "NOT_RUN":
                cand_result.verdict = "INCOMPLETE"

            results.append(cand_result)

    return SpikeRunReport(
        executed_at_utc=datetime.now(timezone.utc).isoformat(),
        endpoint_template=f"{HF_ROUTER_BASE_URL}/{{model_id}}/pipeline/feature-extraction",
        aborted_reason=aborted_reason,
        candidates=results,
    )


def render_spike_markdown(report: SpikeRunReport) -> str:
    """Format empirical benchmark output into Markdown with zero secret exposure."""
    lines = [
        "# Phase 2 Hosted Embedding Spike Report (Live Measurements)",
        "",
        f"- **Executed At (UTC):** `{report.executed_at_utc}`",
        f"- **Endpoint:** `{report.endpoint_template}`",
        f"- **Early Abort Reason:** `{report.aborted_reason or 'None'}`",
        "",
        "| Model | Revision | Documented Pooling | Verdict | Dim | Provider Normalized | Stage Latencies (ms) |",
        "|---|---|---|---|---|---|---|",
    ]
    for cand in report.candidates:
        dims = next((b.dimensions for b in cand.batch_results if b.dimensions is not None), None)
        norm_flags = [
            str(b.provider_normalized)
            for b in cand.batch_results
            if b.provider_normalized is not None
        ]
        norm_summary = norm_flags[0] if norm_flags else "UNVERIFIED"
        stage_summary = (
            ", ".join(
                f"{b.stage_label}: {b.latency_ms}ms ({b.error_code or b.status_label})"
                for b in cand.batch_results
            )
            or "NOT_RUN"
        )
        lines.append(
            f"| `{cand.model_id}` | `{cand.model_revision}` | `{cand.documented_pooling}` | `{cand.verdict}` | `{dims or 'UNVERIFIED'}` | `{norm_summary}` | {stage_summary} |"
        )
    return "\n".join(lines) + "\n"


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run live Hugging Face hosted feature-extraction compatibility probes."
    )
    parser.add_argument(
        "--report",
        type=Path,
        default=None,
        help="Optional Markdown output path for measured benchmark report.",
    )
    parser.add_argument(
        "--skip-batch-32",
        action="store_true",
        help="Cap compatibility stages at batch=16 without attempting conditional batch=32.",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        report = run_compatibility_spike(allow_batch_32=not args.skip_batch_32)
    except MissingCredentialError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    markdown = render_spike_markdown(report)
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(markdown, encoding="utf-8")

    print(json.dumps(report.to_dict(), indent=2))
    return 0 if any(c.compatible for c in report.candidates) else 1


if __name__ == "__main__":
    raise SystemExit(main())
