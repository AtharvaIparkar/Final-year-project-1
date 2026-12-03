import crypto from "node:crypto";
import { expect, test } from "@playwright/test";
import { Client } from "pg";

const databaseUrl =
  process.env["DATABASE_URL"] ??
  "postgresql://postgres:postgres_dev_only@localhost:5436/legal_research?schema=public";

test.describe("Phase 1 End-to-End Authentication Flow", () => {
  const createdEmails: string[] = [];

  test.afterAll(async () => {
    if (createdEmails.length === 0) {
      return;
    }
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      for (const email of createdEmails) {
        const userResult = await client.query<{ id: string }>(
          "SELECT id FROM users WHERE email = $1",
          [email],
        );
        const userId = userResult.rows[0]?.id;
        if (userId) {
          await client.query("DELETE FROM audit_logs WHERE actor_user_id = $1", [userId]);
          await client.query("DELETE FROM users WHERE id = $1", [userId]);
        }
      }
    } finally {
      await client.end();
    }
  });

  test("verifies backend and AI service health endpoints", async ({ request }) => {
    const backendUrl = process.env["E2E_BACKEND_URL"] ?? "http://localhost:4010";
    const aiUrl = process.env["E2E_AI_URL"] ?? "http://127.0.0.1:8010";
    const backendHealth = await request.get(`${backendUrl}/api/v1/health`);
    expect(backendHealth.status()).toBe(200);
    const backendBody = await backendHealth.json();
    expect(backendBody.status).toBe("ok");
    expect(backendBody.dependencies).toEqual({
      postgres: "up",
      redis: "up",
      s3: "up",
      aiService: "up",
    });

    const aiHealth = await request.get(`${aiUrl}/health`);
    expect(aiHealth.status()).toBe(200);
  });

  test("handles unauthenticated redirect, invalid login, registration, reload persistence, role guard, and logout", async ({
    page,
  }) => {
    const uniqueEmail = `e2e-${crypto.randomUUID()}@example.com`;
    const password = "Phase1E2EPass!2026";
    const fullName = "Advocate Priya Menon";
    createdEmails.push(uniqueEmail);

    // 1. Unauthenticated visit to protected root redirects to /login
    await page.goto("/");
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();

    // 2. Invalid login displays backend error and stays on /login
    await page.getByLabel("Email", { exact: true }).fill(uniqueEmail);
    await page.getByLabel("Password", { exact: true }).fill("WrongPassword!999");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText("Invalid email or password")).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);

    // 3. Navigate to registration and create an isolated user
    await page.getByRole("link", { name: "Create an account" }).click();
    await expect(page).toHaveURL(/\/register$/);

    await page.getByLabel("Full name", { exact: true }).fill(fullName);
    await page.getByLabel("Email", { exact: true }).fill(uniqueEmail);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Create account" }).click();

    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { name: "Research Workspace" })).toBeVisible();
    await expect(page.getByText(fullName).first()).toBeVisible();
    await expect(page.getByText(uniqueEmail).first()).toBeVisible();

    // 4. Verify zero tokens exist in browser Web Storage
    const storageBeforeReload = await page.evaluate(() => ({
      localKeys: Object.keys(window.localStorage),
      sessionKeys: Object.keys(window.sessionStorage),
    }));
    expect(storageBeforeReload.localKeys).toEqual([]);
    expect(storageBeforeReload.sessionKeys).toEqual([]);

    // 5. Authenticated users visiting /login are redirected back to /
    await page.goto("/login");
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { name: "Research Workspace" })).toBeVisible();

    // 6. Standard USER is blocked by RoleGuard on /admin
    await page.goto("/admin");
    await expect(page.getByText("Access Restricted (403)")).toBeVisible();
    await page.getByRole("link", { name: "Return to Workspace" }).click();
    await expect(page).toHaveURL(/\/$/);

    // 7. Full browser reload restores session silently via httpOnly refresh cookie
    await page.reload();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { name: "Research Workspace" })).toBeVisible();
    await expect(page.getByText(fullName).first()).toBeVisible();

    const storageAfterReload = await page.evaluate(() => ({
      localKeys: Object.keys(window.localStorage),
      sessionKeys: Object.keys(window.sessionStorage),
    }));
    expect(storageAfterReload.localKeys).toEqual([]);
    expect(storageAfterReload.sessionKeys).toEqual([]);

    // 8. Logout clears session and revisiting / redirects back to /login
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);

    await page.goto("/");
    await expect(page).toHaveURL(/\/login$/);

    // 9. Valid login succeeds and all-session revocation clears session
    await page.getByLabel("Email", { exact: true }).fill(uniqueEmail);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { name: "Research Workspace" })).toBeVisible();

    await page.getByRole("button", { name: "Revoke all active sessions" }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto("/");
    await expect(page).toHaveURL(/\/login$/);
  });
});
