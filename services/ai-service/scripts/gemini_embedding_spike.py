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

GEMINI_API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"
GEMINI_MODEL_ID = "gemini-embedding-001"
GEMINI_MODEL_RESOURCE = f"models/{GEMINI_MODEL_ID}"
GEMINI_MODELS_ENDPOINT = f"{GEMINI_API_BASE_URL}/models"
GEMINI_EMBED_CONTENT_ENDPOINT = f"{GEMINI_API_BASE_URL}/{GEMINI_MODEL_RESOURCE}:embedContent"
GEMINI_BATCH_EMBED_ENDPOINT = f"{GEMINI_API_BASE_URL}/{GEMINI_MODEL_RESOURCE}:batchEmbedContents"

CANDIDATE_DIMENSIONS: tuple[int, ...] = (768, 1536)
TASK_TYPE_DOCUMENT = "RETRIEVAL_DOCUMENT"
TASK_TYPE_QUERY = "RETRIEVAL_QUERY"

MAX_PGVECTOR_HNSW_DIM = 2000
MAX_GEMINI_BATCH_SIZE = 100
NORMALIZATION_TOLERANCE = 1e-3
CORE_BATCH_SIZES: tuple[int, ...] = (8, 16)
CONDITIONAL_MAX_BATCH = 32
MAX_RATE_LIMIT_HITS_BEFORE_ABORT = 2

_KEY_QUERY_RE = re.compile(r"(?i)([?&]key=)([^&\s\"']+)")
_HEADER_KEY_RE = re.compile(r"(?i)(x-goog-api-key|api[_-]?key|authorization)\s*[:=]\s*([^\s,;\"']+)")
_ZERO_LIMIT_RE = re.compile(r'(?i)(?:\blimit:\s*0\b|"quota_limit_value"\s*:\s*"0")')

# Strictly synthetic non-confidential test paragraphs (never real user/client PDFs).
SAMPLE_SYNTHETIC_PARAGRAPHS: tuple[str, ...] = (
    "IN THE SUPREME COURT OF INDIA (SYNTHETIC FIXTURE). Criminal Appellate Jurisdiction. The appellant challenges conviction under Section 302 read with Section 34 of the Indian Penal Code, 1860, arguing circumstantial evidence does not satisfy the five golden principles.",
    "Article 21 of the Constitution of India requires any deprivation of personal liberty to follow procedure established by law that is fair, just, and reasonable.",
    "In an appeal against acquittal, where two views are reasonably possible on evidentiary appreciation, the appellate High Court interferes only when findings are perverse.",
    "Inherent jurisdiction under Section 482 of the Code of Criminal Procedure, 1973 is exercised sparingly to prevent abuse of court process or secure ends of justice.",
)

SAMPLE_SYNTHETIC_QUERY = "five golden principles circumstantial evidence Section 302 IPC"
SAMPLE_SYNTHETIC_UNRELATED = (
    "Synthetic customs tariff example: classification of telecommunications switching hardware under heading 8517 for import duty assessment."
)

LONG_SYNTHETIC_EXCERPT: str = " ".join(
    [
        f"Synthetic Paragraph {idx}: The appellate bench reviewed fabricated documentary Exhibits P-{idx} and statutory examination compliance under Sections 161, 164, and 313 of the Code of Criminal Procedure, 1973 across seizure records."
        for idx in range(1, 35)
    ]
)

OUTCOME_VERIFIED = "GEMINI_EMBEDDINGS_VERIFIED"
OUTCOME_CATALOG_ABSENT_BUT_WORKS = "CATALOG_ABSENT_BUT_ENDPOINT_WORKS"
OUTCOME_MODEL_NOT_FOUND = "MODEL_NOT_FOUND"
OUTCOME_ENDPOINT_NOT_FOUND = "ENDPOINT_NOT_FOUND"
OUTCOME_AMBIGUOUS_404 = "AMBIGUOUS_404"
OUTCOME_AUTH_BLOCKED = "AUTH_BLOCKED"
OUTCOME_QUOTA_BLOCKED = "QUOTA_BLOCKED"
OUTCOME_RATE_LIMITED = "RATE_LIMITED"
OUTCOME_PROVIDER_UNAVAILABLE = "PROVIDER_UNAVAILABLE"
OUTCOME_INVALID_REQUEST = "INVALID_REQUEST"
OUTCOME_INVALID_RESPONSE = "INVALID_PROVIDER_RESPONSE"


class MissingCredentialError(RuntimeError):
    """Raised when GEMINI_API_KEY is missing or blank prior to any HTTP request."""


class SpikeProtocolError(RuntimeError):
    """Raised when Gemini embedding response violates contract, shape, dim, or finite constraints."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class ParsedGeminiError:
    outcome: str
    http_status: int
    rpc_status: str | None
    rpc_code: int | str | None
    summary: str


@dataclass(frozen=True)
class ValidatedGeminiVectors:
    count: int
    dimensions: int
    min_norm: float
    max_norm: float
    provider_normalized: bool
    vectors: list[list[float]]


@dataclass(frozen=True)
class GeminiCatalogResult:
    executed: bool
    http_status: int | None
    latency_ms: float | None
    model_listed: bool
    model_name: str | None
    model_version: str
    supported_generation_methods: list[str]
    input_token_limit: int | None
    output_token_limit: int | None
    total_models_listed: int
    error_outcome: str | None = None
    error_summary: str | None = None


@dataclass
class GeminiStageResult:
    stage_label: str
    endpoint_kind: str
    requested_dim: int
    task_type: str
    requested_count: int
    http_status: int | None
    latency_ms: float | None
    status_label: str
    outcome_signal: str
    rpc_status: str | None = None
    output_rank: int | None = None
    observed_dim: int | None = None
    min_norm: float | None = None
    max_norm: float | None = None
    provider_normalized: bool | None = None
    usage_metadata: dict[str, int] | None = None
    rate_limit_headers: dict[str, str] = field(default_factory=dict)
    notes: str | None = None


@dataclass
class GeminiSpikeReport:
    executed_at_utc: str
    models_endpoint: str
    embed_content_endpoint: str
    batch_embed_endpoint: str
    model_id: str
    model_version: str
    tested_dimensions: list[int]
    verified_dimensions: list[int]
    outcome: str
    availability_status: str
    recommendation: str
    catalog_check: GeminiCatalogResult
    diagnostic_cosine_by_dim: dict[int, dict[str, float]]
    stages: list[GeminiStageResult]
    skipped_stages: list[dict[str, str]]
    aborted_reason: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def redact_secret(text: str, token: str | None = None) -> str:
    """Strip API keys and x-goog-api-key/?key= patterns from any message or report."""
    sanitized = text
    if token and token.strip():
        sanitized = sanitized.replace(token.strip(), "[REDACTED]")
    sanitized = _KEY_QUERY_RE.sub(r"\1[REDACTED]", sanitized)
    sanitized = _HEADER_KEY_RE.sub(r"\1=[REDACTED]", sanitized)
    return sanitized


def require_gemini_api_key(env: Mapping[str, str] | None = None) -> str:
    """Fail fast before any network call when GEMINI_API_KEY is missing or blank."""
    source = os.environ if env is None else env
    key = source.get("GEMINI_API_KEY", "").strip()
    if not key:
        raise MissingCredentialError(
            "GEMINI_API_KEY is missing or blank. Zero Gemini HTTP requests were sent."
        )
    return key


def build_synthetic_texts(count: int) -> list[str]:
    return [
        f"{SAMPLE_SYNTHETIC_PARAGRAPHS[idx % len(SAMPLE_SYNTHETIC_PARAGRAPHS)]} [synthetic-{idx + 1}]"
        for idx in range(count)
    ]


def extract_rate_limit_headers(headers: httpx.Headers) -> dict[str, str]:
    tracked = (
        "x-ratelimit-limit-requests",
        "x-ratelimit-remaining-requests",
        "x-ratelimit-limit-tokens",
        "x-ratelimit-remaining-tokens",
        "retry-after",
    )
    captured: dict[str, str] = {}
    for key in tracked:
        val = headers.get(key)
        if val is not None and val.strip():
            captured[key] = val.strip()
    return captured


def extract_usage_metadata(payload: Mapping[str, Any]) -> dict[str, int] | None:
    """Extract documented Gemini usageMetadata token fields if present on response."""
    raw = payload.get("usageMetadata")
    if not isinstance(raw, Mapping):
        return None
    captured: dict[str, int] = {}
    for field_name in (
        "promptTokenCount",
        "totalTokenCount",
        "promptTokens",
        "totalTokens",
    ):
        val = raw.get(field_name)
        if isinstance(val, int) and not isinstance(val, bool):
            captured[field_name] = val
    return captured or None


def validate_single_vector(raw_values: Any, expected_dim: int) -> tuple[list[float], float]:
    """Validate one raw vector cleanly without modifying or normalizing its values."""
    if not isinstance(raw_values, list) or len(raw_values) == 0:
        raise SpikeProtocolError(
            "INVALID_PROVIDER_RESPONSE",
            "Expected non-empty float list for embedding vector.",
        )
    if isinstance(raw_values[0], list):
        raise SpikeProtocolError(
            "UNSUPPORTED_TOKEN_EMBEDDING",
            "Nested 2D/3D token array inside single embedding vector is unsupported.",
        )
    if len(raw_values) != expected_dim:
        raise SpikeProtocolError(
            "EMBEDDING_DIMENSION_MISMATCH",
            f"Expected dimension {expected_dim}, got {len(raw_values)}.",
        )
    if len(raw_values) > MAX_PGVECTOR_HNSW_DIM:
        raise SpikeProtocolError(
            "EXCEEDS_PGVECTOR_HNSW_LIMIT",
            f"Vector dimension {len(raw_values)} exceeds pgvector HNSW limit ({MAX_PGVECTOR_HNSW_DIM}).",
        )

    clean: list[float] = []
    sq_sum = 0.0
    for idx, val in enumerate(raw_values):
        if isinstance(val, bool) or not isinstance(val, (int, float)):
            raise SpikeProtocolError(
                "INVALID_PROVIDER_RESPONSE",
                f"Non-numeric value at index {idx}.",
            )
        num = float(val)
        if not math.isfinite(num):
            raise SpikeProtocolError(
                "INVALID_PROVIDER_RESPONSE",
                f"Non-finite float at index {idx}.",
            )
        clean.append(num)
        sq_sum += num * num

    return clean, math.sqrt(sq_sum)


def validate_embed_content_response(payload: Any, expected_dim: int) -> ValidatedGeminiVectors:
    """Validate :embedContent response ({ 'embedding': { 'values': [...] } }) without normalizing."""
    if not isinstance(payload, Mapping):
        raise SpikeProtocolError("INVALID_PROVIDER_RESPONSE", "Expected JSON object response.")
    emb = payload.get("embedding")
    if not isinstance(emb, Mapping):
        raise SpikeProtocolError("INVALID_PROVIDER_RESPONSE", "Missing 'embedding' object.")
    vec, norm = validate_single_vector(emb.get("values"), expected_dim)
    return ValidatedGeminiVectors(
        count=1,
        dimensions=len(vec),
        min_norm=norm,
        max_norm=norm,
        provider_normalized=abs(norm - 1.0) <= NORMALIZATION_TOLERANCE,
        vectors=[vec],
    )


def validate_batch_embed_response(
    payload: Any,
    expected_count: int,
    expected_dim: int,
) -> ValidatedGeminiVectors:
    """Validate :batchEmbedContents response ({ 'embeddings': [...] }) without normalizing."""
    if not isinstance(payload, Mapping):
        raise SpikeProtocolError("INVALID_PROVIDER_RESPONSE", "Expected JSON object response.")
    embeddings = payload.get("embeddings")
    if not isinstance(embeddings, list) or len(embeddings) == 0:
        raise SpikeProtocolError("INVALID_PROVIDER_RESPONSE", "Missing non-empty 'embeddings' list.")
    if len(embeddings) != expected_count:
        raise SpikeProtocolError(
            "INVALID_PROVIDER_RESPONSE",
            f"Batch size mismatch: expected {expected_count} embeddings, got {len(embeddings)}.",
        )

    clean_vectors: list[list[float]] = []
    norms: list[float] = []
    for pos, item in enumerate(embeddings):
        if not isinstance(item, Mapping):
            raise SpikeProtocolError(
                "INVALID_PROVIDER_RESPONSE",
                f"embeddings[{pos}] is not an object.",
            )
        vec, norm = validate_single_vector(item.get("values"), expected_dim)
        clean_vectors.append(vec)
        norms.append(norm)

    return ValidatedGeminiVectors(
        count=len(clean_vectors),
        dimensions=expected_dim,
        min_norm=min(norms),
        max_norm=max(norms),
        provider_normalized=all(abs(n - 1.0) <= NORMALIZATION_TOLERANCE for n in norms),
        vectors=clean_vectors,
    )


def cosine_similarity(vec_a: Sequence[float], vec_b: Sequence[float]) -> float:
    dot = sum(a * b for a, b in zip(vec_a, vec_b))
    norm_a = math.sqrt(sum(a * a for a in vec_a))
    norm_b = math.sqrt(sum(b * b for b in vec_b))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (norm_a * norm_b)


def parse_gemini_error_response(response: httpx.Response, token: str) -> ParsedGeminiError:
    """Inspect both HTTP status and Gemini RPC error structure cleanly."""
    status = response.status_code
    rpc_status: str | None = None
    rpc_code: int | str | None = None
    msg = ""
    details_text = ""

    try:
        body = response.json()
    except ValueError:
        body = None

    if isinstance(body, Mapping):
        err = body.get("error")
        src = err if isinstance(err, Mapping) else body
        if src.get("status") is not None:
            rpc_status = str(src.get("status")).strip().upper()
        if src.get("code") is not None:
            rpc_code = src.get("code")
        if src.get("message") is not None:
            msg = str(src.get("message")).strip()
        if src.get("details") is not None:
            details_text = json.dumps(src.get("details"), ensure_ascii=True)

    raw_text = msg or response.text[:260]
    safe_summary = redact_secret(raw_text, token)
    combined_lower = f"{rpc_status or ''} {safe_summary} {redact_secret(details_text, token)}".lower()

    if (
        status in (401, 403)
        or rpc_status in ("UNAUTHENTICATED", "PERMISSION_DENIED")
        or "api_key_invalid" in combined_lower
        or "api key not valid" in combined_lower
    ):
        return ParsedGeminiError(
            outcome=OUTCOME_AUTH_BLOCKED,
            http_status=status,
            rpc_status=rpc_status,
            rpc_code=rpc_code,
            summary=safe_summary or f"HTTP {status} authentication/permission failure",
        )

    if status == 402:
        return ParsedGeminiError(
            outcome=OUTCOME_QUOTA_BLOCKED,
            http_status=status,
            rpc_status=rpc_status or "PAYMENT_REQUIRED",
            rpc_code=rpc_code,
            summary=safe_summary or "HTTP 402 billing/quota restriction",
        )

    if status == 429 or rpc_status == "RESOURCE_EXHAUSTED":
        is_zero_or_billing_quota = bool(_ZERO_LIMIT_RE.search(combined_lower)) or any(
            signal in combined_lower
            for signal in (
                "enable billing",
                "billing account",
                "billing hard limit",
                "insufficient quota",
                "account quota",
                "quota exhausted",
                "requests per day",
                "per day limit",
                "daily quota",
                "daily limit",
            )
        )
        is_rpm_or_transient_throttle = any(
            signal in combined_lower
            for signal in (
                "requests per minute",
                "tokens per minute",
                "per minute limit",
                "please retry in",
                "slow down",
                "too many requests",
                "rate limit",
            )
        )
        if is_zero_or_billing_quota:
            outcome_429 = OUTCOME_QUOTA_BLOCKED
        elif is_rpm_or_transient_throttle:
            outcome_429 = OUTCOME_RATE_LIMITED
        else:
            outcome_429 = OUTCOME_RATE_LIMITED
        return ParsedGeminiError(
            outcome=outcome_429,
            http_status=status,
            rpc_status=rpc_status or "RESOURCE_EXHAUSTED",
            rpc_code=rpc_code,
            summary=safe_summary or "HTTP 429 RESOURCE_EXHAUSTED",
        )

    if status == 400 or rpc_status == "INVALID_ARGUMENT":
        return ParsedGeminiError(
            outcome=OUTCOME_INVALID_REQUEST,
            http_status=status,
            rpc_status=rpc_status or "INVALID_ARGUMENT",
            rpc_code=rpc_code,
            summary=safe_summary or "HTTP 400 INVALID_ARGUMENT",
        )

    if status == 404 or rpc_status == "NOT_FOUND":
        if any(
            phrase in combined_lower
            for phrase in ("endpoint", "invalid url", "unknown url", ":embedcontent", ":batchembedcontents", "no route")
        ):
            outcome = OUTCOME_ENDPOINT_NOT_FOUND
        elif GEMINI_MODEL_ID in combined_lower or "models/" in combined_lower or "model" in combined_lower:
            outcome = OUTCOME_MODEL_NOT_FOUND
        else:
            outcome = OUTCOME_AMBIGUOUS_404
        return ParsedGeminiError(
            outcome=outcome,
            http_status=status,
            rpc_status=rpc_status or "NOT_FOUND",
            rpc_code=rpc_code,
            summary=safe_summary or "HTTP 404 NOT_FOUND",
        )

    if status >= 500 or rpc_status in ("UNAVAILABLE", "INTERNAL", "DEADLINE_EXCEEDED"):
        return ParsedGeminiError(
            outcome=OUTCOME_PROVIDER_UNAVAILABLE,
            http_status=status,
            rpc_status=rpc_status,
            rpc_code=rpc_code,
            summary=safe_summary or f"HTTP {status} upstream error",
        )

    return ParsedGeminiError(
        outcome=f"HTTP_{status}_ERROR",
        http_status=status,
        rpc_status=rpc_status,
        rpc_code=rpc_code,
        summary=safe_summary or f"Unexpected HTTP {status}",
    )


def inspect_gemini_catalog(
    client: httpx.Client,
    headers: Mapping[str, str],
    token: str,
    models_url: str = GEMINI_MODELS_ENDPOINT,
) -> GeminiCatalogResult:
    """Inspect GET /v1beta/models without assuming absence alone means NO-GO."""
    started = time.perf_counter()
    try:
        res = client.get(models_url, headers=headers)
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    except httpx.HTTPError as exc:
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return GeminiCatalogResult(
            executed=True,
            http_status=None,
            latency_ms=elapsed_ms,
            model_listed=False,
            model_name=None,
            model_version="UNVERIFIED",
            supported_generation_methods=[],
            input_token_limit=None,
            output_token_limit=None,
            total_models_listed=0,
            error_outcome=OUTCOME_PROVIDER_UNAVAILABLE,
            error_summary=redact_secret(str(exc), token),
        )

    if res.status_code != 200:
        err = parse_gemini_error_response(res, token)
        return GeminiCatalogResult(
            executed=True,
            http_status=res.status_code,
            latency_ms=elapsed_ms,
            model_listed=False,
            model_name=None,
            model_version="UNVERIFIED",
            supported_generation_methods=[],
            input_token_limit=None,
            output_token_limit=None,
            total_models_listed=0,
            error_outcome=err.outcome,
            error_summary=err.summary,
        )

    try:
        payload = res.json()
    except ValueError as exc:
        return GeminiCatalogResult(
            executed=True,
            http_status=200,
            latency_ms=elapsed_ms,
            model_listed=False,
            model_name=None,
            model_version="UNVERIFIED",
            supported_generation_methods=[],
            input_token_limit=None,
            output_token_limit=None,
            total_models_listed=0,
            error_outcome="INVALID_CATALOG_JSON",
            error_summary=redact_secret(str(exc), token),
        )

    models_list = payload.get("models", []) if isinstance(payload, Mapping) else []
    total_count = len(models_list) if isinstance(models_list, list) else 0
    matched: Mapping[str, Any] | None = None

    if isinstance(models_list, list):
        for entry in models_list:
            if not isinstance(entry, Mapping):
                continue
            name = str(entry.get("name", "")).strip()
            if name == GEMINI_MODEL_RESOURCE or name.endswith(f"/{GEMINI_MODEL_ID}"):
                matched = entry
                break

    if matched is None:
        return GeminiCatalogResult(
            executed=True,
            http_status=200,
            latency_ms=elapsed_ms,
            model_listed=False,
            model_name=None,
            model_version="UNVERIFIED",
            supported_generation_methods=[],
            input_token_limit=None,
            output_token_limit=None,
            total_models_listed=total_count,
        )

    raw_methods = matched.get("supportedGenerationMethods", [])
    methods = [str(m) for m in raw_methods] if isinstance(raw_methods, list) else []
    raw_version = matched.get("version")
    version_str = str(raw_version).strip() if isinstance(raw_version, str) and raw_version.strip() else "UNVERIFIED"
    in_limit = matched.get("inputTokenLimit")
    out_limit = matched.get("outputTokenLimit")

    return GeminiCatalogResult(
        executed=True,
        http_status=200,
        latency_ms=elapsed_ms,
        model_listed=True,
        model_name=str(matched.get("name")),
        model_version=version_str,
        supported_generation_methods=methods,
        input_token_limit=in_limit if isinstance(in_limit, int) and not isinstance(in_limit, bool) else None,
        output_token_limit=out_limit if isinstance(out_limit, int) and not isinstance(out_limit, bool) else None,
        total_models_listed=total_count,
    )


def execute_single_embed(
    client: httpx.Client,
    headers: Mapping[str, str],
    token: str,
    stage_label: str,
    text: str,
    task_type: str,
    output_dim: int,
    endpoint: str = GEMINI_EMBED_CONTENT_ENDPOINT,
) -> tuple[GeminiStageResult, list[float] | None]:
    """Call POST :embedContent for one text without altering raw vector values."""
    body = {
        "model": GEMINI_MODEL_RESOURCE,
        "content": {"parts": [{"text": text}]},
        "taskType": task_type,
        "outputDimensionality": output_dim,
    }
    started = time.perf_counter()
    try:
        res = client.post(endpoint, headers=headers, json=body)
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    except httpx.TimeoutException as exc:
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return (
            GeminiStageResult(
                stage_label=stage_label,
                endpoint_kind="embedContent",
                requested_dim=output_dim,
                task_type=task_type,
                requested_count=1,
                http_status=None,
                latency_ms=elapsed_ms,
                status_label="TIMEOUT",
                outcome_signal=OUTCOME_PROVIDER_UNAVAILABLE,
                notes=redact_secret(str(exc), token),
            ),
            None,
        )
    except httpx.HTTPError as exc:
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return (
            GeminiStageResult(
                stage_label=stage_label,
                endpoint_kind="embedContent",
                requested_dim=output_dim,
                task_type=task_type,
                requested_count=1,
                http_status=None,
                latency_ms=elapsed_ms,
                status_label="TRANSPORT_ERROR",
                outcome_signal=OUTCOME_PROVIDER_UNAVAILABLE,
                notes=redact_secret(str(exc), token),
            ),
            None,
        )

    rl_headers = extract_rate_limit_headers(res.headers)
    if res.status_code != 200:
        err = parse_gemini_error_response(res, token)
        return (
            GeminiStageResult(
                stage_label=stage_label,
                endpoint_kind="embedContent",
                requested_dim=output_dim,
                task_type=task_type,
                requested_count=1,
                http_status=res.status_code,
                latency_ms=elapsed_ms,
                status_label="FAILED",
                outcome_signal=err.outcome,
                rpc_status=err.rpc_status,
                rate_limit_headers=rl_headers,
                notes=err.summary,
            ),
            None,
        )

    try:
        parsed = res.json()
        validated = validate_embed_content_response(parsed, expected_dim=output_dim)
    except ValueError as exc:
        return (
            GeminiStageResult(
                stage_label=stage_label,
                endpoint_kind="embedContent",
                requested_dim=output_dim,
                task_type=task_type,
                requested_count=1,
                http_status=200,
                latency_ms=elapsed_ms,
                status_label="INVALID_JSON",
                outcome_signal=OUTCOME_INVALID_RESPONSE,
                rate_limit_headers=rl_headers,
                notes=redact_secret(str(exc), token),
            ),
            None,
        )
    except SpikeProtocolError as exc:
        return (
            GeminiStageResult(
                stage_label=stage_label,
                endpoint_kind="embedContent",
                requested_dim=output_dim,
                task_type=task_type,
                requested_count=1,
                http_status=200,
                latency_ms=elapsed_ms,
                status_label="INCOMPATIBLE",
                outcome_signal=exc.code,
                rate_limit_headers=rl_headers,
                notes=redact_secret(str(exc), token),
            ),
            None,
        )

    usage = extract_usage_metadata(parsed) if isinstance(parsed, Mapping) else None
    return (
        GeminiStageResult(
            stage_label=stage_label,
            endpoint_kind="embedContent",
            requested_dim=output_dim,
            task_type=task_type,
            requested_count=1,
            http_status=200,
            latency_ms=elapsed_ms,
            status_label="OK",
            outcome_signal="OK",
            output_rank=2,
            observed_dim=validated.dimensions,
            min_norm=round(validated.min_norm, 6),
            max_norm=round(validated.max_norm, 6),
            provider_normalized=validated.provider_normalized,
            usage_metadata=usage,
            rate_limit_headers=rl_headers,
        ),
        validated.vectors[0],
    )


def execute_batch_embed(
    client: httpx.Client,
    headers: Mapping[str, str],
    token: str,
    stage_label: str,
    texts: Sequence[str],
    output_dim: int,
    endpoint: str = GEMINI_BATCH_EMBED_ENDPOINT,
) -> tuple[GeminiStageResult, list[list[float]] | None]:
    """Call POST :batchEmbedContents cleanly within Gemini <= 100 request limit."""
    if not texts:
        raise ValueError("Batch texts must not be empty.")
    if len(texts) > MAX_GEMINI_BATCH_SIZE:
        raise ValueError(f"Batch exceeds Gemini synchronous cap of {MAX_GEMINI_BATCH_SIZE}.")

    body = {
        "requests": [
            {
                "model": GEMINI_MODEL_RESOURCE,
                "content": {"parts": [{"text": text}]},
                "taskType": TASK_TYPE_DOCUMENT,
                "outputDimensionality": output_dim,
            }
            for text in texts
        ]
    }
    started = time.perf_counter()
    try:
        res = client.post(endpoint, headers=headers, json=body)
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    except httpx.TimeoutException as exc:
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return (
            GeminiStageResult(
                stage_label=stage_label,
                endpoint_kind="batchEmbedContents",
                requested_dim=output_dim,
                task_type=TASK_TYPE_DOCUMENT,
                requested_count=len(texts),
                http_status=None,
                latency_ms=elapsed_ms,
                status_label="TIMEOUT",
                outcome_signal=OUTCOME_PROVIDER_UNAVAILABLE,
                notes=redact_secret(str(exc), token),
            ),
            None,
        )
    except httpx.HTTPError as exc:
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return (
            GeminiStageResult(
                stage_label=stage_label,
                endpoint_kind="batchEmbedContents",
                requested_dim=output_dim,
                task_type=TASK_TYPE_DOCUMENT,
                requested_count=len(texts),
                http_status=None,
                latency_ms=elapsed_ms,
                status_label="TRANSPORT_ERROR",
                outcome_signal=OUTCOME_PROVIDER_UNAVAILABLE,
                notes=redact_secret(str(exc), token),
            ),
            None,
        )

    rl_headers = extract_rate_limit_headers(res.headers)
    if res.status_code != 200:
        err = parse_gemini_error_response(res, token)
        return (
            GeminiStageResult(
                stage_label=stage_label,
                endpoint_kind="batchEmbedContents",
                requested_dim=output_dim,
                task_type=TASK_TYPE_DOCUMENT,
                requested_count=len(texts),
                http_status=res.status_code,
                latency_ms=elapsed_ms,
                status_label="FAILED",
                outcome_signal=err.outcome,
                rpc_status=err.rpc_status,
                rate_limit_headers=rl_headers,
                notes=err.summary,
            ),
            None,
        )

    try:
        parsed = res.json()
        validated = validate_batch_embed_response(
            parsed,
            expected_count=len(texts),
            expected_dim=output_dim,
        )
    except ValueError as exc:
        return (
            GeminiStageResult(
                stage_label=stage_label,
                endpoint_kind="batchEmbedContents",
                requested_dim=output_dim,
                task_type=TASK_TYPE_DOCUMENT,
                requested_count=len(texts),
                http_status=200,
                latency_ms=elapsed_ms,
                status_label="INVALID_JSON",
                outcome_signal=OUTCOME_INVALID_RESPONSE,
                rate_limit_headers=rl_headers,
                notes=redact_secret(str(exc), token),
            ),
            None,
        )
    except SpikeProtocolError as exc:
        return (
            GeminiStageResult(
                stage_label=stage_label,
                endpoint_kind="batchEmbedContents",
                requested_dim=output_dim,
                task_type=TASK_TYPE_DOCUMENT,
                requested_count=len(texts),
                http_status=200,
                latency_ms=elapsed_ms,
                status_label="INCOMPATIBLE",
                outcome_signal=exc.code,
                rate_limit_headers=rl_headers,
                notes=redact_secret(str(exc), token),
            ),
            None,
        )

    usage = extract_usage_metadata(parsed) if isinstance(parsed, Mapping) else None
    return (
        GeminiStageResult(
            stage_label=stage_label,
            endpoint_kind="batchEmbedContents",
            requested_dim=output_dim,
            task_type=TASK_TYPE_DOCUMENT,
            requested_count=validated.count,
            http_status=200,
            latency_ms=elapsed_ms,
            status_label="OK",
            outcome_signal="OK",
            output_rank=2,
            observed_dim=validated.dimensions,
            min_norm=round(validated.min_norm, 6),
            max_norm=round(validated.max_norm, 6),
            provider_normalized=validated.provider_normalized,
            usage_metadata=usage,
            rate_limit_headers=rl_headers,
        ),
        validated.vectors,
    )


def run_gemini_compatibility_spike(
    *,
    env: Mapping[str, str] | None = None,
    transport: httpx.BaseTransport | None = None,
    timeout_seconds: float = 45.0,
    dimensions: Sequence[int] = CANDIDATE_DIMENSIONS,
    allow_batch_32: bool = True,
) -> GeminiSpikeReport:
    """Run controlled Gemini gemini-embedding-001 probe at 768 & 1536 using synthetic text."""
    token = require_gemini_api_key(env)
    headers = {
        "x-goog-api-key": token,
        "Content-Type": "application/json",
    }

    stages: list[GeminiStageResult] = []
    skipped: list[dict[str, str]] = []
    tested_dims = [int(d) for d in dimensions]
    verified_dims: list[int] = []
    diagnostic_cosines: dict[int, dict[str, float]] = {}
    aborted_reason: str | None = None
    terminal_outcome: str | None = None
    rate_limit_hits = 0

    with httpx.Client(transport=transport, timeout=timeout_seconds) as client:
        catalog = inspect_gemini_catalog(client, headers, token)

        if catalog.error_outcome in (OUTCOME_AUTH_BLOCKED, OUTCOME_QUOTA_BLOCKED):
            skipped.append(
                {
                    "stage": "all_embedding_stages",
                    "reason": f"Catalog pre-check stopped immediately ({catalog.error_outcome})",
                }
            )
            return GeminiSpikeReport(
                executed_at_utc=datetime.now(timezone.utc).isoformat(),
                models_endpoint=GEMINI_MODELS_ENDPOINT,
                embed_content_endpoint=GEMINI_EMBED_CONTENT_ENDPOINT,
                batch_embed_endpoint=GEMINI_BATCH_EMBED_ENDPOINT,
                model_id=GEMINI_MODEL_ID,
                model_version=catalog.model_version,
                tested_dimensions=tested_dims,
                verified_dimensions=[],
                outcome=catalog.error_outcome,
                availability_status="UNVERIFIED",
                recommendation=f"UNVERIFIED ({catalog.error_outcome} — keep DECISION-015 unlocked)",
                catalog_check=catalog,
                diagnostic_cosine_by_dim={},
                stages=[],
                skipped_stages=skipped,
                aborted_reason=catalog.error_summary,
            )

        for dim in tested_dims:
            if aborted_reason is not None:
                skipped.append(
                    {"stage": f"dim_{dim}_all", "reason": aborted_reason}
                )
                continue

            # Stage 1: Single document embedding (:embedContent)
            doc_stage, doc_vec = execute_single_embed(
                client=client,
                headers=headers,
                token=token,
                stage_label=f"doc_1_dim_{dim}",
                text=build_synthetic_texts(1)[0],
                task_type=TASK_TYPE_DOCUMENT,
                output_dim=dim,
            )
            stages.append(doc_stage)

            if doc_stage.status_label != "OK" or doc_vec is None:
                sig = doc_stage.outcome_signal
                if sig in (
                    OUTCOME_AUTH_BLOCKED,
                    OUTCOME_QUOTA_BLOCKED,
                    OUTCOME_MODEL_NOT_FOUND,
                    OUTCOME_ENDPOINT_NOT_FOUND,
                    OUTCOME_PROVIDER_UNAVAILABLE,
                    OUTCOME_AMBIGUOUS_404,
                ):
                    terminal_outcome = sig
                    aborted_reason = f"{sig}: {doc_stage.notes or 'halted'}"
                elif sig == OUTCOME_RATE_LIMITED:
                    rate_limit_hits += 1
                    terminal_outcome = OUTCOME_RATE_LIMITED
                    if rate_limit_hits >= MAX_RATE_LIMIT_HITS_BEFORE_ABORT:
                        aborted_reason = f"Repeated {OUTCOME_RATE_LIMITED}: {doc_stage.notes or 'halted'}"
                else:
                    terminal_outcome = sig
                skipped.append(
                    {"stage": f"dim_{dim}_subsequent", "reason": f"doc_1_dim_{dim} failed ({sig})"}
                )
                continue

            # Stage 2: Query + unrelated negative document (:embedContent)
            query_stage, query_vec = execute_single_embed(
                client=client,
                headers=headers,
                token=token,
                stage_label=f"query_1_dim_{dim}",
                text=SAMPLE_SYNTHETIC_QUERY,
                task_type=TASK_TYPE_QUERY,
                output_dim=dim,
            )
            stages.append(query_stage)

            if query_stage.status_label != "OK" or query_vec is None:
                sig = query_stage.outcome_signal
                if sig in (OUTCOME_AUTH_BLOCKED, OUTCOME_QUOTA_BLOCKED):
                    terminal_outcome = sig
                    aborted_reason = f"{sig}: {query_stage.notes or 'halted'}"
                elif sig == OUTCOME_RATE_LIMITED:
                    rate_limit_hits += 1
                    terminal_outcome = OUTCOME_RATE_LIMITED
                    if rate_limit_hits >= MAX_RATE_LIMIT_HITS_BEFORE_ABORT:
                        aborted_reason = f"Repeated {OUTCOME_RATE_LIMITED}"
                else:
                    terminal_outcome = sig
                skipped.append(
                    {"stage": f"dim_{dim}_batch_and_long", "reason": f"query_1_dim_{dim} failed ({sig})"}
                )
                continue

            neg_stage, neg_vec = execute_single_embed(
                client=client,
                headers=headers,
                token=token,
                stage_label=f"negative_doc_dim_{dim}",
                text=SAMPLE_SYNTHETIC_UNRELATED,
                task_type=TASK_TYPE_DOCUMENT,
                output_dim=dim,
            )
            stages.append(neg_stage)
            if neg_stage.status_label == "OK" and neg_vec is not None:
                diagnostic_cosines[dim] = {
                    "matching_legal_pair": round(cosine_similarity(query_vec, doc_vec), 6),
                    "unrelated_pair": round(cosine_similarity(query_vec, neg_vec), 6),
                }
            elif neg_stage.outcome_signal in (OUTCOME_AUTH_BLOCKED, OUTCOME_QUOTA_BLOCKED):
                terminal_outcome = neg_stage.outcome_signal
                aborted_reason = f"{neg_stage.outcome_signal}: {neg_stage.notes or 'halted'}"
                continue

            # Stage 3: Staged batchEmbedContents (8 -> 16 -> long_excerpt -> conditional 32)
            dim_batches_ok = True
            for bsize in CORE_BATCH_SIZES:
                batch_stage, _ = execute_batch_embed(
                    client=client,
                    headers=headers,
                    token=token,
                    stage_label=f"batch_{bsize}_dim_{dim}",
                    texts=build_synthetic_texts(bsize),
                    output_dim=dim,
                )
                stages.append(batch_stage)
                if batch_stage.status_label != "OK":
                    dim_batches_ok = False
                    sig = batch_stage.outcome_signal
                    terminal_outcome = sig
                    if sig in (OUTCOME_AUTH_BLOCKED, OUTCOME_QUOTA_BLOCKED):
                        aborted_reason = f"{sig}: {batch_stage.notes or 'halted'}"
                    elif sig == OUTCOME_RATE_LIMITED:
                        rate_limit_hits += 1
                        if rate_limit_hits >= MAX_RATE_LIMIT_HITS_BEFORE_ABORT:
                            aborted_reason = f"Repeated {OUTCOME_RATE_LIMITED}"
                    skipped.append(
                        {
                            "stage": f"dim_{dim}_remaining_batches",
                            "reason": f"batch_{bsize}_dim_{dim} failed ({sig})",
                        }
                    )
                    break

            if aborted_reason is not None or not dim_batches_ok:
                continue

            long_stage, _ = execute_single_embed(
                client=client,
                headers=headers,
                token=token,
                stage_label=f"long_excerpt_dim_{dim}",
                text=LONG_SYNTHETIC_EXCERPT,
                task_type=TASK_TYPE_DOCUMENT,
                output_dim=dim,
            )
            stages.append(long_stage)
            if long_stage.status_label != "OK":
                sig = long_stage.outcome_signal
                terminal_outcome = sig
                if sig in (OUTCOME_AUTH_BLOCKED, OUTCOME_QUOTA_BLOCKED):
                    aborted_reason = f"{sig}: {long_stage.notes or 'halted'}"
                elif sig == OUTCOME_RATE_LIMITED:
                    rate_limit_hits += 1
                    if rate_limit_hits >= MAX_RATE_LIMIT_HITS_BEFORE_ABORT:
                        aborted_reason = f"Repeated {OUTCOME_RATE_LIMITED}"
                skipped.append(
                    {
                        "stage": f"batch_32_conditional_dim_{dim}",
                        "reason": f"long_excerpt_dim_{dim} failed ({sig})",
                    }
                )
                continue

            if allow_batch_32:
                b32_stage, _ = execute_batch_embed(
                    client=client,
                    headers=headers,
                    token=token,
                    stage_label=f"batch_32_conditional_dim_{dim}",
                    texts=build_synthetic_texts(CONDITIONAL_MAX_BATCH),
                    output_dim=dim,
                )
                stages.append(b32_stage)
                if b32_stage.status_label != "OK":
                    sig = b32_stage.outcome_signal
                    if sig in (OUTCOME_AUTH_BLOCKED, OUTCOME_QUOTA_BLOCKED):
                        terminal_outcome = sig
                        aborted_reason = f"{sig}: {b32_stage.notes or 'halted'}"
                        continue
                    if sig == OUTCOME_RATE_LIMITED:
                        rate_limit_hits += 1
                        if rate_limit_hits >= MAX_RATE_LIMIT_HITS_BEFORE_ABORT:
                            aborted_reason = f"Repeated {OUTCOME_RATE_LIMITED}"
            else:
                skipped.append(
                    {
                        "stage": f"batch_32_conditional_dim_{dim}",
                        "reason": "--skip-batch-32 enabled",
                    }
                )

            verified_dims.append(dim)

    if verified_dims:
        final_outcome = (
            OUTCOME_VERIFIED if catalog.model_listed else OUTCOME_CATALOG_ABSENT_BUT_WORKS
        )
        availability_status = "VERIFIED"
        recommendation = (
            f"GO (Verified dims {verified_dims} on synthetic text — await explicit DECISION-015 review, "
            "normalization decision, and Paid Tier check before confidential production PDFs)"
        )
    else:
        final_outcome = terminal_outcome or OUTCOME_PROVIDER_UNAVAILABLE
        if final_outcome in (OUTCOME_MODEL_NOT_FOUND, OUTCOME_ENDPOINT_NOT_FOUND):
            availability_status = "CONCLUSIVE_NO_GO"
            recommendation = f"NO-GO for tested account/endpoint (`{final_outcome}`)"
        else:
            availability_status = "UNVERIFIED"
            recommendation = f"UNVERIFIED (`{final_outcome}` — keep DECISION-015 unlocked)"

    return GeminiSpikeReport(
        executed_at_utc=datetime.now(timezone.utc).isoformat(),
        models_endpoint=GEMINI_MODELS_ENDPOINT,
        embed_content_endpoint=GEMINI_EMBED_CONTENT_ENDPOINT,
        batch_embed_endpoint=GEMINI_BATCH_EMBED_ENDPOINT,
        model_id=GEMINI_MODEL_ID,
        model_version=catalog.model_version,
        tested_dimensions=tested_dims,
        verified_dimensions=verified_dims,
        outcome=final_outcome,
        availability_status=availability_status,
        recommendation=recommendation,
        catalog_check=catalog,
        diagnostic_cosine_by_dim=diagnostic_cosines,
        stages=stages,
        skipped_stages=skipped,
        aborted_reason=aborted_reason,
    )


def render_gemini_spike_markdown(report: GeminiSpikeReport) -> str:
    """Render measured Gemini compatibility report without leaking secrets."""
    cat = report.catalog_check
    lines = [
        "# Google Gemini Hosted Embedding Compatibility Spike Report",
        "",
        f"- **Executed At (UTC):** `{report.executed_at_utc}`",
        f"- **Model Tested:** `{report.model_id}` (Version/Revision: `{report.model_version}`)",
        f"- **Dimensions Tested:** `{report.tested_dimensions}` | **Verified Working Dimensions:** `{report.verified_dimensions or 'None'}`",
        f"- **Outcome:** `{report.outcome}`",
        f"- **Availability Status:** `{report.availability_status}`",
        f"- **Recommendation:** {report.recommendation}",
        f"- **Aborted / Stop Reason:** `{report.aborted_reason or 'None'}`",
        "- **Test Corpus & Privacy Note:** Synthetic SC/HC test excerpts only (`0` real/confidential PDFs sent). Note Google AI Studio Free Tier (`Unpaid Services`) allows Google product improvement use; Paid Tier billing is required for confidential client PDFs.",
        "",
        "## Model Catalogue Inspection",
        "",
        f"- **Endpoint:** `{report.models_endpoint}` (HTTP `{cat.http_status}`, latency `{cat.latency_ms} ms`)",
        f"- **Model Listed:** `{cat.model_listed}` (`{cat.model_name or 'None'}` out of `{cat.total_models_listed}` total models)",
        f"- **Supported Generation Methods:** `{cat.supported_generation_methods or 'UNVERIFIED'}`",
        f"- **Input / Output Token Limits:** `input={cat.input_token_limit or 'UNVERIFIED'}`, `output={cat.output_token_limit or 'UNVERIFIED'}`",
        f"- **Catalogue Error (if any):** `{cat.error_outcome or 'None'}` ({cat.error_summary or 'OK'})",
        "",
        "## Staged Embedding Probe Results",
        "",
        "| Stage | Endpoint | Dim | Task Type | HTTP | Status | Signal | RPC Status | Latency (ms) | Rank | Observed Dim | L2 Norm Range | Normalized (Raw) | Usage Metadata | Rate-Limit Headers | Notes |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for st in report.stages:
        norm_range = (
            f"{st.min_norm}..{st.max_norm}"
            if st.min_norm is not None and st.max_norm is not None
            else "UNVERIFIED"
        )
        usage_str = (
            ", ".join(f"{k}={v}" for k, v in sorted(st.usage_metadata.items()))
            if st.usage_metadata
            else "UNVERIFIED"
        )
        rl_str = (
            ", ".join(f"{k}={v}" for k, v in sorted(st.rate_limit_headers.items()))
            if st.rate_limit_headers
            else "None returned"
        )
        notes_clean = (st.notes or "-").replace("|", "/").replace("\n", " ")
        lines.append(
            f"| `{st.stage_label}` | `{st.endpoint_kind}` | `{st.requested_dim}` | `{st.task_type}` | `{st.http_status}` | `{st.status_label}` | `{st.outcome_signal}` | `{st.rpc_status or '-'}` | `{st.latency_ms}` | `{st.output_rank or '-'}` | `{st.observed_dim or 'UNVERIFIED'}` | `{norm_range}` | `{st.provider_normalized if st.provider_normalized is not None else 'UNVERIFIED'}` | `{usage_str}` | `{rl_str}` | {notes_clean} |"
        )

    if report.diagnostic_cosine_by_dim:
        lines.extend(["", "## Diagnostic Task-Type Retrieval Sanity", ""])
        for dim, scores in sorted(report.diagnostic_cosine_by_dim.items()):
            lines.append(
                f"- **Dim `{dim}`:** matching pair cosine=`{scores['matching_legal_pair']}`, unrelated pair cosine=`{scores['unrelated_pair']}`"
            )

    if report.skipped_stages:
        lines.extend(["", "## Skipped Stages", ""])
        for item in report.skipped_stages:
            lines.append(f"- `{item['stage']}`: {item['reason']}")

    return "\n".join(lines) + "\n"


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run controlled Google Gemini gemini-embedding-001 compatibility probes."
    )
    parser.add_argument(
        "--report",
        type=Path,
        default=None,
        help="Optional Markdown output path for measured Gemini spike report.",
    )
    parser.add_argument(
        "--skip-batch-32",
        action="store_true",
        help="Cap synchronous batch checks at batch_16 without running batch_32_conditional.",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        report = run_gemini_compatibility_spike(allow_batch_32=not args.skip_batch_32)
    except MissingCredentialError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    markdown = render_gemini_spike_markdown(report)
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(markdown, encoding="utf-8")

    print(json.dumps(report.to_dict(), indent=2))
    return 0 if report.availability_status == "VERIFIED" else 1


if __name__ == "__main__":
    raise SystemExit(main())
