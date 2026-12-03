from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
import math
import re

from app.schemas.ingestion import LegalChunkRecord, PageExtractionRecord

DEFAULT_TARGET_CHUNK_CHARS = 1400
DEFAULT_MAX_CHUNK_CHARS = 1800

_PAGE_NUMBER_LINE_RE = re.compile(
    r"^\s*(?:[-–—]?\s*\d{1,4}\s*[-–—]?|page\s+\d{1,4}(?:\s+of\s+\d{1,4})?)\s*$",
    re.IGNORECASE,
)
_SECTION_HEADING_RE = re.compile(
    r"^(?:[IVXLC]+\.\s+)?(?:JUDGMENT|ORDER|BACKGROUND|FACTS|ISSUES?(?:\s+FOR\s+CONSIDERATION)?|"
    r"SUBMISSIONS?|ARGUMENTS?|ANALYSIS|DISCUSSION|REASONING|FINDINGS?|CONCLUSION|HELD|"
    r"OPERATIVE\s+PORTION)\b[:\s-]*$",
    re.IGNORECASE,
)
_NUMBERED_HEADING_RE = re.compile(r"^[A-Z][A-Z\s]{3,48}$")
_PARAGRAPH_MARKER_RE = re.compile(r"^(?:\[(\d{1,4})\]|\((\d{1,4})\)|(\d{1,4})\.)\s+")
_SENTENCE_BOUNDARY_RE = re.compile(r"(?<=[.!?])\s+")


@dataclass(frozen=True)
class _ParsedParagraph:
    text: str
    section_label: str | None
    paragraph_number: int | None
    page_number: int


@dataclass
class _MappedParagraph:
    text: str
    section_label: str | None
    paragraph_number: int | None
    page_number: int
    char_start: int
    char_end: int


def _detect_recurring_edge_lines(pages: Sequence[PageExtractionRecord]) -> set[str]:
    if len(pages) < 3:
        return set()
    edge_counts: Counter[str] = Counter()
    for page in pages:
        non_empty = [line.strip() for line in page.text.splitlines() if line.strip()]
        if not non_empty:
            continue
        candidates = {non_empty[0]}
        if len(non_empty) > 1:
            candidates.add(non_empty[-1])
        for line in candidates:
            if len(line) <= 100:
                edge_counts[line] += 1
    threshold = max(3, math.ceil(len(pages) * 0.6))
    return {line for line, count in edge_counts.items() if count >= threshold}


def _strip_noise_lines(page: PageExtractionRecord, recurring_edges: set[str]) -> str:
    kept: list[str] = []
    for raw_line in page.text.splitlines():
        stripped = raw_line.strip()
        if not stripped:
            kept.append("")
            continue
        if _PAGE_NUMBER_LINE_RE.fullmatch(stripped):
            continue
        if stripped in recurring_edges:
            continue
        kept.append(stripped)
    return "\n".join(kept).strip()


def _extract_paragraph_marker(block: str) -> int | None:
    match = _PARAGRAPH_MARKER_RE.match(block)
    if not match:
        return None
    for group in match.groups():
        if group is not None:
            return int(group)
    return None


def _is_section_heading(block: str) -> bool:
    if len(block) > 90 or "\n" in block:
        return False
    if _PARAGRAPH_MARKER_RE.match(block):
        return False
    if _SECTION_HEADING_RE.fullmatch(block):
        return True
    if _NUMBERED_HEADING_RE.fullmatch(block) and any(ch.isalpha() for ch in block):
        return True
    return False


def _split_page_into_paragraphs(
    cleaned_text: str,
    page_number: int,
    initial_section: str | None,
) -> tuple[list[_ParsedParagraph], str | None]:
    current_section = initial_section
    paragraphs: list[_ParsedParagraph] = []

    raw_blocks = re.split(r"\n\s*\n+", cleaned_text)
    expanded_blocks: list[str] = []
    for block in raw_blocks:
        # Also break at lines starting with a fresh numbered paragraph marker inside a single page.
        sub_lines: list[str] = []
        for line in block.splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            if (_PARAGRAPH_MARKER_RE.match(stripped) or _is_section_heading(stripped)) and sub_lines:
                expanded_blocks.append(" ".join(sub_lines).strip())
                sub_lines = [stripped]
            else:
                sub_lines.append(stripped)
        if sub_lines:
            expanded_blocks.append(" ".join(sub_lines).strip())

    for block in expanded_blocks:
        if not block:
            continue
        if _is_section_heading(block):
            current_section = block.rstrip(":").strip()
        para_num = _extract_paragraph_marker(block)
        paragraphs.append(
            _ParsedParagraph(
                text=block,
                section_label=current_section,
                paragraph_number=para_num,
                page_number=page_number,
            )
        )

    return paragraphs, current_section


def _split_oversized_paragraph(
    para: _MappedParagraph,
    *,
    max_chars: int,
) -> list[tuple[str, int, int]]:
    sentences = [s for s in _SENTENCE_BOUNDARY_RE.split(para.text) if s]
    segments: list[tuple[str, int, int]] = []
    cursor = para.char_start

    current_parts: list[str] = []
    seg_start = para.char_start

    def flush_current(end_offset: int) -> None:
        if current_parts:
            text_val = " ".join(current_parts)
            segments.append((text_val, seg_start, end_offset))
            current_parts.clear()

    for sentence in sentences:
        idx = para.text.find(sentence, cursor - para.char_start)
        if idx == -1:
            idx = cursor - para.char_start
        sent_start = para.char_start + idx
        sent_end = sent_start + len(sentence)
        cursor = sent_end

        if len(sentence) > max_chars:
            if current_parts:
                flush_current(sent_start)
            word_cursor = sent_start
            chunk_words: list[str] = []
            word_seg_start = sent_start
            for word in sentence.split():
                w_idx = para.text.find(word, word_cursor - para.char_start)
                if w_idx == -1:
                    w_idx = word_cursor - para.char_start
                w_start = para.char_start + w_idx
                w_end = w_start + len(word)
                word_cursor = w_end

                projected = sum(len(w) for w in chunk_words) + len(chunk_words) + len(word)
                if chunk_words and projected > max_chars:
                    segments.append((" ".join(chunk_words), word_seg_start, w_start))
                    chunk_words = [word]
                    word_seg_start = w_start
                else:
                    if not chunk_words:
                        word_seg_start = w_start
                    chunk_words.append(word)
            if chunk_words:
                segments.append((" ".join(chunk_words), word_seg_start, sent_end))
            seg_start = sent_end
            continue

        projected_len = (
            sum(len(p) for p in current_parts) + len(current_parts) + len(sentence)
        )
        if current_parts and projected_len > max_chars:
            flush_current(sent_start)
            seg_start = sent_start
            current_parts.append(sentence)
        else:
            if not current_parts:
                seg_start = sent_start
            current_parts.append(sentence)

    if current_parts:
        flush_current(para.char_end)

    return segments


def _estimate_tokens(text: str) -> int:
    # Conservative legal-text estimate (~3 chars per token) safely below 2048 ceiling.
    return max(1, math.ceil(len(text) / 3))


def chunk_judgment_pages(
    pages: Sequence[PageExtractionRecord],
    *,
    target_chars: int = DEFAULT_TARGET_CHUNK_CHARS,
    max_chars: int = DEFAULT_MAX_CHUNK_CHARS,
) -> list[LegalChunkRecord]:
    """Chunk extracted judgment pages into paragraph-, section-, and page-preserving chunks."""
    if not pages:
        return []
    if target_chars <= 0 or max_chars < target_chars:
        raise ValueError("max_chars must be >= target_chars > 0")

    recurring_edges = _detect_recurring_edge_lines(pages)
    parsed_paragraphs: list[_ParsedParagraph] = []
    active_section: str | None = None

    for page in pages:
        cleaned = _strip_noise_lines(page, recurring_edges)
        if not cleaned:
            continue
        page_paras, active_section = _split_page_into_paragraphs(
            cleaned,
            page.page_number,
            active_section,
        )
        parsed_paragraphs.extend(page_paras)

    if not parsed_paragraphs:
        return []

    mapped_paragraphs: list[_MappedParagraph] = []
    offset = 0
    for idx, para in enumerate(parsed_paragraphs):
        if idx > 0:
            offset += 2  # "\n\n" separator in reconstructed document text
        start = offset
        end = start + len(para.text)
        mapped_paragraphs.append(
            _MappedParagraph(
                text=para.text,
                section_label=para.section_label,
                paragraph_number=para.paragraph_number,
                page_number=para.page_number,
                char_start=start,
                char_end=end,
            )
        )
        offset = end

    chunks: list[LegalChunkRecord] = []
    window: list[_MappedParagraph] = []

    def emit_window(items: list[_MappedParagraph]) -> None:
        if not items:
            return
        content = "\n\n".join(item.text for item in items)
        para_nums = [item.paragraph_number for item in items if item.paragraph_number is not None]
        section_label = items[0].section_label or items[-1].section_label
        chunks.append(
            LegalChunkRecord(
                chunk_index=len(chunks),
                content=content,
                section_label=section_label,
                paragraph_start=para_nums[0] if para_nums else None,
                paragraph_end=para_nums[-1] if para_nums else None,
                page_start=items[0].page_number,
                page_end=items[-1].page_number,
                char_start=items[0].char_start,
                char_end=items[-1].char_end,
                estimated_tokens=_estimate_tokens(content),
            )
        )

    for para in mapped_paragraphs:
        if window and para.section_label != window[-1].section_label:
            emit_window(window)
            window = []

        if len(para.text) > max_chars:
            if window:
                emit_window(window)
                window = []
            for seg_text, seg_start, seg_end in _split_oversized_paragraph(para, max_chars=max_chars):
                chunks.append(
                    LegalChunkRecord(
                        chunk_index=len(chunks),
                        content=seg_text,
                        section_label=para.section_label,
                        paragraph_start=para.paragraph_number,
                        paragraph_end=para.paragraph_number,
                        page_start=para.page_number,
                        page_end=para.page_number,
                        char_start=seg_start,
                        char_end=seg_end,
                        estimated_tokens=_estimate_tokens(seg_text),
                    )
                )
            continue

        current_len = sum(len(item.text) for item in window) + max(0, (len(window) - 1) * 2)
        projected_len = current_len + (2 if window else 0) + len(para.text)
        exceeds_target = bool(window) and projected_len > target_chars
        exceeds_max = bool(window) and projected_len > max_chars

        if exceeds_max or (exceeds_target and current_len >= target_chars // 2):
            emit_window(window)
            last_para = window[-1]
            can_overlap = (
                len(window) >= 2
                and len(last_para.text) <= target_chars // 2
                and last_para.section_label == para.section_label
                and (len(last_para.text) + 2 + len(para.text)) <= max_chars
            )
            window = [last_para, para] if can_overlap else [para]
        else:
            window.append(para)

    if window:
        emit_window(window)

    return chunks
