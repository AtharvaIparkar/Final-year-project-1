from collections.abc import Sequence
from datetime import datetime
import re

from app.schemas.ingestion import (
    LegalMetadataRecord,
    MetadataConfidenceField,
    PageExtractionRecord,
    PartiesRecord,
)

_SC_RE = re.compile(
    r"(?i)\b(?:IN\s+THE\s+)?SUPREME\s+COURT\s+OF\s+INDIA\b"
)
_HC_RE = re.compile(
    r"(?im)^[^\n]*\b(?:IN\s+THE\s+)?(HIGH\s+COURT\s+(?:OF\s+(?:JUDICATURE\s+AT\s+)?[A-Za-z\s,&.-]+?))\s*(?:\n|$)"
)

_NEUTRAL_CITATION_PATTERNS: tuple[tuple[re.Pattern[str], float], ...] = (
    (re.compile(r"\b((?:19|20)\d{2}\s+INSC\s+\d+)\b"), 0.98),
    (re.compile(r"\b((?:19|20)\d{2}:[A-Z]{2,8}(?:-[A-Z]{2,8})?:\d+)\b"), 0.97),
    (re.compile(r"\b(AIR\s+(?:19|20)\d{2}\s+(?:SC|[A-Z]{2,6})\s+\d+)\b"), 0.95),
    (re.compile(r"(\((?:19|20)\d{2}\)\s*\d+\s+SCC\s+\d+)"), 0.95),
    (re.compile(r"\b((?:19|20)\d{2}\s+SCC\s+OnLine\s+[A-Za-z]{2,8}\s+\d+)\b"), 0.93),
)

_CASE_NUMBER_RE = re.compile(
    r"(?i)\b((?:Civil|Criminal|Writ|Special\s+Leave|Transfer|Contempt|Review|Curative|Arbitration)"
    r"(?:\s+(?:Appeal|Petition|Application|Misc\.?|Reference))"
    r"(?:\s*\([^)\n]{1,12}\))?"
    r"\s*(?:Nos?\.?|No\.?)\s*[A-Za-z0-9./-]{1,24}(?:\s+(?:of|\/)\s*(?:19|20)\d{2})?)"
)
_SLP_SHORT_RE = re.compile(
    r"(?i)\b(S\.?L\.?P\.?\s*\([^)\n]{1,12}\)\s*(?:Nos?\.?|No\.?)\s*[A-Za-z0-9./-]{1,24}(?:\s+(?:of|\/)\s*(?:19|20)\d{2})?)"
)

_DATE_LINE_RE = re.compile(
    r"(?im)(?:Decided\s+on|Date\s+of\s+Judgment|Date\s+of\s+Decision|Pronounced\s+on|Dated)\s*[:\-–]?\s*"
    r"([A-Za-z0-9,./\-\s]{6,32})"
)
_MONTH_DATE_RE = re.compile(
    r"(?i)\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:day\s+of\s+)?([A-Za-z]{3,9}),?\s+((?:19|20)\d{2})\b"
)
_US_MONTH_DATE_RE = re.compile(r"(?i)\b([A-Za-z]{3,9})\s+(\d{1,2}),?\s+((?:19|20)\d{2})\b")
_NUMERIC_DATE_RE = re.compile(r"\b(\d{1,2})[./-](\d{1,2})[./-]((?:19|20)\d{2})\b")
_ISO_DATE_RE = re.compile(r"\b((?:19|20)\d{2})-(\d{2})-(\d{2})\b")

_CORAM_BLOCK_RE = re.compile(
    r"(?is)(?:CORAM|BENCH)\s*[:\-]\s*(.+?)(?=\n\s*\n|JUDGMENT|ORDER|Dated|Decided|1\.\s|$)"
)
_JUDGE_NAME_RE = re.compile(
    r"(?i)(?:HON'?BLE\s+)?(?:MR\.|MS\.|MRS\.|DR\.)?\s*JUSTICE\s+([A-Z][A-Za-z.\s]{1,50}?)(?=,|\n|;|\band\b|\bJJ?\.?\b|$)"
)

_MULTILINE_PARTIES_RE = re.compile(
    r"(?ims)^([A-Z][A-Za-z0-9.,&'()\-\s]{2,90}?)\s*(?:\.\.\.\s*(?:Appellant|Petitioner|Applicant)s?\b[^\n]*)?"
    r"\s*\n\s*(?:versus|vs\.?|v\.)\s*\n\s*"
    r"([A-Z][A-Za-z0-9.,&'()\-\s]{2,90}?)\s*(?:\.\.\.\s*(?:Respondent|Opposite\s+Party|Defendant)s?\b[^\n]*)?(?:\n|$)"
)
_INLINE_PARTIES_RE = re.compile(
    r"(?m)^\s*([A-Z][A-Za-z0-9.,&'()\-\s]{2,70}?)\s+(?:v\.|vs\.?|versus)\s+([A-Z][A-Za-z0-9.,&'()\-\s]{2,70}?)\s*$"
)

_STATUTE_SECTION_RE = re.compile(
    r"(?i)\b(Section(?:s)?\s+\d+[A-Z]?(?:\(\d+\))*(?:\s*(?:,|&|and|read\s+with)\s*(?:Section\s+)?\d+[A-Z]?(?:\(\d+\))*)*"
    r"\s+(?:of\s+(?:the\s+)?)?"
    r"(?:I\.?P\.?C\.?|Indian Penal Code(?:,\s*1860)?|Cr\.?P\.?C\.?|Code of Criminal Procedure(?:,\s*1973)?|"
    r"C\.?P\.?C\.?|Code of Civil Procedure(?:,\s*1908)?|B\.?N\.?S\.?|Bharatiya Nyaya Sanhita(?:,\s*2023)?|"
    r"B\.?N\.?S\.?S\.?|Bharatiya Nagarik Suraksha Sanhita(?:,\s*2023)?|B\.?S\.?A\.?|Bharatiya Sakshya Adhiniyam(?:,\s*2023)?|"
    r"Indian Evidence Act(?:,\s*1872)?|Evidence Act|N\.?I\.?\s*Act|Negotiable Instruments Act|"
    r"Arbitration and Conciliation Act(?:,\s*1996)?|Companies Act(?:,\s*\d{4})?|Indian Contract Act(?:,\s*1872)?|"
    r"NDPS Act|UAPA|POCSO Act|Income Tax Act|Constitution of India))\b"
)
_ARTICLE_RE = re.compile(
    r"(?i)\b(Article(?:s)?\s+\d+[A-Z]?(?:\(\d+\))*(?:\s+of\s+(?:the\s+)?Constitution(?:\s+of\s+India)?)?)\b"
)

_MONTH_FORMATS = ("%d %B %Y", "%d %b %Y")


def _clean_whitespace(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip(" .,:;-")


def _parse_indian_date(raw_fragment: str) -> str | None:
    cleaned = re.sub(r"\s+", " ", raw_fragment).strip()

    iso_match = _ISO_DATE_RE.search(cleaned)
    if iso_match:
        try:
            dt = datetime.strptime(iso_match.group(0), "%Y-%m-%d")
            return dt.strftime("%Y-%m-%d")
        except ValueError:
            return None

    month_match = _MONTH_DATE_RE.search(cleaned)
    if month_match:
        day, month, year = month_match.groups()
        candidate = f"{int(day)} {month} {year}"
        for fmt in _MONTH_FORMATS:
            try:
                return datetime.strptime(candidate, fmt).strftime("%Y-%m-%d")
            except ValueError:
                continue

    us_match = _US_MONTH_DATE_RE.search(cleaned)
    if us_match:
        month, day, year = us_match.groups()
        candidate = f"{int(day)} {month} {year}"
        for fmt in _MONTH_FORMATS:
            try:
                return datetime.strptime(candidate, fmt).strftime("%Y-%m-%d")
            except ValueError:
                continue

    num_match = _NUMERIC_DATE_RE.search(cleaned)
    if num_match:
        day, month, year = num_match.groups()
        try:
            return datetime(int(year), int(month), int(day)).strftime("%Y-%m-%d")
        except ValueError:
            return None

    return None


def _extract_court_name(header_text: str) -> tuple[str | None, MetadataConfidenceField]:
    if _SC_RE.search(header_text):
        return (
            "Supreme Court of India",
            MetadataConfidenceField(confidence=0.98, source="header_regex"),
        )
    hc_match = _HC_RE.search(header_text)
    if hc_match:
        raw_court = re.sub(r"\s+", " ", hc_match.group(1)).strip(" .,-")
        normalized = " ".join(
            word if word.lower() in {"of", "at", "for", "and"} else word.capitalize()
            for word in raw_court.split()
        )
        return normalized, MetadataConfidenceField(confidence=0.94, source="header_regex")
    return None, MetadataConfidenceField(confidence=0.0, source="none")


def _extract_neutral_citation(header_text: str) -> tuple[str | None, MetadataConfidenceField]:
    for pattern, conf in _NEUTRAL_CITATION_PATTERNS:
        match = pattern.search(header_text)
        if match:
            return (
                re.sub(r"\s+", " ", match.group(1)).strip(),
                MetadataConfidenceField(confidence=conf, source="header_regex"),
            )
    return None, MetadataConfidenceField(confidence=0.0, source="none")


def _extract_case_number(header_text: str) -> tuple[str | None, MetadataConfidenceField]:
    for pattern, conf in ((_CASE_NUMBER_RE, 0.92), (_SLP_SHORT_RE, 0.9)):
        match = pattern.search(header_text)
        if match:
            return (
                re.sub(r"\s+", " ", match.group(1)).strip(" ,;."),
                MetadataConfidenceField(confidence=conf, source="header_regex"),
            )
    return None, MetadataConfidenceField(confidence=0.0, source="none")


def _extract_judgment_date(header_text: str) -> tuple[str | None, MetadataConfidenceField]:
    for match in _DATE_LINE_RE.finditer(header_text):
        parsed = _parse_indian_date(match.group(1))
        if parsed:
            return parsed, MetadataConfidenceField(confidence=0.95, source="header_date_label")
    return None, MetadataConfidenceField(confidence=0.0, source="none")


def _extract_parties_and_title(
    header_text: str,
) -> tuple[str | None, PartiesRecord | None, MetadataConfidenceField, MetadataConfidenceField]:
    for pattern, conf in ((_MULTILINE_PARTIES_RE, 0.92), (_INLINE_PARTIES_RE, 0.86)):
        match = pattern.search(header_text)
        if not match:
            continue
        pet = _clean_whitespace(match.group(1))
        resp = _clean_whitespace(match.group(2))
        if len(pet) >= 2 and len(resp) >= 2:
            title = f"{pet} v. {resp}"
            return (
                title,
                PartiesRecord(petitioner=pet, respondent=resp),
                MetadataConfidenceField(confidence=conf, source="header_caption"),
                MetadataConfidenceField(confidence=conf, source="header_caption"),
            )
    none_conf = MetadataConfidenceField(confidence=0.0, source="none")
    return None, None, none_conf, none_conf


def _extract_judges(header_text: str) -> tuple[list[str], MetadataConfidenceField]:
    judges: list[str] = []
    seen: set[str] = set()

    coram_match = _CORAM_BLOCK_RE.search(header_text)
    search_scope = coram_match.group(1) if coram_match else header_text
    source = "header_coram" if coram_match else "header_regex"

    for match in _JUDGE_NAME_RE.finditer(search_scope):
        raw_name = re.sub(r"\s+", " ", match.group(1)).strip(" .,-")
        if len(raw_name) < 3:
            continue
        key = raw_name.lower()
        if key not in seen:
            seen.add(key)
            judges.append(raw_name)

    if judges:
        return judges, MetadataConfidenceField(
            confidence=0.94 if coram_match else 0.85,
            source=source,
        )
    return [], MetadataConfidenceField(confidence=0.0, source="none")


def _extract_statutes(full_text: str) -> tuple[list[str], MetadataConfidenceField]:
    statutes: list[str] = []
    seen: set[str] = set()

    for pattern in (_STATUTE_SECTION_RE, _ARTICLE_RE):
        for match in pattern.finditer(full_text):
            cleaned = re.sub(r"\s+", " ", match.group(1)).strip(" .,:;")
            key = cleaned.lower()
            if key not in seen:
                seen.add(key)
                statutes.append(cleaned)

    if statutes:
        return statutes, MetadataConfidenceField(confidence=0.9, source="full_text_regex")
    return [], MetadataConfidenceField(confidence=0.0, source="none")


def extract_legal_metadata(pages: Sequence[PageExtractionRecord]) -> LegalMetadataRecord:
    """Deterministically parse Indian SC/HC metadata with null-on-uncertainty semantics."""
    header_pages = [page.text for page in pages[:2] if page.text.strip()]
    header_text = "\n".join(header_pages)
    full_text = "\n".join(page.text for page in pages if page.text.strip())

    court_name, court_conf = _extract_court_name(header_text)
    neutral_citation, citation_conf = _extract_neutral_citation(header_text)
    case_number, case_num_conf = _extract_case_number(header_text)
    judgment_date, date_conf = _extract_judgment_date(header_text)
    case_title, parties, title_conf, parties_conf = _extract_parties_and_title(header_text)
    judges, judges_conf = _extract_judges(header_text)
    statutes, statutes_conf = _extract_statutes(full_text)

    return LegalMetadataRecord(
        case_title=case_title,
        court_name=court_name,
        case_number=case_number,
        neutral_citation=neutral_citation,
        judgment_date=judgment_date,
        judges=judges,
        parties=parties,
        statutes=statutes,
        metadata_confidence={
            "case_title": title_conf,
            "court_name": court_conf,
            "case_number": case_num_conf,
            "neutral_citation": citation_conf,
            "judgment_date": date_conf,
            "judges": judges_conf,
            "parties": parties_conf,
            "statutes": statutes_conf,
        },
    )
