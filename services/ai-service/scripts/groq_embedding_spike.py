from __future__ import annotations

import argparse
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import sys
import time
from typing import Any

import httpx

GROQ_API_BASE_URL = "https://api.groq.com/openai/v1"
GROQ_MODELS_ENDPOINT = f"{GROQ_API_BASE_URL}/models"
GROQ_EMBEDDINGS_ENDPOINT = f"{GROQ_API_BASE_URL}/embeddings"

CANDIDATE_MODEL_IDS: tuple[str, ...] = (
    "nomic-embed-text-v1_5",  # groq-python src/groq/resources/embeddings.py type
    "nomic-embed-text-v1.5",  # groq-python examples/embedding.py reference
)

SEARCH_DOCUMENT_PREFIX = "search_document: "
SEARCH_QUERY_PREFIX = "search_query: "

MAX_PGVECTOR_HNSW_DIM = 2000
NORMALIZATION_TOLERANCE = 1e-3
SUBSEQUENT_BATCH_STAGES: tuple[int, ...] = (8, 16)
CONDITIONAL_MAX_BATCH = 32
MAX_TOTAL_429_BEFORE_ABORT = 2

_BEARER_RE = re.compile(r"(?i)(bearer\s+)([^\s,;\"']+)")
_KEY_PARAM_RE = re.compile(
    r"(?i)(groq_api_key|api[_-]?key|authorization)\s*[:=]\s*([^\s,;\"']+)"
)

SAMPLE_LEGAL_PARAGRAPHS: tuple[str, ...] = (
    "IN THE SUPREME COURT OF INDIA. Criminal Appellate Jurisdiction. The appellant assails conviction under Section 302 read with Section 34 of the Indian Penal Code, 1860, contending that circumstantial links fail the five golden principles laid down in Sharad Birdhichand Sarda.",
    "Article 21 of the Constitution of India mandates that no person shall be deprived of life or personal liberty except according to procedure established by law that is fair, just, and reasonable.",
    "Where two views are reasonably possible on the appreciation of prosecution evidence, an appellate High Court shall not lightly overturn a reasoned judgment of acquittal unless findings are perverse.",
    "Under Section 482 of the Code of Criminal Procedure, 1973, inherent jurisdiction is exercised sparingly to prevent abuse of the process of any court or otherwise to secure the ends of justice.",
)

SAMPLE_MATCHING_QUERY = "five golden principles circumstantial evidence Section 302 IPC"
SAMPLE_UNRELATED_PARAGRAPH = (
    "Customs tariff heading 8517 applies to apparatus for transmission or reception of voice, images, or other data in wired or wireless telecommunications networks."
)

LONG_LEGAL_EXCERPT: str = " ".join(
    [
        f"Paragraph {idx}: The High Court examined documentary Exhibits P-{idx} alongside statutory safeguards under Sections 161, 164, and 313 of the Code of Criminal Procedure, 1973, evaluating corroboration across contemporaneous seizure mahazars and forensic serology records."
        for idx in range(1, 35)
    ]
)

OUTCOME_GROQ_EMBEDDINGS_VERIFIED = "GROQ_EMBEDDINGS_VERIFIED"
OUTCOME_CATALOG_ABSENT_BUT_ENDPOINT_WORKS = "CATALOG_ABSENT_BUT_ENDPOINT_WORKS"
OUTCOME_MODEL_NOT_FOUND = "MODEL_NOT_FOUND"
OUTCOME_ENDPOINT_NOT_FOUND = "ENDPOINT_NOT_FOUND"
OUTCOME_QUOTA_BLOCKED = "QUOTA_BLOCKED"
OUTCOME_AUTH_BLOCKED = "AUTH_BLOCKED"
OUTCOME_RATE_LIMITED = "RATE_LIMITED"
OUTCOME_PROVIDER_UNAVAILABLE = "PROVIDER_UNAVAILABLE"
OUTCOME_AMBIGUOUS_404 = "AMBIGUOUS_404"


class MissingCredentialError(RuntimeError):
    """Raised when GROQ_API_KEY is missing or blank prior to any network request."""


class SpikeProtocolError(RuntimeError):
    """Raised when provider embedding response violates shape, ordering, dim, or finite constraints."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class ParsedErrorDetail:
    outcome: str
    error_code: str | None
    error_type: str | None
    summary: str


@dataclass(frozen=True)
class ValidatedOpenAIEmbeddings:
    batch_size: int
    dimensions: int
    min_norm: float
    max_norm: float
    provider_normalized: bool
    vectors: list[list[float]]


@dataclass(frozen=True)
class CatalogCheckResult:
    executed: bool
    http_status: int | None
    latency_ms: float | None
    listed_candidate_ids: list[str]
    other_embedding_like_ids: list[str]
    total_models_listed: int
    model_metadata: dict[str, dict[str, Any]]
    error_outcome: str | None = None
    error_summary: str | None = None


@dataclass
class EmbeddingStageResult:
    stage_label: str
    model_id: str
    prefix_applied: str
    requested_count: int
    http_status: int | None
    latency_ms: float | None
    status_label: str
    outcome_signal: str
    error_code: str | None = None
    error_type: str | None = None
    output_rank: int | None = None
    dimensions: int | None = None
    min_norm: float | None = None
    max_norm: float | None = None
    provider_normalized: bool | None = None
    prompt_tokens: int | None = None
    total_tokens: int | None = None
    rate_limit_headers: dict[str, str] = field(default_factory=dict)
    notes: str | None = None


@dataclass
class GroqSpikeReport:
    executed_at_utc: str
    models_endpoint: str
    embeddings_endpoint: str
    catalog_check: CatalogCheckResult
    tested_model_ids: list[str]
    verified_model_id: str | None
    model_revision: str
    outcome: str
    availability_status: str
    diagnostic_cosine_similarity: dict[str, float] | None
    stages: list[EmbeddingStageResult]
    aborted_reason: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def redact_secret(text: str, token: str | None = None) -> str:
    """Redact API token and Bearer/key patterns from logs, errors, and reports."""
    sanitized = text
    if token and token.strip():
        sanitized = sanitized.replace(token.strip(), "[REDACTED]")
    sanitized = _BEARER_RE.sub(r"\1[REDACTED]", sanitized)
    sanitized = _KEY_PARAM_RE.sub(r"\1=[REDACTED]", sanitized)
    return sanitized


def require_groq_api_key(env: Mapping[str, str] | None = None) -> str:
    """Fail fast before any network call when GROQ_API_KEY is missing or blank."""
    source = os.environ if env is None else env
    token = source.get("GROQ_API_KEY", "").strip()
    if not token:
        raise MissingCredentialError(
            "GROQ_API_KEY is missing or blank. Zero Groq HTTP requests were sent."
        )
    return token


def apply_nomic_prefix(texts: Sequence[str], input_type: str) -> tuple[list[str], str]:
    """Prepend mandatory Nomic Embed v1.5 asymmetric task prefix without altering text body."""
    if not texts:
        raise ValueError("Input text sequence must not be empty.")
    if input_type == "document":
        prefix = SEARCH_DOCUMENT_PREFIX
    elif input_type == "query":
        prefix = SEARCH_QUERY_PREFIX
    else:
        raise ValueError(f"Unsupported input_type '{input_type}'; expected 'document' or 'query'.")
    return [f"{prefix}{item}" for item in texts], prefix


def build_document_batch(count: int) -> list[str]:
    raw = [
        f"{SAMPLE_LEGAL_PARAGRAPHS[idx % len(SAMPLE_LEGAL_PARAGRAPHS)]} [sample-{idx + 1}]"
        for idx in range(count)
    ]
    prefixed, _ = apply_nomic_prefix(raw, "document")
    return prefixed


def extract_rate_limit_headers(headers: httpx.Headers) -> dict[str, str]:
    tracked = (
        "x-ratelimit-limit-requests",
        "x-ratelimit-remaining-requests",
        "x-ratelimit-reset-requests",
        "x-ratelimit-limit-tokens",
        "x-ratelimit-remaining-tokens",
        "x-ratelimit-reset-tokens",
        "retry-after",
    )
    captured: dict[str, str] = {}
    for name in tracked:
        val = headers.get(name)
        if val is not None and val.strip():
            captured[name] = val.strip()
    return captured


def parse_groq_error_response(response: httpx.Response, token: str) -> ParsedErrorDetail:
    """Inspect both HTTP status and JSON error fields to avoid misclassifying HTTP 404."""
    status = response.status_code
    err_code: str | None = None
    err_type: str | None = None
    err_msg = ""

    try:
        body = response.json()
    except ValueError:
        body = None

    if isinstance(body, dict):
        nested = body.get("error")
        source = nested if isinstance(nested, dict) else body
        raw_code = source.get("code")
        raw_type = source.get("type")
        raw_msg = source.get("message")
        err_code = str(raw_code).strip().lower() if raw_code is not None else None
        err_type = str(raw_type).strip().lower() if raw_type is not None else None
        err_msg = str(raw_msg).strip() if raw_msg is not None else ""

    raw_text = err_msg or response.text[:240]
    safe_summary = redact_secret(raw_text, token)
    combined_lower = f"{err_code or ''} {err_type or ''} {safe_summary}".lower()

    if (
        status in (401, 403)
        or err_code in ("invalid_api_key", "invalid_auth", "unauthorized", "permission_denied")
        or err_type == "authentication_error"
    ):
        return ParsedErrorDetail(
            outcome=OUTCOME_AUTH_BLOCKED,
            error_code=err_code or ("invalid_api_key" if status == 401 else f"http_{status}"),
            error_type=err_type,
            summary=safe_summary or f"HTTP {status} authentication/permission error",
        )

    if (
        status == 402
        or err_code in ("insufficient_quota", "quota_exceeded", "billing_hard_limit_reached")
        or "insufficient_quota" in combined_lower
        or "quota" in combined_lower
        and "rate" not in combined_lower
    ):
        return ParsedErrorDetail(
            outcome=OUTCOME_QUOTA_BLOCKED,
            error_code=err_code or "insufficient_quota",
            error_type=err_type,
            summary=safe_summary or f"HTTP {status} quota/billing block",
        )

    if (
        status == 429
        or err_code in ("rate_limit_exceeded", "too_many_requests")
        or err_type == "rate_limit_error"
    ):
        return ParsedErrorDetail(
            outcome=OUTCOME_RATE_LIMITED,
            error_code=err_code or "rate_limit_exceeded",
            error_type=err_type,
            summary=safe_summary or "HTTP 429 rate limit exceeded",
        )

    if status >= 500:
        return ParsedErrorDetail(
            outcome=OUTCOME_PROVIDER_UNAVAILABLE,
            error_code=err_code or f"http_{status}",
            error_type=err_type,
            summary=safe_summary or f"HTTP {status} upstream server error",
        )

    if err_code == "model_not_found" or (
        status in (400, 404)
        and "model" in combined_lower
        and any(phrase in combined_lower for phrase in ("not found", "does not exist", "unknown model", "not available"))
    ):
        return ParsedErrorDetail(
            outcome=OUTCOME_MODEL_NOT_FOUND,
            error_code=err_code or "model_not_found",
            error_type=err_type,
            summary=safe_summary or f"HTTP {status} model not found",
        )

    if err_code in ("endpoint_not_found", "unknown_url", "route_not_found", "not_found_error") or (
        status == 404
        and any(
            phrase in combined_lower
            for phrase in ("invalid url", "unknown request url", "endpoint", "route", "/openai/v1/embeddings", "no route matched")
        )
    ):
        return ParsedErrorDetail(
            outcome=OUTCOME_ENDPOINT_NOT_FOUND,
            error_code=err_code or "endpoint_not_found",
            error_type=err_type,
            summary=safe_summary or "HTTP 404 endpoint not found",
        )

    if status == 404:
        return ParsedErrorDetail(
            outcome=OUTCOME_AMBIGUOUS_404,
            error_code=err_code or "ambiguous_404",
            error_type=err_type,
            summary=safe_summary or "HTTP 404 without conclusive model or endpoint signal",
        )

    return ParsedErrorDetail(
        outcome=f"HTTP_{status}_ERROR",
        error_code=err_code or f"http_{status}",
        error_type=err_type,
        summary=safe_summary or f"Unexpected HTTP {status} response",
    )


def validate_openai_embeddings_payload(
    payload: Any,
    expected_batch_size: int,
) -> ValidatedOpenAIEmbeddings:
    """Validate OpenAI-compatible 2D embedding payload with zero silent pooling or transforms."""
    if not isinstance(payload, dict):
        raise SpikeProtocolError(
            "INVALID_PROVIDER_RESPONSE",
            "Expected JSON object with 'data' array.",
        )

    data = payload.get("data")
    if not isinstance(data, list) or len(data) == 0:
        raise SpikeProtocolError(
            "INVALID_PROVIDER_RESPONSE",
            "Expected non-empty 'data' list in embeddings response.",
        )

    if len(data) != expected_batch_size:
        raise SpikeProtocolError(
            "INVALID_PROVIDER_RESPONSE",
            f"Batch count mismatch: expected {expected_batch_size} items, got {len(data)}.",
        )

    ordered_vectors: dict[int, list[Any]] = {}
    for pos, item in enumerate(data):
        if not isinstance(item, dict):
            raise SpikeProtocolError(
                "INVALID_PROVIDER_RESPONSE",
                f"data[{pos}] is not an object.",
            )
        idx = item.get("index")
        if isinstance(idx, bool) or not isinstance(idx, int):
            raise SpikeProtocolError(
                "INVALID_PROVIDER_RESPONSE",
                f"data[{pos}] missing integer 'index'.",
            )
        if idx < 0 or idx >= expected_batch_size:
            raise SpikeProtocolError(
                "INVALID_PROVIDER_RESPONSE",
                f"data[{pos}].index={idx} out of range 0..{expected_batch_size - 1}.",
            )
        if idx in ordered_vectors:
            raise SpikeProtocolError(
                "INVALID_PROVIDER_RESPONSE",
                f"Duplicate embedding index={idx}.",
            )
        vec = item.get("embedding")
        if not isinstance(vec, list) or len(vec) == 0:
            raise SpikeProtocolError(
                "INVALID_PROVIDER_RESPONSE",
                f"data[{pos}].embedding must be a non-empty list of floats.",
            )
        if isinstance(vec[0], list):
            raise SpikeProtocolError(
                "UNSUPPORTED_TOKEN_EMBEDDING",
                "Provider returned nested 3D token-level embedding matrix; silent mean-pooling is forbidden.",
            )
        ordered_vectors[idx] = vec

    if set(ordered_vectors.keys()) != set(range(expected_batch_size)):
        raise SpikeProtocolError(
            "INVALID_PROVIDER_RESPONSE",
            "Missing contiguous 0..N-1 embedding indices in response data.",
        )

    aligned_raw = [ordered_vectors[idx] for idx in range(expected_batch_size)]
    expected_dim = len(aligned_raw[0])
    if expected_dim > MAX_PGVECTOR_HNSW_DIM:
        raise SpikeProtocolError(
            "EXCEEDS_PGVECTOR_HNSW_LIMIT",
            f"Embedding dimension {expected_dim} exceeds pgvector HNSW cap ({MAX_PGVECTOR_HNSW_DIM}).",
        )

    norms: list[float] = []
    clean_vectors: list[list[float]] = []
    for row_idx, raw_vec in enumerate(aligned_raw):
        if raw_vec and isinstance(raw_vec[0], list):
            raise SpikeProtocolError(
                "UNSUPPORTED_TOKEN_EMBEDDING",
                f"Row {row_idx} returned nested token vectors; silent mean-pooling is forbidden.",
            )
        if len(raw_vec) != expected_dim:
            raise SpikeProtocolError(
                "EMBEDDING_DIMENSION_MISMATCH",
                f"Ragged vector dimension at index {row_idx}: expected {expected_dim}, got {len(raw_vec)}.",
            )
        row_floats: list[float] = []
        sq_sum = 0.0
        for col_idx, val in enumerate(raw_vec):
            if isinstance(val, bool) or not isinstance(val, (int, float)):
                raise SpikeProtocolError(
                    "INVALID_PROVIDER_RESPONSE",
                    f"Non-numeric value at vector[{row_idx}][{col_idx}].",
                )
            num = float(val)
            if not math.isfinite(num):
                raise SpikeProtocolError(
                    "INVALID_PROVIDER_RESPONSE",
                    f"Non-finite float at vector[{row_idx}][{col_idx}].",
                )
            row_floats.append(num)
            sq_sum += num * num
        clean_vectors.append(row_floats)
        norms.append(math.sqrt(sq_sum))

    min_norm = min(norms)
    max_norm = max(norms)
    provider_normalized = all(abs(norm - 1.0) <= NORMALIZATION_TOLERANCE for norm in norms)
    return ValidatedOpenAIEmbeddings(
        batch_size=expected_batch_size,
        dimensions=expected_dim,
        min_norm=min_norm,
        max_norm=max_norm,
        provider_normalized=provider_normalized,
        vectors=clean_vectors,
    )


def cosine_similarity(vec_a: Sequence[float], vec_b: Sequence[float]) -> float:
    dot = sum(a * b for a, b in zip(vec_a, vec_b))
    norm_a = math.sqrt(sum(a * a for a in vec_a))
    norm_b = math.sqrt(sum(b * b for b in vec_b))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (norm_a * norm_b)


def inspect_groq_models_catalog(
    client: httpx.Client,
    headers: Mapping[str, str],
    token: str,
    models_url: str = GROQ_MODELS_ENDPOINT,
) -> CatalogCheckResult:
    """Query GET /openai/v1/models as catalog evidence without treating absence as final."""
    started = time.perf_counter()
    try:
        res = client.get(models_url, headers=headers)
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    except httpx.HTTPError as exc:
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return CatalogCheckResult(
            executed=True,
            http_status=None,
            latency_ms=elapsed_ms,
            listed_candidate_ids=[],
            other_embedding_like_ids=[],
            total_models_listed=0,
            model_metadata={},
            error_outcome=OUTCOME_PROVIDER_UNAVAILABLE,
            error_summary=redact_secret(str(exc), token),
        )

    if res.status_code != 200:
        parsed_err = parse_groq_error_response(res, token)
        return CatalogCheckResult(
            executed=True,
            http_status=res.status_code,
            latency_ms=elapsed_ms,
            listed_candidate_ids=[],
            other_embedding_like_ids=[],
            total_models_listed=0,
            model_metadata={},
            error_outcome=parsed_err.outcome,
            error_summary=parsed_err.summary,
        )

    try:
        payload = res.json()
    except ValueError as exc:
        return CatalogCheckResult(
            executed=True,
            http_status=200,
            latency_ms=elapsed_ms,
            listed_candidate_ids=[],
            other_embedding_like_ids=[],
            total_models_listed=0,
            model_metadata={},
            error_outcome="INVALID_CATALOG_JSON",
            error_summary=redact_secret(str(exc), token),
        )

    rows = payload.get("data", []) if isinstance(payload, dict) else []
    listed_candidates: list[str] = []
    other_embeds: list[str] = []
    metadata_map: dict[str, dict[str, Any]] = {}

    if isinstance(rows, list):
        for entry in rows:
            if not isinstance(entry, dict):
                continue
            mid = str(entry.get("id", "")).strip()
            if not mid:
                continue
            if mid in CANDIDATE_MODEL_IDS:
                listed_candidates.append(mid)
                metadata_map[mid] = {
                    k: entry[k]
                    for k in ("owned_by", "created", "context_window", "active")
                    if k in entry
                }
            elif "embed" in mid.lower() or "nomic" in mid.lower():
                other_embeds.append(mid)

    return CatalogCheckResult(
        executed=True,
        http_status=200,
        latency_ms=elapsed_ms,
        listed_candidate_ids=listed_candidates,
        other_embedding_like_ids=other_embeds,
        total_models_listed=len(rows) if isinstance(rows, list) else 0,
        model_metadata=metadata_map,
    )


def execute_embedding_stage(
    client: httpx.Client,
    headers: Mapping[str, str],
    token: str,
    model_id: str,
    stage_label: str,
    inputs: Sequence[str],
    prefix_applied: str,
    embeddings_url: str = GROQ_EMBEDDINGS_ENDPOINT,
) -> tuple[EmbeddingStageResult, list[list[float]] | None, str]:
    """Send one embedding request, inspect HTTP/error taxonomy, and validate vectors."""
    body = {
        "model": model_id,
        "input": list(inputs),
        "encoding_format": "float",
    }

    started = time.perf_counter()
    try:
        response = client.post(embeddings_url, headers=headers, json=body)
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    except httpx.TimeoutException as exc:
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return (
            EmbeddingStageResult(
                stage_label=stage_label,
                model_id=model_id,
                prefix_applied=prefix_applied,
                requested_count=len(inputs),
                http_status=None,
                latency_ms=elapsed_ms,
                status_label="TIMEOUT",
                outcome_signal=OUTCOME_PROVIDER_UNAVAILABLE,
                error_code="timeout",
                notes=redact_secret(str(exc), token),
            ),
            None,
            "UNVERIFIED",
        )
    except httpx.HTTPError as exc:
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return (
            EmbeddingStageResult(
                stage_label=stage_label,
                model_id=model_id,
                prefix_applied=prefix_applied,
                requested_count=len(inputs),
                http_status=None,
                latency_ms=elapsed_ms,
                status_label="TRANSPORT_ERROR",
                outcome_signal=OUTCOME_PROVIDER_UNAVAILABLE,
                error_code="transport_error",
                notes=redact_secret(str(exc), token),
            ),
            None,
            "UNVERIFIED",
        )

    rl_headers = extract_rate_limit_headers(response.headers)
    revision_header = (
        response.headers.get("x-model-revision")
        or response.headers.get("x-groq-model-version")
        or ""
    ).strip()
    discovered_revision = revision_header if revision_header else "UNVERIFIED"

    if response.status_code != 200:
        err = parse_groq_error_response(response, token)
        return (
            EmbeddingStageResult(
                stage_label=stage_label,
                model_id=model_id,
                prefix_applied=prefix_applied,
                requested_count=len(inputs),
                http_status=response.status_code,
                latency_ms=elapsed_ms,
                status_label="FAILED",
                outcome_signal=err.outcome,
                error_code=err.error_code,
                error_type=err.error_type,
                rate_limit_headers=rl_headers,
                notes=err.summary,
            ),
            None,
            discovered_revision,
        )

    try:
        parsed_json = response.json()
        validated = validate_openai_embeddings_payload(parsed_json, expected_batch_size=len(inputs))
    except ValueError as exc:
        return (
            EmbeddingStageResult(
                stage_label=stage_label,
                model_id=model_id,
                prefix_applied=prefix_applied,
                requested_count=len(inputs),
                http_status=200,
                latency_ms=elapsed_ms,
                status_label="INVALID_JSON",
                outcome_signal="INVALID_PROVIDER_RESPONSE",
                error_code="invalid_json",
                rate_limit_headers=rl_headers,
                notes=redact_secret(str(exc), token),
            ),
            None,
            discovered_revision,
        )
    except SpikeProtocolError as exc:
        rank = 3 if exc.code == "UNSUPPORTED_TOKEN_EMBEDDING" else None
        return (
            EmbeddingStageResult(
                stage_label=stage_label,
                model_id=model_id,
                prefix_applied=prefix_applied,
                requested_count=len(inputs),
                http_status=200,
                latency_ms=elapsed_ms,
                status_label="INCOMPATIBLE",
                outcome_signal=exc.code,
                error_code=exc.code,
                output_rank=rank,
                rate_limit_headers=rl_headers,
                notes=redact_secret(str(exc), token),
            ),
            None,
            discovered_revision,
        )

    usage = parsed_json.get("usage", {}) if isinstance(parsed_json, dict) else {}
    prompt_tokens = usage.get("prompt_tokens") if isinstance(usage, dict) else None
    total_tokens = usage.get("total_tokens") if isinstance(usage, dict) else None

    return (
        EmbeddingStageResult(
            stage_label=stage_label,
            model_id=model_id,
            prefix_applied=prefix_applied,
            requested_count=validated.batch_size,
            http_status=200,
            latency_ms=elapsed_ms,
            status_label="OK",
            outcome_signal="OK",
            output_rank=2,
            dimensions=validated.dimensions,
            min_norm=round(validated.min_norm, 6),
            max_norm=round(validated.max_norm, 6),
            provider_normalized=validated.provider_normalized,
            prompt_tokens=prompt_tokens if isinstance(prompt_tokens, int) else None,
            total_tokens=total_tokens if isinstance(total_tokens, int) else None,
            rate_limit_headers=rl_headers,
        ),
        validated.vectors,
        discovered_revision,
    )


def run_groq_compatibility_spike(
    *,
    env: Mapping[str, str] | None = None,
    transport: httpx.BaseTransport | None = None,
    timeout_seconds: float = 45.0,
    allow_batch_32: bool = True,
) -> GroqSpikeReport:
    """Execute Groq /models check + direct POST /embeddings probe + staged verification."""
    token = require_groq_api_key(env)
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    }

    stages: list[EmbeddingStageResult] = []
    tested_models: list[str] = []
    verified_model_id: str | None = None
    model_revision = "UNVERIFIED"
    final_outcome = OUTCOME_PROVIDER_UNAVAILABLE
    availability_status = "UNVERIFIED"
    aborted_reason: str | None = None
    diagnostic_cosines: dict[str, float] | None = None
    batch_1_doc_vector: list[float] | None = None
    rate_limit_hits = 0

    with httpx.Client(transport=transport, timeout=timeout_seconds) as client:
        catalog = inspect_groq_models_catalog(client, headers, token)

        if catalog.error_outcome == OUTCOME_AUTH_BLOCKED:
            return GroqSpikeReport(
                executed_at_utc=datetime.now(timezone.utc).isoformat(),
                models_endpoint=GROQ_MODELS_ENDPOINT,
                embeddings_endpoint=GROQ_EMBEDDINGS_ENDPOINT,
                catalog_check=catalog,
                tested_model_ids=[],
                verified_model_id=None,
                model_revision="UNVERIFIED",
                outcome=OUTCOME_AUTH_BLOCKED,
                availability_status="UNVERIFIED",
                diagnostic_cosine_similarity=None,
                stages=[],
                aborted_reason=catalog.error_summary,
            )

        if catalog.error_outcome == OUTCOME_QUOTA_BLOCKED:
            return GroqSpikeReport(
                executed_at_utc=datetime.now(timezone.utc).isoformat(),
                models_endpoint=GROQ_MODELS_ENDPOINT,
                embeddings_endpoint=GROQ_EMBEDDINGS_ENDPOINT,
                catalog_check=catalog,
                tested_model_ids=[],
                verified_model_id=None,
                model_revision="UNVERIFIED",
                outcome=OUTCOME_QUOTA_BLOCKED,
                availability_status="UNVERIFIED",
                diagnostic_cosine_similarity=None,
                stages=[],
                aborted_reason=catalog.error_summary,
            )

        # Direct minimal embedding request regardless of catalog presence
        candidate_signals: list[str] = []
        single_doc_inputs = build_document_batch(1)

        for candidate_id in CANDIDATE_MODEL_IDS:
            tested_models.append(candidate_id)
            stage1_res, vecs, rev = execute_embedding_stage(
                client=client,
                headers=headers,
                token=token,
                model_id=candidate_id,
                stage_label="batch_1",
                inputs=single_doc_inputs,
                prefix_applied=SEARCH_DOCUMENT_PREFIX,
            )
            stages.append(stage1_res)
            if rev != "UNVERIFIED":
                model_revision = rev

            if stage1_res.status_label == "OK" and vecs is not None:
                verified_model_id = candidate_id
                batch_1_doc_vector = vecs[0]
                break

            candidate_signals.append(stage1_res.outcome_signal)
            if stage1_res.outcome_signal in (
                OUTCOME_AUTH_BLOCKED,
                OUTCOME_QUOTA_BLOCKED,
                OUTCOME_ENDPOINT_NOT_FOUND,
            ):
                final_outcome = stage1_res.outcome_signal
                aborted_reason = stage1_res.notes
                break

            if stage1_res.outcome_signal == OUTCOME_RATE_LIMITED:
                rate_limit_hits += 1
                final_outcome = OUTCOME_RATE_LIMITED
                aborted_reason = stage1_res.notes
                if rate_limit_hits >= MAX_TOTAL_429_BEFORE_ABORT:
                    break
                continue

            if stage1_res.outcome_signal == OUTCOME_PROVIDER_UNAVAILABLE:
                final_outcome = OUTCOME_PROVIDER_UNAVAILABLE
                aborted_reason = stage1_res.notes
                break

            # On MODEL_NOT_FOUND or AMBIGUOUS_404, allow probing second ID
            if stage1_res.outcome_signal not in (OUTCOME_MODEL_NOT_FOUND, OUTCOME_AMBIGUOUS_404):
                final_outcome = stage1_res.outcome_signal
                aborted_reason = stage1_res.notes
                break

        if verified_model_id is None:
            if aborted_reason is None and candidate_signals:
                if all(sig == OUTCOME_MODEL_NOT_FOUND for sig in candidate_signals):
                    final_outcome = OUTCOME_MODEL_NOT_FOUND
                    availability_status = "CONCLUSIVE_NO_GO"
                elif OUTCOME_AMBIGUOUS_404 in candidate_signals:
                    final_outcome = OUTCOME_AMBIGUOUS_404
                    availability_status = "UNVERIFIED"
                else:
                    final_outcome = candidate_signals[-1]
                    availability_status = (
                        "CONCLUSIVE_NO_GO"
                        if final_outcome in (OUTCOME_MODEL_NOT_FOUND, OUTCOME_ENDPOINT_NOT_FOUND)
                        else "UNVERIFIED"
                    )
            elif final_outcome in (OUTCOME_MODEL_NOT_FOUND, OUTCOME_ENDPOINT_NOT_FOUND):
                availability_status = "CONCLUSIVE_NO_GO"
            else:
                availability_status = "UNVERIFIED"

            return GroqSpikeReport(
                executed_at_utc=datetime.now(timezone.utc).isoformat(),
                models_endpoint=GROQ_MODELS_ENDPOINT,
                embeddings_endpoint=GROQ_EMBEDDINGS_ENDPOINT,
                catalog_check=catalog,
                tested_model_ids=tested_models,
                verified_model_id=None,
                model_revision="UNVERIFIED",
                outcome=final_outcome,
                availability_status=availability_status,
                diagnostic_cosine_similarity=None,
                stages=stages,
                aborted_reason=aborted_reason,
            )

        # Model responded 200 OK on batch_1: proceed through query_1, batch_8, batch_16, long_excerpt, conditional batch_32
        listed_in_catalog = verified_model_id in catalog.listed_candidate_ids
        staged_all_ok = True

        query_inputs, query_prefix = apply_nomic_prefix([SAMPLE_MATCHING_QUERY], "query")
        query_res, query_vecs, _ = execute_embedding_stage(
            client=client,
            headers=headers,
            token=token,
            model_id=verified_model_id,
            stage_label="query_1",
            inputs=query_inputs,
            prefix_applied=query_prefix,
        )
        stages.append(query_res)

        if query_res.status_label != "OK":
            staged_all_ok = False
            final_outcome = query_res.outcome_signal
            aborted_reason = query_res.notes
        else:
            unrelated_inputs, unrelated_prefix = apply_nomic_prefix([SAMPLE_UNRELATED_PARAGRAPH], "document")
            unrelated_res, unrelated_vecs, _ = execute_embedding_stage(
                client=client,
                headers=headers,
                token=token,
                model_id=verified_model_id,
                stage_label="diagnostic_negative_doc",
                inputs=unrelated_inputs,
                prefix_applied=unrelated_prefix,
            )
            stages.append(unrelated_res)
            if (
                unrelated_res.status_label == "OK"
                and query_vecs is not None
                and batch_1_doc_vector is not None
                and unrelated_vecs is not None
            ):
                diagnostic_cosines = {
                    "matching_legal_pair": round(cosine_similarity(query_vecs[0], batch_1_doc_vector), 6),
                    "unrelated_pair": round(cosine_similarity(query_vecs[0], unrelated_vecs[0]), 6),
                }
            elif unrelated_res.status_label != "OK":
                staged_all_ok = False
                final_outcome = unrelated_res.outcome_signal
                aborted_reason = unrelated_res.notes

        if staged_all_ok:
            for batch_size in SUBSEQUENT_BATCH_STAGES:
                batch_inputs = build_document_batch(batch_size)
                batch_res, _, _ = execute_embedding_stage(
                    client=client,
                    headers=headers,
                    token=token,
                    model_id=verified_model_id,
                    stage_label=f"batch_{batch_size}",
                    inputs=batch_inputs,
                    prefix_applied=SEARCH_DOCUMENT_PREFIX,
                )
                stages.append(batch_res)
                if batch_res.status_label != "OK":
                    staged_all_ok = False
                    final_outcome = batch_res.outcome_signal
                    aborted_reason = batch_res.notes
                    break

        if staged_all_ok:
            long_inputs, long_prefix = apply_nomic_prefix([LONG_LEGAL_EXCERPT], "document")
            long_res, _, _ = execute_embedding_stage(
                client=client,
                headers=headers,
                token=token,
                model_id=verified_model_id,
                stage_label="long_excerpt",
                inputs=long_inputs,
                prefix_applied=long_prefix,
            )
            stages.append(long_res)
            if long_res.status_label != "OK":
                staged_all_ok = False
                final_outcome = long_res.outcome_signal
                aborted_reason = long_res.notes

        if staged_all_ok and allow_batch_32:
            batch32_inputs = build_document_batch(CONDITIONAL_MAX_BATCH)
            batch32_res, _, _ = execute_embedding_stage(
                client=client,
                headers=headers,
                token=token,
                model_id=verified_model_id,
                stage_label="batch_32_conditional",
                inputs=batch32_inputs,
                prefix_applied=SEARCH_DOCUMENT_PREFIX,
            )
            stages.append(batch32_res)
            if batch32_res.status_label != "OK" and batch32_res.outcome_signal in (
                OUTCOME_AUTH_BLOCKED,
                OUTCOME_QUOTA_BLOCKED,
            ):
                staged_all_ok = False
                final_outcome = batch32_res.outcome_signal
                aborted_reason = batch32_res.notes

        if staged_all_ok:
            final_outcome = (
                OUTCOME_GROQ_EMBEDDINGS_VERIFIED
                if listed_in_catalog
                else OUTCOME_CATALOG_ABSENT_BUT_ENDPOINT_WORKS
            )
            availability_status = "VERIFIED"
        else:
            availability_status = "UNVERIFIED"

    return GroqSpikeReport(
        executed_at_utc=datetime.now(timezone.utc).isoformat(),
        models_endpoint=GROQ_MODELS_ENDPOINT,
        embeddings_endpoint=GROQ_EMBEDDINGS_ENDPOINT,
        catalog_check=catalog,
        tested_model_ids=tested_models,
        verified_model_id=verified_model_id,
        model_revision=model_revision,
        outcome=final_outcome,
        availability_status=availability_status,
        diagnostic_cosine_similarity=diagnostic_cosines,
        stages=stages,
        aborted_reason=aborted_reason,
    )


def render_groq_spike_markdown(report: GroqSpikeReport) -> str:
    """Render measured Groq spike report with zero secret leakage."""
    if report.availability_status == "VERIFIED":
        recommendation = f"GO (Pending explicit user approval for DECISION-015 — verified model `{report.verified_model_id}`)"
    elif report.availability_status == "CONCLUSIVE_NO_GO":
        recommendation = f"NO-GO for tested account (`{report.outcome}`)"
    else:
        recommendation = f"UNVERIFIED (`{report.outcome}` — keep DECISION-015 unlocked)"

    lines = [
        "# Groq Hosted Embedding Compatibility Spike Report",
        "",
        f"- **Executed At (UTC):** `{report.executed_at_utc}`",
        f"- **Outcome:** `{report.outcome}`",
        f"- **Availability Status:** `{report.availability_status}`",
        f"- **Recommendation:** {recommendation}",
        f"- **Verified Model ID:** `{report.verified_model_id or 'NONE'}`",
        f"- **Model Revision:** `{report.model_revision}`",
        f"- **Tested Candidate Model IDs:** `{report.tested_model_ids or 'None'}`",
        f"- **Aborted / Stop Reason:** `{report.aborted_reason or 'None'}`",
        "",
        "## Model Catalogue Inspection",
        "",
        f"- **Endpoint:** `{report.models_endpoint}` (HTTP `{report.catalog_check.http_status}`, latency `{report.catalog_check.latency_ms} ms`)",
        f"- **Total Models Listed:** `{report.catalog_check.total_models_listed}`",
        f"- **Listed Target IDs:** `{report.catalog_check.listed_candidate_ids or 'None'}`",
        f"- **Other Embedding/Nomic-Like IDs:** `{report.catalog_check.other_embedding_like_ids or 'None'}`",
        f"- **Catalogue Error (if any):** `{report.catalog_check.error_outcome or 'None'}` ({report.catalog_check.error_summary or 'OK'})",
        "",
        "## Staged Direct Embedding Probe Results",
        "",
        f"- **Endpoint:** `{report.embeddings_endpoint}`",
        "",
        "| Stage | Model ID | Prefix | HTTP | Status | Signal | Error Code | Rank | Dim | Norm Range | Normalized | Latency (ms) | Tokens (prompt/total) | Rate-Limit Headers | Notes |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for stage in report.stages:
        norm_range = (
            f"{stage.min_norm}..{stage.max_norm}"
            if stage.min_norm is not None and stage.max_norm is not None
            else "UNVERIFIED"
        )
        toks = (
            f"{stage.prompt_tokens}/{stage.total_tokens}"
            if stage.prompt_tokens is not None
            else "UNVERIFIED"
        )
        rl_summary = (
            ", ".join(f"{k}={v}" for k, v in sorted(stage.rate_limit_headers.items()))
            if stage.rate_limit_headers
            else "None returned"
        )
        note_clean = (stage.notes or "-").replace("|", "/").replace("\n", " ")
        lines.append(
            f"| `{stage.stage_label}` | `{stage.model_id}` | `{stage.prefix_applied.strip()}` | `{stage.http_status}` | `{stage.status_label}` | `{stage.outcome_signal}` | `{stage.error_code or '-'}` | `{stage.output_rank or '-'}` | `{stage.dimensions or 'UNVERIFIED'}` | `{norm_range}` | `{stage.provider_normalized if stage.provider_normalized is not None else 'UNVERIFIED'}` | `{stage.latency_ms}` | `{toks}` | `{rl_summary}` | {note_clean} |"
        )
    if report.diagnostic_cosine_similarity is not None:
        lines.extend(
            [
                "",
                "## Diagnostic Prefix Retrieval Sanity",
                "",
                f"- **Matching SC Legal Pair:** `{report.diagnostic_cosine_similarity['matching_legal_pair']}`",
                f"- **Unrelated Customs Pair:** `{report.diagnostic_cosine_similarity['unrelated_pair']}`",
            ]
        )
    return "\n".join(lines) + "\n"


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run Groq OpenAI-compatible hosted embedding compatibility probes."
    )
    parser.add_argument(
        "--report",
        type=Path,
        default=None,
        help="Optional Markdown output path for measured Groq compatibility report.",
    )
    parser.add_argument(
        "--skip-batch-32",
        action="store_true",
        help="Skip conditional batch_32 probe even if batch_1, batch_8, and batch_16 pass.",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        report = run_groq_compatibility_spike(allow_batch_32=not args.skip_batch_32)
    except MissingCredentialError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    markdown = render_groq_spike_markdown(report)
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(markdown, encoding="utf-8")

    print(json.dumps(report.to_dict(), indent=2))
    return (
        0
        if report.outcome
        in (OUTCOME_GROQ_EMBEDDINGS_VERIFIED, OUTCOME_CATALOG_ABSENT_BUT_ENDPOINT_WORKS)
        else 1
    )


if __name__ == "__main__":
    raise SystemExit(main())
