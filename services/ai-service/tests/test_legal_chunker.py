import fitz
from httpx import ASGITransport, AsyncClient
import pytest

from app.core.auth import InternalPrincipal, verify_internal_token
from app.core.config import Settings
from app.main import create_app
from app.schemas.ingestion import PageExtractionRecord
from app.services.legal_chunker import chunk_judgment_pages
from app.services.legal_metadata import extract_legal_metadata

TEST_INTERNAL_TOKEN = "test-internal-token-phase2-4"


def make_settings(**overrides: object) -> Settings:
    defaults: dict[str, object] = {
        "app_env": "test",
        "ai_service_internal_token": TEST_INTERNAL_TOKEN,
        "ocr_provider": "tesseract",
        "ocr_enabled": True,
        "ocr_text_density_threshold": 50,
    }
    defaults.update(overrides)
    return Settings(**defaults)


def make_synthetic_pdf(pages_text: list[str]) -> bytes:
    doc = fitz.open()
    try:
        for page_text in pages_text:
            page = doc.new_page()
            rect = fitz.Rect(50, 50, 545, 780)
            page.insert_textbox(rect, page_text, fontsize=10.5)
        return doc.tobytes()
    finally:
        doc.close()


def test_extract_legal_metadata_parses_indian_sc_and_hc_headers() -> None:
    sc_pages = [
        PageExtractionRecord(
            page_number=1,
            method="native",
            char_count=500,
            text=(
                "IN THE SUPREME COURT OF INDIA\n"
                "2024 INSC 412\n"
                "Criminal Appeal No. 1234 of 2024\n"
                "Decided on: 15 March 2024\n"
                "CORAM: Hon'ble Mr. Justice A. B. Verma, Hon'ble Ms. Justice C. D. Nair\n\n"
                "Rameshwar Prasad ...Appellant\n"
                "versus\n"
                "State of Uttar Pradesh ...Respondent\n\n"
                "JUDGMENT\n"
                "1. The appellant challenged conviction under Section 302 read with Section 34 IPC "
                "and invoked Article 21 of the Constitution of India."
            ),
        )
    ]

    metadata = extract_legal_metadata(sc_pages)
    assert metadata.court_name == "Supreme Court of India"
    assert metadata.neutral_citation == "2024 INSC 412"
    assert metadata.case_number == "Criminal Appeal No. 1234 of 2024"
    assert metadata.judgment_date == "2024-03-15"
    assert metadata.judges == ["A. B. Verma", "C. D. Nair"]
    assert metadata.parties is not None
    assert metadata.parties.petitioner == "Rameshwar Prasad"
    assert metadata.parties.respondent == "State of Uttar Pradesh"
    assert metadata.case_title == "Rameshwar Prasad v. State of Uttar Pradesh"
    assert any("Section 302" in s for s in metadata.statutes)
    assert any("Article 21" in s for s in metadata.statutes)
    assert metadata.metadata_confidence["court_name"].confidence > 0.9
    assert metadata.metadata_confidence["judgment_date"].confidence > 0.9

    hc_pages = [
        PageExtractionRecord(
            page_number=1,
            method="native",
            char_count=300,
            text=(
                "IN THE HIGH COURT OF DELHI AT NEW DELHI\n"
                "2023:DHC:8890\n"
                "Writ Petition (C) No. 4512 of 2023\n"
                "Date of Judgment: 12.11.2023\n"
                "Asha Devi v. Union of India\n"
                "Petition filed under Section 482 Cr.P.C."
            ),
        )
    ]
    hc_meta = extract_legal_metadata(hc_pages)
    assert hc_meta.court_name is not None and "High Court" in hc_meta.court_name
    assert hc_meta.neutral_citation == "2023:DHC:8890"
    assert hc_meta.case_number == "Writ Petition (C) No. 4512 of 2023"
    assert hc_meta.judgment_date == "2023-11-12"
    assert hc_meta.case_title == "Asha Devi v. Union of India"


def test_extract_legal_metadata_returns_null_and_zero_confidence_when_absent() -> None:
    sparse_pages = [
        PageExtractionRecord(
            page_number=1,
            method="native",
            char_count=120,
            text="This synthetic excerpt contains ordinary procedural discussion without headers, dates, or parties.",
        )
    ]

    metadata = extract_legal_metadata(sparse_pages)
    assert metadata.case_title is None
    assert metadata.court_name is None
    assert metadata.case_number is None
    assert metadata.neutral_citation is None
    assert metadata.judgment_date is None
    assert metadata.parties is None
    assert metadata.judges == []
    assert metadata.statutes == []
    for key in (
        "case_title",
        "court_name",
        "case_number",
        "neutral_citation",
        "judgment_date",
        "judges",
        "parties",
        "statutes",
    ):
        assert metadata.metadata_confidence[key].confidence == 0.0
        assert metadata.metadata_confidence[key].source == "none"


def test_legal_chunker_preserves_paragraphs_sections_page_spans_and_strips_noise() -> None:
    pages = [
        PageExtractionRecord(
            page_number=1,
            method="native",
            char_count=900,
            text=(
                "SYNTHETIC REPORTER HEADER\n\n"
                "FACTS\n\n"
                "1. Synthetic narrative paragraph one discussing trial record and procedural steps "
                "taken by the Sessions Court during evidentiary examination.\n\n"
                "2. Synthetic narrative paragraph two setting out rival submissions of counsel "
                "regarding chain of custody of forensic samples.\n\n"
                "Page 1 of 3"
            ),
        ),
        PageExtractionRecord(
            page_number=2,
            method="native",
            char_count=900,
            text=(
                "SYNTHETIC REPORTER HEADER\n\n"
                "ANALYSIS\n\n"
                "3. " + ("Synthetic judicial reasoning sentence explaining burden of proof. " * 14) + "\n\n"
                "4. " + ("Further analysis addressing circumstantial links across witness testimonies. " * 12) + "\n\n"
                "Page 2 of 3"
            ),
        ),
        PageExtractionRecord(
            page_number=3,
            method="native",
            char_count=400,
            text=(
                "SYNTHETIC REPORTER HEADER\n\n"
                "HELD\n\n"
                "5. Accordingly, the synthetic appeal stands disposed of cleanly.\n\n"
                "Page 3 of 3"
            ),
        ),
    ]

    chunks = chunk_judgment_pages(pages, target_chars=700, max_chars=1200)
    assert len(chunks) >= 3
    for idx, chunk in enumerate(chunks):
        assert chunk.chunk_index == idx
        assert "SYNTHETIC REPORTER HEADER" not in chunk.content
        assert "Page 1 of 3" not in chunk.content
        assert 1 <= chunk.page_start <= chunk.page_end <= 3
        assert 0 <= chunk.char_start < chunk.char_end
        assert len(chunk.content) <= 1200
        assert chunk.estimated_tokens < 2048

    assert chunks[0].section_label == "FACTS"
    assert chunks[0].page_start == 1
    assert any(chunk.section_label == "HELD" and chunk.page_end == 3 for chunk in chunks)
    assert any(chunk.paragraph_start is not None and chunk.paragraph_end is not None for chunk in chunks)


def test_legal_chunker_deterministically_splits_oversized_single_paragraph() -> None:
    long_para = "6. " + " ".join(
        f"Synthetic sentence number {i} evaluates statutory compliance under Section 302 IPC."
        for i in range(1, 55)
    )
    pages = [PageExtractionRecord(page_number=4, method="native", char_count=len(long_para), text=long_para)]

    chunks = chunk_judgment_pages(pages, target_chars=600, max_chars=900)
    assert len(chunks) >= 4
    for chunk in chunks:
        assert len(chunk.content) <= 900
        assert chunk.page_start == 4
        assert chunk.page_end == 4
        assert chunk.paragraph_start == 6
        assert chunk.paragraph_end == 6


async def test_ingest_extract_endpoint_processes_synthetic_pdf_with_auth() -> None:
    app = create_app(make_settings())
    pdf_bytes = make_synthetic_pdf(
        [
            (
                "IN THE SUPREME COURT OF INDIA\n"
                "2024 INSC 701\n"
                "Civil Appeal No. 987 of 2024\n"
                "Decided on: 20 April 2024\n"
                "CORAM: Hon'ble Mr. Justice R. K. Sharma\n\n"
                "Meera Joshi v. State of Maharashtra\n\n"
                "JUDGMENT\n"
                "1. This synthetic appeal concerns Article 21 and Section 482 CrPC."
            ),
            (
                "HELD\n"
                "2. For the reasons recorded above, the synthetic judgment concludes on page two."
            ),
        ]
    )

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
        unauth = await client.post(
            "/internal/v1/ingest/extract",
            files={"file": ("synthetic.pdf", pdf_bytes, "application/pdf")},
        )
        ok = await client.post(
            "/internal/v1/ingest/extract",
            files={"file": ("synthetic.pdf", pdf_bytes, "application/pdf")},
            headers={"X-Internal-Token": TEST_INTERNAL_TOKEN, "X-Request-Id": "req-ingest-ext-1"},
        )

    assert unauth.status_code == 401
    assert ok.status_code == 200
    assert ok.headers.get("x-request-id") == "req-ingest-ext-1"
    body = ok.json()
    assert body["page_count"] == 2
    assert body["native_page_count"] == 2
    assert body["metadata"]["court_name"] == "Supreme Court of India"
    assert body["metadata"]["neutral_citation"] == "2024 INSC 701"
    assert body["metadata"]["judgment_date"] == "2024-04-20"
    assert len(body["chunks"]) >= 1
    assert body["chunks"][0]["page_start"] == 1

    app.dependency_overrides[verify_internal_token] = lambda: InternalPrincipal(
        service="backend",
        scopes=("internal:read",),
    )
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
        forbidden = await client.post(
            "/internal/v1/ingest/extract",
            files={"file": ("synthetic.pdf", pdf_bytes, "application/pdf")},
        )
    assert forbidden.status_code == 403
