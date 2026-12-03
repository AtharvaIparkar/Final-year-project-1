import asyncio
from collections.abc import Awaitable, Callable, Mapping, Sequence
import json
import math
import random
import re
from typing import Any, Protocol

import httpx

from app.core.config import Settings
from app.core.logging import redact_secrets
from app.schemas.embeddings import EmbeddingInputType, EmbeddingResponse, EmbeddingServiceError

MAX_GEMINI_BATCH_SIZE = 16
MAX_BACKOFF_CAP_SECONDS = 15.0
_KEY_QUERY_RE = re.compile(r"(?i)([?&]key=)([^&\s\"']+)")
_ZERO_LIMIT_RE = re.compile(r'(?i)(?:\blimit:\s*0\b|"quota_limit_value"\s*:\s*"0")')
_RETRY_DELAY_RE = re.compile(r"(?i)(?:please\s+retry\s+in|retryDelay[\"'\s:]+)(\d+(?:\.\d+)?)\s*s")


def _redact_gemini_text(text: str, api_key: str) -> str:
    sanitized = text
    if api_key.strip():
        sanitized = sanitized.replace(api_key.strip(), "[REDACTED]")
    sanitized = _KEY_QUERY_RE.sub(r"\1[REDACTED]", sanitized)
    return redact_secrets(sanitized)


def _extract_retry_delay_seconds(response: httpx.Response) -> float | None:
    retry_after = response.headers.get("retry-after")
    if retry_after:
        try:
            parsed = float(retry_after.strip())
            if parsed > 0:
                return min(parsed, MAX_BACKOFF_CAP_SECONDS)
        except ValueError:
            pass
    match = _RETRY_DELAY_RE.search(response.text)
    if match:
        try:
            parsed = float(match.group(1))
            if parsed > 0:
                return min(parsed, MAX_BACKOFF_CAP_SECONDS)
        except ValueError:
            pass
    return None


def _validate_and_l2_normalize_vector(raw_values: Any, expected_dim: int) -> list[float]:
    """Validate 1D finite float vector of exact expected_dim, then apply unit L2 normalization."""
    if not isinstance(raw_values, list) or len(raw_values) == 0:
        raise EmbeddingServiceError(
            status_code=502,
            code="INVALID_PROVIDER_RESPONSE",
            message="Gemini response contained empty or non-list embedding values",
        )
    if isinstance(raw_values[0], list):
        raise EmbeddingServiceError(
            status_code=502,
            code="INVALID_PROVIDER_RESPONSE",
            message="Gemini response contained nested multi-dimensional tensor instead of 1D vector",
        )
    if len(raw_values) != expected_dim:
        raise EmbeddingServiceError(
            status_code=422,
            code="EMBEDDING_DIMENSION_MISMATCH",
            message=f"Expected embedding dimension {expected_dim}, got {len(raw_values)}",
            details={"expected_dim": expected_dim, "received_dim": len(raw_values)},
        )

    cleaned: list[float] = []
    sq_sum = 0.0
    for idx, val in enumerate(raw_values):
        if isinstance(val, bool) or not isinstance(val, (int, float)):
            raise EmbeddingServiceError(
                status_code=502,
                code="INVALID_PROVIDER_RESPONSE",
                message=f"Gemini vector contains non-numeric element at index {idx}",
            )
        num = float(val)
        if not math.isfinite(num):
            raise EmbeddingServiceError(
                status_code=502,
                code="INVALID_PROVIDER_RESPONSE",
                message=f"Gemini vector contains non-finite float at index {idx}",
            )
        cleaned.append(num)
        sq_sum += num * num

    norm = math.sqrt(sq_sum)
    if norm <= 1e-12:
        raise EmbeddingServiceError(
            status_code=502,
            code="INVALID_PROVIDER_RESPONSE",
            message="Gemini vector has zero or near-zero L2 norm and cannot be unit-normalized",
        )

    return [value / norm for value in cleaned]


def _classify_gemini_http_error(
    response: httpx.Response,
    api_key: str,
) -> tuple[EmbeddingServiceError, bool]:
    status = response.status_code
    rpc_status = ""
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
        if src.get("message") is not None:
            msg = str(src.get("message")).strip()
        if src.get("details") is not None:
            details_text = json.dumps(src.get("details"), ensure_ascii=True)

    summary = _redact_gemini_text(msg or response.text[:240], api_key)
    combined_lower = f"{rpc_status} {summary} {_redact_gemini_text(details_text, api_key)}".lower()

    if (
        status in (401, 403)
        or rpc_status in ("UNAUTHENTICATED", "PERMISSION_DENIED")
        or "api_key_invalid" in combined_lower
        or "api key not valid" in combined_lower
    ):
        return (
            EmbeddingServiceError(
                status_code=500,
                code="PROVIDER_CONFIG_ERROR",
                message="Gemini API key or authentication configuration was rejected",
                details={"upstream_status": status},
            ),
            False,
        )

    if status == 402:
        return (
            EmbeddingServiceError(
                status_code=402,
                code="PROVIDER_QUOTA_EXCEEDED",
                message=f"Gemini account quota or billing limit blocked embedding request: {summary}",
                details={"upstream_status": status},
            ),
            False,
        )

    if status == 429 or rpc_status == "RESOURCE_EXHAUSTED":
        is_quota_exhausted = bool(_ZERO_LIMIT_RE.search(combined_lower)) or any(
            marker in combined_lower
            for marker in (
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
        if is_quota_exhausted:
            return (
                EmbeddingServiceError(
                    status_code=402,
                    code="PROVIDER_QUOTA_EXCEEDED",
                    message=f"Gemini quota exhausted without retryable window: {summary}",
                    details={"upstream_status": status},
                ),
                False,
            )
        return (
            EmbeddingServiceError(
                status_code=429,
                code="PROVIDER_RATE_LIMITED",
                message=f"Gemini rate limit exceeded after bounded retries: {summary}",
                details={"upstream_status": status},
            ),
            True,
        )

    if status == 404 or rpc_status == "NOT_FOUND":
        return (
            EmbeddingServiceError(
                status_code=502,
                code="PROVIDER_MODEL_UNAVAILABLE",
                message=f"Configured Gemini embedding model or endpoint was not found: {summary}",
                details={"upstream_status": status},
            ),
            False,
        )

    if status >= 500 or rpc_status in ("UNAVAILABLE", "INTERNAL", "DEADLINE_EXCEEDED"):
        return (
            EmbeddingServiceError(
                status_code=503,
                code="PROVIDER_UNAVAILABLE",
                message=f"Gemini embedding service is temporarily unavailable: {summary}",
                details={"upstream_status": status},
            ),
            True,
        )

    return (
        EmbeddingServiceError(
            status_code=502,
            code="INVALID_PROVIDER_RESPONSE",
            message=f"Gemini returned unexpected HTTP {status}: {summary}",
            details={"upstream_status": status},
        ),
        False,
    )


class EmbeddingClient(Protocol):
    """Protocol for hosted embedding clients."""

    async def embed_texts(
        self,
        texts: Sequence[str],
        *,
        input_type: EmbeddingInputType,
        request_id: str | None = None,
    ) -> EmbeddingResponse: ...


class GeminiEmbeddingAdapter:
    """Hosted Google Gemini gemini-embedding-001 client obeying DECISION-015."""

    def __init__(
        self,
        settings: Settings,
        *,
        http_client: httpx.AsyncClient | None = None,
        sleep_fn: Callable[[float], Awaitable[None]] = asyncio.sleep,
        jitter_fn: Callable[[float, float], float] = random.uniform,
    ) -> None:
        if settings.allow_paid_fallback:
            raise EmbeddingServiceError(
                status_code=500,
                code="PROVIDER_CONFIG_ERROR",
                message="ALLOW_PAID_FALLBACK must remain false",
            )
        self.settings = settings
        self.batch_size = min(settings.embedding_batch_size, MAX_GEMINI_BATCH_SIZE)
        self.max_retries = min(settings.embedding_max_retries, 3)
        self._http_client = http_client
        self._sleep_fn = sleep_fn
        self._jitter_fn = jitter_fn

    def _require_api_key(self) -> str:
        raw = self.settings.gemini_api_key
        if raw is None or not raw.get_secret_value().strip():
            raise EmbeddingServiceError(
                status_code=500,
                code="PROVIDER_CONFIG_ERROR",
                message="GEMINI_API_KEY is missing or blank; zero outbound requests were sent",
            )
        return raw.get_secret_value().strip()

    async def _post_with_retry(
        self,
        url: str,
        payload: dict[str, Any],
        *,
        api_key: str,
        request_id: str | None,
    ) -> Mapping[str, Any]:
        headers: dict[str, str] = {
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
        }
        if request_id:
            headers["X-Request-Id"] = request_id

        last_error: EmbeddingServiceError | None = None
        for attempt in range(self.max_retries + 1):
            try:
                if self._http_client is not None:
                    response = await self._http_client.post(
                        url,
                        json=payload,
                        headers=headers,
                        timeout=self.settings.embedding_timeout_seconds,
                    )
                else:
                    async with httpx.AsyncClient(
                        timeout=self.settings.embedding_timeout_seconds,
                    ) as client:
                        response = await client.post(url, json=payload, headers=headers)
            except (httpx.TimeoutException, httpx.RequestError):
                last_error = EmbeddingServiceError(
                    status_code=503,
                    code="PROVIDER_UNAVAILABLE",
                    message="Network error or timeout while calling hosted Gemini embeddings",
                )
                if attempt >= self.max_retries:
                    raise last_error
                backoff = min(0.5 * (2**attempt) + self._jitter_fn(0.0, 0.25), MAX_BACKOFF_CAP_SECONDS)
                await self._sleep_fn(backoff)
                continue

            if response.status_code == 200:
                try:
                    data = response.json()
                except ValueError as exc:
                    raise EmbeddingServiceError(
                        status_code=502,
                        code="INVALID_PROVIDER_RESPONSE",
                        message="Gemini returned non-JSON payload on HTTP 200",
                    ) from exc
                if not isinstance(data, Mapping):
                    raise EmbeddingServiceError(
                        status_code=502,
                        code="INVALID_PROVIDER_RESPONSE",
                        message="Gemini JSON payload must be an object",
                    )
                return data

            mapped_err, retryable = _classify_gemini_http_error(response, api_key)
            if not retryable or attempt >= self.max_retries:
                raise mapped_err

            retry_delay = _extract_retry_delay_seconds(response)
            if retry_delay is None:
                retry_delay = min(
                    0.5 * (2**attempt) + self._jitter_fn(0.0, 0.25),
                    MAX_BACKOFF_CAP_SECONDS,
                )
            await self._sleep_fn(retry_delay)
            last_error = mapped_err

        assert last_error is not None
        raise last_error

    async def _embed_single_query(
        self,
        text: str,
        *,
        api_key: str,
        task_type: str,
        request_id: str | None,
    ) -> list[float]:
        model_resource = f"models/{self.settings.embedding_model}"
        url = f"{self.settings.gemini_api_base_url}/{model_resource}:embedContent"
        payload = {
            "model": model_resource,
            "content": {"parts": [{"text": text}]},
            "taskType": task_type,
            "outputDimensionality": self.settings.embedding_dim,
        }
        data = await self._post_with_retry(url, payload, api_key=api_key, request_id=request_id)
        emb = data.get("embedding")
        if not isinstance(emb, Mapping):
            raise EmbeddingServiceError(
                status_code=502,
                code="INVALID_PROVIDER_RESPONSE",
                message="Gemini :embedContent response missing 'embedding' object",
            )
        return _validate_and_l2_normalize_vector(emb.get("values"), self.settings.embedding_dim)

    async def _embed_document_batch(
        self,
        batch_texts: Sequence[str],
        *,
        api_key: str,
        request_id: str | None,
    ) -> list[list[float]]:
        model_resource = f"models/{self.settings.embedding_model}"
        url = f"{self.settings.gemini_api_base_url}/{model_resource}:batchEmbedContents"
        payload = {
            "requests": [
                {
                    "model": model_resource,
                    "content": {"parts": [{"text": text}]},
                    "taskType": "RETRIEVAL_DOCUMENT",
                    "outputDimensionality": self.settings.embedding_dim,
                }
                for text in batch_texts
            ]
        }
        data = await self._post_with_retry(url, payload, api_key=api_key, request_id=request_id)
        embeddings = data.get("embeddings")
        if not isinstance(embeddings, list) or len(embeddings) != len(batch_texts):
            raise EmbeddingServiceError(
                status_code=502,
                code="INVALID_PROVIDER_RESPONSE",
                message=(
                    f"Gemini :batchEmbedContents expected {len(batch_texts)} vectors, "
                    f"got {len(embeddings) if isinstance(embeddings, list) else 'invalid'}"
                ),
            )
        normalized_vectors: list[list[float]] = []
        for idx, item in enumerate(embeddings):
            if not isinstance(item, Mapping):
                raise EmbeddingServiceError(
                    status_code=502,
                    code="INVALID_PROVIDER_RESPONSE",
                    message=f"Gemini :batchEmbedContents item[{idx}] is not an object",
                )
            normalized_vectors.append(
                _validate_and_l2_normalize_vector(item.get("values"), self.settings.embedding_dim)
            )
        return normalized_vectors

    async def embed_texts(
        self,
        texts: Sequence[str],
        *,
        input_type: EmbeddingInputType,
        request_id: str | None = None,
    ) -> EmbeddingResponse:
        if not texts:
            raise EmbeddingServiceError(
                status_code=422,
                code="INVALID_PROVIDER_RESPONSE",
                message="texts must contain at least one non-empty string",
            )

        # Fail fast before making any outbound HTTP requests if GEMINI_API_KEY is absent.
        api_key = self._require_api_key()
        task_type = "RETRIEVAL_DOCUMENT" if input_type == "passage" else "RETRIEVAL_QUERY"
        vectors: list[list[float]] = []

        if input_type == "query":
            for query_text in texts:
                vectors.append(
                    await self._embed_single_query(
                        query_text,
                        api_key=api_key,
                        task_type="RETRIEVAL_QUERY",
                        request_id=request_id,
                    )
                )
        else:
            for offset in range(0, len(texts), self.batch_size):
                batch = texts[offset : offset + self.batch_size]
                batch_vectors = await self._embed_document_batch(
                    batch,
                    api_key=api_key,
                    request_id=request_id,
                )
                vectors.extend(batch_vectors)

        return EmbeddingResponse(
            provider="gemini",
            model=self.settings.embedding_model,
            model_version=self.settings.embedding_model_version,
            dimensions=self.settings.embedding_dim,
            task_type=task_type,
            normalized_by="adapter_l2",
            vectors=vectors,
        )
