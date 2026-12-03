import crypto from "node:crypto";
import { DeleteObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { expect, test } from "@playwright/test";
import { Client } from "pg";

const databaseUrl =
  process.env["DATABASE_URL"] ??
  "postgresql://postgres:postgres_dev_only@localhost:5436/legal_research?schema=public";
const s3Endpoint = process.env["S3_ENDPOINT"] ?? "http://localhost:9002";
const s3Bucket = process.env["S3_BUCKET"] ?? "legal-judgments";
const s3AccessKey = process.env["S3_ACCESS_KEY"] ?? "seaweed_dev_key";
const s3SecretKey = process.env["S3_SECRET_KEY"] ?? "seaweed_dev_secret";

function escapePdfLiteral(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function makeSyntheticJudgmentPdfBuffer(lines: string[]): Buffer {
  const textOps = [
    "BT",
    "/F1 12 Tf",
    "72 720 Td",
    "16 TL",
    ...lines.map((line, i) => `${i === 0 ? "" : "T* "}(${escapePdfLiteral(line)}) Tj`),
    "ET",
  ].join("\n");

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${Buffer.byteLength(textOps, "utf8")} >>\nstream\n${textOps}\nendstream\nendobj\n`,
  ];

  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += obj;
  }

  const xrefOffset = Buffer.byteLength(body, "utf8");
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, "utf8");
}

test.describe("Phase 3 End-to-End Workspace, Hybrid Search, RAG Q&A & Citation Verification", () => {
  const createdEmails: string[] = [];

  test.afterAll(async () => {
    if (createdEmails.length === 0) {
      return;
    }
    const client = new Client({ connectionString: databaseUrl });
    const s3 = new S3Client({
      endpoint: s3Endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: s3AccessKey, secretAccessKey: s3SecretKey },
    });

    await client.connect();
    try {
      for (const email of createdEmails) {
        const userResult = await client.query<{ id: string }>(
          "SELECT id FROM users WHERE email = $1",
          [email],
        );
        const userId = userResult.rows[0]?.id;
        if (userId) {
          const listed = await s3.send(
            new ListObjectsV2Command({ Bucket: s3Bucket, Prefix: `users/${userId}/judgments/` }),
          );
          for (const obj of listed.Contents ?? []) {
            if (obj.Key) {
              await s3.send(new DeleteObjectCommand({ Bucket: s3Bucket, Key: obj.Key })).catch(() => undefined);
            }
          }
          await client.query("DELETE FROM outbox_events WHERE user_id = $1", [userId]);
          await client.query("DELETE FROM audit_logs WHERE actor_user_id = $1", [userId]);
          await client.query("DELETE FROM users WHERE id = $1", [userId]);
        }
      }
    } finally {
      s3.destroy();
      await client.end();
    }
  });

  test("ingests judgment, creates workspace, executes hybrid search and grounded RAG Q&A with verified citation highlight and persistent chat history", async ({
    page,
  }) => {
    const uniqueEmail = `e2e-p3-${crypto.randomUUID()}@example.com`;
    const password = "Phase3E2EPass!2026";
    createdEmails.push(uniqueEmail);

    await page.goto("/register");
    await page.getByLabel("Full name", { exact: true }).fill("Advocate Ananya Rao");
    await page.getByLabel("Email", { exact: true }).fill(uniqueEmail);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Create account" }).click();

    await expect(page).toHaveURL(/\/$/);
    await page.getByRole("link", { name: "Judgments", exact: true }).click();

    const syntheticPdf = makeSyntheticJudgmentPdfBuffer([
      "IN THE SUPREME COURT OF INDIA",
      "Criminal Appeal No. 901 of 2024",
      "2024 INSC 901",
      "State of Kerala v. Synthetic Accused",
      "ANALYSIS",
      "[1] Section 302 IPC requires proof of intention beyond reasonable doubt in murder trials.",
      "[2] Mere suspicion cannot substitute proof beyond reasonable doubt under criminal law.",
    ]);

    await page.getByLabel("Select court judgment PDF file").setInputFiles({
      name: "synthetic_rag_302.pdf",
      mimeType: "application/pdf",
      buffer: syntheticPdf,
    });
    await page.getByRole("button", { name: "Upload PDF" }).click();
    await expect(page.getByText("Ready")).toBeVisible({ timeout: 25_000 });

    // Create Workspace and attach uploaded judgment
    await page.getByRole("link", { name: "Workspaces", exact: true }).click();
    await expect(page).toHaveURL(/\/workspaces$/);
    await page.getByLabel("Workspace Name").fill("Criminal Murder Appeals");
    await page.getByRole("button", { name: "Create Workspace" }).click();
    await expect(page.getByRole("link", { name: "Open in Research" })).toBeVisible();

    const selectEl = page.getByLabel("Attach judgment to workspace");
    const firstOptVal = await selectEl.locator("option").nth(1).getAttribute("value");
    expect(firstOptVal).toBeTruthy();
    await selectEl.selectOption(firstOptVal!);
    await page.getByRole("button", { name: "Attach Judgment" }).click();
    await expect(page.getByText("1 judgments")).toBeVisible();

    // Launch scoped Research view
    await page.getByRole("link", { name: "Open in Research" }).click();
    await expect(page).toHaveURL(/\/research\?workspaceId=/);

    const input = page.getByLabel("Legal search query or question");
    await input.fill("Section 302 IPC intention proof");
    await page.getByRole("button", { name: "Search Passages" }).click();
    await expect(
      page.getByText(/Section 302 IPC requires proof of intention/),
    ).toBeVisible();

    // Ask grounded legal question and click verified citation badge
    await page.getByRole("button", { name: "Ask Legal AI" }).click();
    await expect(page.getByText("Citations Verified")).toBeVisible({ timeout: 20_000 });

    const verifiedBadge = page.getByRole("button", { name: /\[1\] Verified/i });
    await expect(verifiedBadge).toBeVisible();
    await verifiedBadge.click();

    // Persist chat across reload and select from session history
    await page.reload();
    await page.getByRole("link", { name: "Research", exact: true }).click();
    const historySelect = page.getByLabel("History:");
    await expect(historySelect).toBeVisible();
    const sessionValue = await historySelect.locator("option").nth(1).getAttribute("value");
    expect(sessionValue).toBeTruthy();
    await historySelect.selectOption(sessionValue!);
    await expect(page.getByText("Citations Verified")).toBeVisible();
  });
});
