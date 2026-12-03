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

test.describe("Phase 2 End-to-End Document Ingestion & Metadata Lifecycle", () => {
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

  test("rejects non-PDF, ingests synthetic Supreme Court judgment PDF to Ready, edits metadata across reload, previews authorized PDF, and deletes cleanly", async ({
    page,
  }) => {
    const uniqueEmail = `e2e-p2-${crypto.randomUUID()}@example.com`;
    const password = "Phase2E2EPass!2026";
    const fullName = "Advocate Vikram Iyer";
    createdEmails.push(uniqueEmail);

    // 1. Register isolated user and navigate to /judgments
    await page.goto("/register");
    await page.getByLabel("Full name", { exact: true }).fill(fullName);
    await page.getByLabel("Email", { exact: true }).fill(uniqueEmail);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Create account" }).click();

    await expect(page).toHaveURL(/\/$/);
    await page.getByRole("link", { name: "Judgments", exact: true }).click();
    await expect(page).toHaveURL(/\/judgments$/);
    await expect(page.getByText("No judgments uploaded yet")).toBeVisible();

    // 2. Reject invalid non-PDF file cleanly client-side
    const fileInput = page.getByLabel("Select court judgment PDF file");
    await fileInput.setInputFiles({
      name: "invalid.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Not a PDF document", "utf8"),
    });
    await expect(
      page.getByText("Only .pdf files are supported for judgment ingestion."),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Upload PDF" })).toBeDisabled();

    // 3. Upload valid synthetic Indian Supreme Court judgment PDF
    const syntheticPdf = makeSyntheticJudgmentPdfBuffer([
      "IN THE SUPREME COURT OF INDIA",
      "CIVIL APPELLATE JURISDICTION",
      "Civil Appeal No. 456 of 2024",
      "2024 INSC 456",
      "State of Karnataka v. Synthetic Builders Ltd.",
      "CORAM: HON'BLE JUSTICE R. NARAYANAN",
      "15th March, 2024",
      "FACTS",
      "[1] This appeal arises out of Section 302 IPC and Article 21 constitutional questions.",
      "ANALYSIS",
      "[2] Having examined the statutory scheme and record, the appeal is allowed.",
    ]);

    await fileInput.setInputFiles({
      name: "synthetic_sc_2024_456.pdf",
      mimeType: "application/pdf",
      buffer: syntheticPdf,
    });
    await expect(page.getByRole("button", { name: "Upload PDF" })).toBeEnabled();
    await page.getByRole("button", { name: "Upload PDF" }).click();

    // 4. Observe transition to Ready (COMPLETED) via TanStack Query status polling
    await expect(page.getByText("Ready")).toBeVisible({ timeout: 25_000 });

    // Open detail page
    await page.getByRole("link", { name: "Inspect" }).first().click();
    await expect(page).toHaveURL(/\/judgments\/[0-9a-f-]+$/);
    await expect(page.getByText("Ready")).toBeVisible();
    await expect(page.getByText("Indexed Chunks")).toBeVisible();

    // Extract judgment UUID from URL
    const judgmentId = page.url().split("/").pop() ?? "";
    expect(judgmentId).toMatch(/^[0-9a-f-]+$/i);

    // 5. Inspect extracted metadata, update Case Title, save, and verify persistence after reload
    const caseTitleInput = page.getByLabel("Case Title");
    await caseTitleInput.fill("State of Karnataka v. Synthetic Builders (Verified)");
    await page.getByRole("button", { name: "Save metadata" }).click();
    await expect(
      page.getByRole("heading", { name: "State of Karnataka v. Synthetic Builders (Verified)" }),
    ).toBeVisible();

    await page.reload();
    await expect(
      page.getByRole("heading", { name: "State of Karnataka v. Synthetic Builders (Verified)" }),
    ).toBeVisible();
    await expect(page.getByLabel("Case Title")).toHaveValue(
      "State of Karnataka v. Synthetic Builders (Verified)",
    );

    // 6. View authorized PDF via Blob URL without exposing tokens in URL or Web Storage
    await page.getByRole("button", { name: "View PDF" }).click();
    await expect(
      page.getByTitle("PDF Preview: synthetic_sc_2024_456.pdf"),
    ).toBeVisible();

    const storageAudit = await page.evaluate(() => ({
      localKeys: Object.keys(window.localStorage),
      sessionKeys: Object.keys(window.sessionStorage),
    }));
    expect(storageAudit.localKeys).toEqual([]);
    expect(storageAudit.sessionKeys).toEqual([]);

    // 7. Delete judgment cleanly and verify Postgres + SeaweedFS removal
    await page.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("button", { name: "Confirm delete" }).click();

    await expect(page).toHaveURL(/\/judgments$/);
    await expect(page.getByText("No judgments uploaded yet")).toBeVisible();

    const dbClient = new Client({ connectionString: databaseUrl });
    await dbClient.connect();
    try {
      const remainingJ = await dbClient.query("SELECT id FROM judgments WHERE id = $1", [judgmentId]);
      expect(remainingJ.rows).toHaveLength(0);
      const remainingChunks = await dbClient.query(
        "SELECT id FROM judgment_chunks WHERE judgment_id = $1",
        [judgmentId],
      );
      expect(remainingChunks.rows).toHaveLength(0);
    } finally {
      await dbClient.end();
    }

    const s3 = new S3Client({
      endpoint: s3Endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: s3AccessKey, secretAccessKey: s3SecretKey },
    });
    try {
      const userRes = await (async () => {
        const c = new Client({ connectionString: databaseUrl });
        await c.connect();
        try {
          return await c.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [uniqueEmail]);
        } finally {
          await c.end();
        }
      })();
      const userId = userRes.rows[0]?.id;
      expect(userId).toBeTruthy();
      const s3Objects = await s3.send(
        new ListObjectsV2Command({ Bucket: s3Bucket, Prefix: `users/${userId}/judgments/` }),
      );
      expect(s3Objects.Contents ?? []).toHaveLength(0);
    } finally {
      s3.destroy();
    }
  });
});
