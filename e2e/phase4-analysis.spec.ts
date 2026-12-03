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

test.describe("Phase 4 End-to-End Dashboard Metrics, Legal Analysis, Multi-Judgment Compare & Report Exports", () => {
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
          for (const prefix of [`users/${userId}/judgments/`, `users/${userId}/reports/`]) {
            const listed = await s3.send(new ListObjectsV2Command({ Bucket: s3Bucket, Prefix: prefix }));
            for (const obj of listed.Contents ?? []) {
              if (obj.Key) {
                await s3.send(new DeleteObjectCommand({ Bucket: s3Bucket, Key: obj.Key })).catch(() => undefined);
              }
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

  test("ingests 2 judgments, generates summary/entities/timeline, compares judgments, verifies dashboard metrics, and exports PDF report", async ({
    page,
  }) => {
    const uniqueEmail = `e2e-p4-${crypto.randomUUID()}@example.com`;
    const password = "Phase4E2EPass!2026";
    createdEmails.push(uniqueEmail);

    await page.goto("/register");
    await page.getByLabel("Full name", { exact: true }).fill("Advocate Vikram Sethi");
    await page.getByLabel("Email", { exact: true }).fill(uniqueEmail);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Create account" }).click();

    await expect(page).toHaveURL(/\/$/);
    await page.getByRole("link", { name: "Judgments", exact: true }).click();

    const pdfOne = makeSyntheticJudgmentPdfBuffer([
      "IN THE SUPREME COURT OF INDIA",
      "Criminal Appeal No. 401 of 2024",
      "2024 INSC 401",
      "State of Punjab v. Alpha",
      "ANALYSIS",
      "[1] Section 302 IPC intention was established beyond reasonable doubt by ocular testimony.",
    ]);
    await page.getByLabel("Select court judgment PDF file").setInputFiles({
      name: "alpha_case.pdf",
      mimeType: "application/pdf",
      buffer: pdfOne,
    });
    await page.getByRole("button", { name: "Upload PDF" }).click();
    await expect(page.getByText("Ready").first()).toBeVisible({ timeout: 25_000 });

    const pdfTwo = makeSyntheticJudgmentPdfBuffer([
      "IN THE HIGH COURT OF DELHI",
      "Criminal Appeal No. 502 of 2024",
      "2024 DHC 502",
      "State of NCT Delhi v. Beta",
      "HOLDING",
      "[1] Under Section 302 IPC circumstantial chain lacked medical link and benefit of doubt applied.",
    ]);
    await page.getByLabel("Select court judgment PDF file").setInputFiles({
      name: "beta_case.pdf",
      mimeType: "application/pdf",
      buffer: pdfTwo,
    });
    await page.getByRole("button", { name: "Upload PDF" }).click();
    await expect(page.getByRole("link", { name: "State of NCT Delhi v. Beta" })).toBeVisible({
      timeout: 25_000,
    });
    await expect(page.getByText("Ready")).toHaveCount(2, { timeout: 25_000 });

    // Open first judgment and run AI Summarization, Entities & Timeline
    await page.getByRole("link", { name: "State of Punjab v. Alpha" }).first().click();
    await expect(page).toHaveURL(/\/judgments\/[0-9a-f-]+$/);

    await page.getByRole("button", { name: "Generate Structured Summary" }).click();
    await expect(page.getByText("Virsa Singh v. State of Punjab")).toBeVisible({ timeout: 20_000 });

    await page.getByRole("button", { name: "Entities", exact: true }).click();
    await expect(page.getByText("Section 302 IPC").first()).toBeVisible({ timeout: 20_000 });

    await page.getByRole("button", { name: "Timeline", exact: true }).click();
    await expect(page.getByText(/2024-03-15/)).toBeVisible({ timeout: 20_000 });

    // Compare both judgments
    await page.getByRole("link", { name: "Compare", exact: true }).click();
    await expect(page).toHaveURL(/\/compare$/);
    const alphaBox = page.getByLabel(/State of Punjab v\. Alpha/i);
    const betaBox = page.getByLabel(/State of NCT Delhi v\. Beta/i);
    await expect(alphaBox).toBeVisible({ timeout: 15_000 });
    await alphaBox.check();
    await betaBox.check();
    await page.getByRole("button", { name: "Compare Selected Judgments" }).click();
    await expect(page.getByRole("heading", { name: "Comparative Synthesis" })).toBeVisible({
      timeout: 20_000,
    });

    // Export PDF Report and verify Download
    await page.getByRole("link", { name: "Reports", exact: true }).click();
    await expect(page).toHaveURL(/\/reports$/);
    await page.getByLabel("Report Title").fill("Phase 4 Appeal Brief");
    await page.getByLabel("Counsel Notes (Optional)").fill("Consolidated submission for appellate hearing.");
    await page.getByRole("button", { name: "Export Report" }).click();

    const dlButton = page.getByRole("button", { name: "Download Phase 4 Appeal Brief" });
    await expect(dlButton).toBeVisible({ timeout: 15_000 });
    const [download] = await Promise.all([page.waitForEvent("download"), dlButton.click()]);
    expect(download.suggestedFilename()).toContain(".pdf");

    // Verify real dashboard summary metrics reflect 2 judgments and 1 report
    await page.getByRole("link", { name: "Workspace", exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByText("2 ready · 0 failed")).toBeVisible({ timeout: 10_000 });
  });
});
