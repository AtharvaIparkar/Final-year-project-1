from collections.abc import Sequence
from difflib import SequenceMatcher
import re

from app.schemas.qa import (
    RawLlmCitation,
    RetrievedChunkContext,
    VerificationStatus,
    VerifiedCitationRecord,
)

_WHITESPACE_RE = re.compile(r"\s+")
_PUNCT_EDGE_RE = re.compile(r"^[\"'`.,;:!?()\[\]]+|[\"'`.,;:!?()\[\]]+$")
_INLINE_CHUNK_RE = re.compile(r"\[chunk:([A-Za-z0-9_-]+)\]")
_INSUFFICIENT_EVIDENCE_MARKERS = (
    "insufficient evidence",
    "not contain enough information",
    "no relevant information in the provided",
    "cannot be determined from the provided",
    "not mentioned in the provided",
    "do not contain",
)


def normalize_for_alignment(text: str) -> str:
    """Normalize punctuation, quotes, and whitespace for deterministic quote alignment."""
    normalized = (
        text.replace("\u201c", '"')
        .replace("\u201d", '"')
        .replace("\u2018", "'")
        .replace("\u2019", "'")
        .replace("\u2013", "-")
        .replace("\u2014", "-")
        .lower()
        .strip()
    )
    normalized = _WHITESPACE_RE.sub(" ", normalized)
    return _PUNCT_EDGE_RE.sub("", normalized).strip()


def compute_quote_alignment(quote: str, chunk_content: str) -> tuple[bool, float, str]:
    """Verify whether quoted_text matches a passage span via exact or fuzzy token alignment."""
    norm_quote = normalize_for_alignment(quote)
    norm_chunk = normalize_for_alignment(chunk_content)

    if not norm_quote:
        return False, 0.0, "EMPTY_QUOTE"

    if norm_quote in norm_chunk:
        return True, 1.0, "EXACT_SUBSTRING"

    quote_tokens = [tok.strip(".,;:!?\"'()") for tok in norm_quote.split() if tok.strip(".,;:!?\"'()")]
    chunk_tokens = [tok.strip(".,;:!?\"'()") for tok in norm_chunk.split() if tok.strip(".,;:!?\"'()")]

    if not quote_tokens or not chunk_tokens:
        return False, 0.0, "QUOTE_MISMATCH"

    # Sliding window comparison sized around the quote length prevents large chunks from diluting ratio.
    window_len = min(len(chunk_tokens), max(len(quote_tokens) + 4, len(quote_tokens)))
    best_ratio = 0.0
    for start in range(0, max(1, len(chunk_tokens) - window_len + 1)):
        window_str = " ".join(chunk_tokens[start : start + window_len])
        ratio = SequenceMatcher(None, " ".join(quote_tokens), window_str).ratio()
        if ratio > best_ratio:
            best_ratio = ratio
        if best_ratio >= 0.95:
            break

    quote_token_set = set(quote_tokens)
    chunk_token_set = set(chunk_tokens)
    token_overlap = len(quote_token_set & chunk_token_set) / len(quote_token_set)

    if best_ratio >= 0.78:
        return True, round(best_ratio, 4), "FUZZY_MATCH"
    if len(quote_tokens) >= 4 and token_overlap >= 0.85 and best_ratio >= 0.65:
        return True, round(max(best_ratio, token_overlap * 0.9), 4), "TOKEN_ALIGNMENT"

    return False, round(best_ratio, 4), "QUOTE_MISMATCH"


def verify_qa_citations(
    answer: str,
    raw_citations: Sequence[RawLlmCitation],
    chunks: Sequence[RetrievedChunkContext],
) -> tuple[list[VerifiedCitationRecord], VerificationStatus, bool]:
    """Deterministically verify all cited chunk IDs and quoted spans against retrieved evidence."""
    chunk_by_id = {chunk.chunk_id: chunk for chunk in chunks}
    verified_records: list[VerifiedCitationRecord] = []
    seen_pairs: set[tuple[str, str]] = set()

    for raw in raw_citations:
        dedup_key = (raw.chunk_id.strip(), raw.quoted_text.strip())
        if dedup_key in seen_pairs:
            continue
        seen_pairs.add(dedup_key)

        chunk = chunk_by_id.get(raw.chunk_id.strip())
        if chunk is None:
            verified_records.append(
                VerifiedCitationRecord(
                    chunk_id=raw.chunk_id.strip(),
                    judgment_id=None,
                    quoted_text=raw.quoted_text,
                    claim=raw.claim,
                    verified=False,
                    verification_reason="UNKNOWN_CHUNK_ID",
                    similarity_score=0.0,
                )
            )
            continue

        is_aligned, similarity, reason = compute_quote_alignment(raw.quoted_text, chunk.content)
        verified_records.append(
            VerifiedCitationRecord(
                chunk_id=chunk.chunk_id,
                judgment_id=chunk.judgment_id,
                quoted_text=raw.quoted_text,
                claim=raw.claim,
                verified=is_aligned,
                verification_reason=reason,
                similarity_score=similarity,
                page_start=chunk.page_start,
                page_end=chunk.page_end,
                paragraph_start=chunk.paragraph_start,
                paragraph_end=chunk.paragraph_end,
            )
        )

    # Reject inline [chunk:<id>] references inside answer text that point outside retrieved chunks.
    inline_unknown_found = False
    for match in _INLINE_CHUNK_RE.finditer(answer):
        cited_id = match.group(1).strip()
        if cited_id not in chunk_by_id:
            inline_unknown_found = True
            if not any(rec.chunk_id == cited_id and not rec.verified for rec in verified_records):
                verified_records.append(
                    VerifiedCitationRecord(
                        chunk_id=cited_id,
                        judgment_id=None,
                        quoted_text="",
                        claim="Inline chunk reference in answer text",
                        verified=False,
                        verification_reason="UNKNOWN_CHUNK_ID",
                        similarity_score=0.0,
                    )
                )

    verified_count = sum(1 for item in verified_records if item.verified)
    unverified_count = sum(1 for item in verified_records if not item.verified)
    has_unverified = unverified_count > 0 or inline_unknown_found

    if len(verified_records) == 0:
        lower_answer = answer.lower()
        is_explicit_abstention = any(marker in lower_answer for marker in _INSUFFICIENT_EVIDENCE_MARKERS)
        if is_explicit_abstention:
            return [], "NO_CITATIONS", False
        return [], "UNVERIFIED", True

    if unverified_count == 0 and verified_count > 0:
        return verified_records, "VERIFIED", False
    if verified_count > 0 and has_unverified:
        return verified_records, "PARTIAL", True
    return verified_records, "UNVERIFIED", True
