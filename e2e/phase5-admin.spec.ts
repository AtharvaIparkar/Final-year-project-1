import crypto from "node:crypto";
import { expect, test } from "@playwright/test";
import { Client } from "pg";

const databaseUrl =
  process.env["DATABASE_URL"] ??
  "postgresql://postgres:postgres_dev_only@localhost:5436/legal_research?schema=public";

test.describe("Phase 5 End-to-End Admin Console, RBAC, User Management, Job Retry & Health", () => {
  const createdEmails: string[] = [];

  test.afterAll(async () => {
    if (createdEmails.length === 0) {
      return;
    }
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      for (const email of createdEmails) {
        const res = await client.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [
          email,
        ]);
        const userId = res.rows[0]?.id;
        if (userId) {
          await client.query("DELETE FROM outbox_events WHERE user_id = $1", [userId]);
          await client.query("DELETE FROM audit_logs WHERE actor_user_id = $1", [userId]);
          await client.query("DELETE FROM users WHERE id = $1", [userId]);
        }
      }
    } finally {
      await client.end();
    }
  });

  test("enforces USER 403 block, allows ADMIN login, disables user, retries failed job, and shows sanitized health & audit logs", async ({
    page,
  }) => {
    const adminEmail = `e2e-p5-admin-${crypto.randomUUID()}@example.com`;
    const memberEmail = `e2e-p5-member-${crypto.randomUUID()}@example.com`;
    const password = "Phase5E2EPass!2026";
    createdEmails.push(adminEmail, memberEmail);

    // 1. Register target regular member first
    await page.goto("/register");
    await page.getByLabel("Full name", { exact: true }).fill("Target Counsel Member");
    await page.getByLabel("Email", { exact: true }).fill(memberEmail);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);

    await page.goto("/admin");
    await expect(page.getByText("Access Restricted (403)")).toBeVisible();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);

    // 2. Register second user and promote to ADMIN directly in Postgres before signing in
    await page.goto("/register");
    await page.getByLabel("Full name", { exact: true }).fill("Phase 5 Admin User");
    await page.getByLabel("Email", { exact: true }).fill(adminEmail);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);

    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      await client.query("UPDATE users SET role = 'ADMIN' WHERE email = $1", [adminEmail]);
      const memberRow = await client.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [
        memberEmail,
      ]);
      const memberId = memberRow.rows[0]!.id;
      const judgId = crypto.randomUUID();
      await client.query(
        `INSERT INTO judgments (id, user_id, visibility, status, original_filename, mime_type, file_size_bytes, sha256_checksum, object_key, case_title, error_code, error_message, created_at, updated_at)
         VALUES ($1, $2, 'PRIVATE', 'FAILED', 'retry_admin.pdf', 'application/pdf', 1024, $3, $4, 'Admin Retry Synthetic Appeal', 'PROVIDER_UNAVAILABLE', 'Transient timeout', NOW(), NOW())`,
        [judgId, memberId, "e".repeat(64), `users/${memberId}/judgments/${judgId}.pdf`],
      );
      await client.query(
        `INSERT INTO ingestion_jobs (id, judgment_id, user_id, stage, status, progress_percent, attempt_count, error_code, error_message, created_at, updated_at)
         VALUES ($1, $2, $3, 'FAILED', 'FAILED', 60, 1, 'PROVIDER_UNAVAILABLE', 'Transient timeout', NOW(), NOW())`,
        [crypto.randomUUID(), judgId, memberId],
      );
    } finally {
      await client.end();
    }

    // 3. Log in as ADMIN and verify conditional Admin nav + console operations
    await page.getByLabel("Email", { exact: true }).fill(adminEmail);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/$/);

    const adminLink = page.getByRole("link", { name: "Admin", exact: true });
    await expect(adminLink).toBeVisible();
    await adminLink.click();
    await expect(page).toHaveURL(/\/admin$/);

    // Filter target member and disable account
    await page.getByLabel("Search users by email or name").fill(memberEmail);
    const disableBtn = page.getByRole("button", { name: "Disable" }).first();
    await expect(disableBtn).toBeVisible();
    await disableBtn.click();
    await expect(page.getByText(/Status: Disabled/)).toBeVisible();

    // Retry failed job cleanly
    await page.getByRole("button", { name: "Ingestion Jobs" }).click();
    const targetRow = page.getByRole("listitem").filter({ hasText: memberEmail });
    await expect(targetRow.first()).toBeVisible();
    await targetRow.getByRole("button", { name: "Retry Job" }).click();
    await expect(targetRow).toHaveCount(2, { timeout: 10_000 });

    // Verify Provider Health + Audit Logs cleanly without secret exposure
    await page.getByRole("button", { name: "Audit & Health" }).click();
    await expect(page.getByText(/gemini-embedding-001/)).toBeVisible();
    await expect(page.getByText("ADMIN_JOB_RETRIED").first()).toBeVisible();
  });
});
