import http from "node:http";

const PORT = Number.parseInt(process.env["MOCK_GEMINI_PORT"] ?? "18099", 10);
const DIM = 768;

const LEGAL_CONCEPTS = [
  "murder",
  "homicide",
  "302",
  "bail",
  "438",
  "crpc",
  "bnss",
  "bns",
  "article 21",
  "constitution",
  "appeal",
  "evidence",
  "injunction",
  "contract",
  "jurisdiction",
  "writ",
];

function computeDeterministicVector(text) {
  const lower = String(text ?? "").toLowerCase();
  const vec = new Array(DIM).fill(0);

  LEGAL_CONCEPTS.forEach((keyword, idx) => {
    if (lower.includes(keyword)) {
      vec[idx] = 2.0;
    }
  });

  // Deterministic non-zero fallback projection across stable slots so norm > 1.0 even on arbitrary text.
  for (let i = 0; i < lower.length; i += 1) {
    const slot = 32 + ((lower.charCodeAt(i) * (i + 7)) % (DIM - 32));
    vec[slot] += 0.25;
  }
  vec[DIM - 1] += 1.0;

  return vec;
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", mode: "deterministic-gemini-e2e-stub" }));
    return;
  }

  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid JSON" } }));
      return;
    }

    const url = req.url ?? "";

    if (url.includes(":batchEmbedContents")) {
      const requests = Array.isArray(body.requests) ? body.requests : [];
      const embeddings = requests.map((item) => {
        const text = item?.content?.parts?.[0]?.text ?? "";
        return { values: computeDeterministicVector(text) };
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ embeddings }));
      return;
    }

    if (url.includes(":embedContent")) {
      const text = body?.content?.parts?.[0]?.text ?? "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ embedding: { values: computeDeterministicVector(text) } }));
      return;
    }

    if (url.includes(":generateContent")) {
      const promptParts = body?.contents?.[0]?.parts ?? [];
      const userPrompt = String(promptParts.map((p) => p?.text ?? "").join("\n"));
      const passageMatches = Array.from(
        userPrompt.matchAll(
          /<retrieved_passage[^>]*chunk_id="([^"]+)"[^>]*judgment_id="([^"]+)"[^>]*>\s*([\s\S]*?)\s*<\/retrieved_passage>/g,
        ),
      );
      const passageMatch = passageMatches[0];
      const pickLine = (raw) =>
        raw
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length >= 16) ?? raw.trim().slice(0, 120);

      let structuredJson;
      if (userPrompt.includes("Task: Structured Legal Summarization") && passageMatch) {
        const chunkId = passageMatch[1];
        const firstLine = pickLine(passageMatch[3]);
        structuredJson = {
          facts: `Prosecution and appellate review based on record: ${firstLine}`,
          issues: ["Whether statutory elements were proved beyond reasonable doubt."],
          arguments: {
            petitioner: ["Contended evidentiary proof was incomplete."],
            respondent: ["Maintained statutory burden was discharged."],
          },
          holding: "Appeal disposed in accordance with law based on cited record.",
          ratio_decidendi: `Core ratio grounded in ${firstLine}`,
          cited_precedents: ["Virsa Singh v. State of Punjab"],
          citations: [
            {
              chunk_id: chunkId,
              quoted_text: firstLine,
              claim: "Direct passage grounding summary holding",
            },
          ],
        };
      } else if (userPrompt.includes("Task: Multi-Judgment Legal Comparison") && passageMatch) {
        const chunkId = passageMatch[1];
        const firstLine = pickLine(passageMatch[3]);
        const jids = Array.from(new Set(passageMatches.map((m) => m[2])));
        structuredJson = {
          shared_issues: ["Proof threshold and statutory compliance"],
          divergences: [
            {
              topic: "Application of mens rea and evidentiary standard",
              analysis: "Both judgments examine identical statutory principles on distinct factual findings.",
              judgment_ids: jids,
            },
          ],
          precedents_cross_cited: ["Sharad Birdhichand Sarda v. State of Maharashtra"],
          synthesis: `Comparative synthesis rooted in ${firstLine}`,
          citations: [
            {
              chunk_id: chunkId,
              quoted_text: firstLine,
              claim: "Primary passage cited in comparison",
            },
          ],
        };
      } else if (
        userPrompt.includes("Task: Extract Legal Entities and Chronological Timeline") &&
        passageMatch
      ) {
        const chunkId = passageMatch[1];
        const firstLine = pickLine(passageMatch[3]);
        structuredJson = {
          entities: [
            {
              entity_type: "SECTION",
              name: "Section 302 IPC",
              normalized_name: "Indian Penal Code, 1860 - Section 302",
              context_snippet: firstLine,
              chunk_id: chunkId,
              confidence: 0.95,
            },
          ],
          timeline: [
            {
              event_date: "2024-03-15",
              sort_order: 1,
              title: "Appellate Determination",
              description: "Supreme Court analyzed statutory ingredients on appeal.",
              source_quote: firstLine,
              chunk_id: chunkId,
            },
          ],
        };
      } else if (passageMatch) {
        const chunkId = passageMatch[1];
        const firstLine = pickLine(passageMatch[3]);
        structuredJson = {
          answer: `Based on the retrieved judgment evidence [chunk:${chunkId}], ${firstLine}`,
          citations: [
            {
              chunk_id: chunkId,
              quoted_text: firstLine,
              claim: "Direct evidence from retrieved judgment passage",
            },
          ],
        };
      } else {
        structuredJson = {
          answer: "Insufficient evidence in the provided passages to answer this question.",
          citations: [],
        };
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify(structuredJson) }],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 150,
            candidatesTokenCount: 45,
            totalTokenCount: 195,
          },
        }),
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Unknown route: ${url}` } }));
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Deterministic E2E Gemini stub listening on 127.0.0.1:${PORT}`);
});

const shutdown = () => {
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
