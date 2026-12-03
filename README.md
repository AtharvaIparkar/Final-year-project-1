# AI-Powered Court Judgment Analysis and Legal Research Assistant

Evidence-grounded legal research platform for Indian Supreme Court and High Court judgments using hybrid retrieval (`pgvector` + PostgreSQL FTS + Reciprocal Rank Fusion), hosted Gemini / OpenRouter inference with strict free-tier budget controls (`ALLOW_PAID_FALLBACK=false`), deterministic quote-verified citations, multi-judgment comparison, SeaweedFS-backed PDF/Markdown exports, and an `ADMIN`-gated governance console.

## Monorepo Layout

```text
.
├── apps/
│   ├── frontend/          # React 19 + Vite + TypeScript + Tailwind CSS v4
│   └── backend/           # Node.js 24 + Express 5 + TypeScript + Prisma 7.x + BullMQ
├── services/
│   └── ai-service/        # Python 3.12 + FastAPI + PyMuPDF + Tesseract OCR + AI adapters
├── scripts/
│   └── perf-smoke.mjs     # Zero-dependency p50/p95/p99 HTTP benchmark script
├── e2e/                   # Playwright end-to-end specs (Phases 1–5) + deterministic Gemini stub
├── docker/                # PostgreSQL + pgvector initialization
├── docker-compose.yml     # Infrastructure stack (PostgreSQL/pgvector, Redis, SeaweedFS)
├── .dockerignore          # Excludes .env, .venv, node_modules, temp, and test outputs
└── .env.example           # Sanitized environment template
```

## Prerequisites

- **Node.js:** `24.x` (`npm >= 11`)
- **Python:** `3.12` (venv at `services/ai-service/.venv` for local dev/testing)
- **Docker & Docker Compose:** v2+

## Local Startup Instructions

1. Copy `.env.example` to `.env` and populate secrets/credentials (never commit `.env`):
   ```powershell
   Copy-Item .env.example .env
   ```
2. Start PostgreSQL (`pgvector`), Redis, and SeaweedFS S3:
   ```powershell
   npm run dev:infra
   ```
3. Apply forward-only Prisma migrations and generate Prisma Client (`DATABASE_URL` pointing to local Postgres):
   ```powershell
   npm exec --workspace=apps/backend -- prisma migrate deploy
   npm exec --workspace=apps/backend -- prisma generate
   ```
4. Build production backend & frontend artifacts:
   ```powershell
   npm run build --workspace=apps/backend
   npm run build --workspace=apps/frontend
   ```
5. Start services locally in separate terminals (with `.env` loaded):
   - **AI Service (port 8000):**
     ```powershell
     services\ai-service\.venv\Scripts\python.exe -m uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000
     ```
   - **Backend API & BullMQ Workers (port 4000):**
     ```powershell
     npm run start --workspace=apps/backend
     ```
   - **Frontend Preview (port 5173):**
     ```powershell
     npm run preview --workspace=apps/frontend
     ```

## Verification Commands

- **AI Service Pytest:** `services\ai-service\.venv\Scripts\python.exe -m pytest services\ai-service\tests -q`
- **Backend Typecheck & Tests:** `npm run typecheck --workspace=apps/backend` and `npm run test --workspace=apps/backend`
- **Frontend Typecheck, Build & Tests:** `npm run typecheck --workspace=apps/frontend`, `npm run build --workspace=apps/frontend`, and `npm run test --workspace=apps/frontend`
- **Bundle Secret Scan:** scan `apps/frontend/dist/assets/*.js` for secret variable names or dev keys
- **Playwright End-to-End Suite (Phases 1–5):** `npm run test:e2e -- --reporter=list`
- **Performance Smoke Check:** `node scripts/perf-smoke.mjs`
- **AI Service Offline Docker Build:** `docker build --build-context wheelhouse=./temp/ai-service-wheelhouse -t legal-ai-service:final ./services/ai-service`

## Backup & Recovery Procedures

Never reset volumes in active environments. Back up both PostgreSQL and SeaweedFS storage consistently:

1. **PostgreSQL (`pgvector` + metadata + outbox + chats + audits):**
   - Logical hot backup:
     ```powershell
     docker exec lra-postgres pg_dump -U postgres -d legal_research -Fc > backup_legal_research.dump
     ```
   - Restore into a clean DB (run `docker/postgres/01-init.sql` / `CREATE EXTENSION IF NOT EXISTS vector;` first):
     ```powershell
     docker exec -i lra-postgres pg_restore -U postgres -d legal_research --clean --if-exists < backup_legal_research.dump
     ```
2. **Redis (BullMQ queues + rate limits):**
   - `docker-compose.yml` enables `--appendonly yes` backed by the `redis_data` volume; transactional `OutboxEvent` records in PostgreSQL automatically reconcile any interrupted jobs via `OutboxRelay` upon backend restart.
3. **SeaweedFS S3 Object Storage (private PDFs & exported PDF reports):**
   - Back up the `seaweedfs_data` Docker volume or sync bucket `legal-judgments` (`users/<userId>/judgments/*` and `users/<userId>/reports/*`) via S3-compatible snapshot tooling prior to upgrades.

## Production Deployment Checklist & Known Constraints

Before promoting beyond local/staging verification:
- **Secrets Override:** Replace all `docker-compose.yml` dev fallback defaults (`postgres_dev_only`, `seaweed_dev_key`, `seaweed_dev_secret`) with strong runtime secrets and set 32+ char `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` and a strong `AI_SERVICE_INTERNAL_TOKEN`.
- **HTTPS & Proxy Settings:** Terminate TLS at an upstream reverse proxy (`nginx` / Envoy / cloud ALB), set `COOKIE_SECURE=true`, `TRUST_PROXY=true`, and configure exact production `CORS_ORIGIN`.
- **Static Frontend Serving:** `apps/frontend/Dockerfile` currently runs `vite preview` as `USER node`; replace with a hardened static HTTP/nginx runtime image for internet-facing production traffic.
- **Full Stack Compose:** `docker-compose.yml` currently orchestrates `postgres`, `redis`, and `seaweedfs`; add production orchestrator definitions / service compose overrides for `backend`, `ai-service`, and static `frontend` behind TLS.
- **AI Container Build Context:** `services/ai-service/Dockerfile` expects `--build-context wheelhouse=...` for air-gapped/offline pip installation cleanly.

## Production Privacy Gate (`DECISION-015` — OPEN)

`DECISION-015` remains **OPEN** and blocks onboarding confidential or privileged client legal documents in production:
- **Safe Development Mode:** Automated tests and local verification run exclusively on synthetic PDFs and deterministic local stubs (`e2e/mock-gemini-server.mjs`), with `ALLOW_PAID_FALLBACK=false` enforced in backend/AI service validators. Never upload confidential legal documents while configured with Google Gemini Free Tier credentials.
- **Required Paid-Tier Configuration:** Upgrade Google AI / Vertex AI account to Paid Tier 1+ (`ALLOW_PAID_FALLBACK` policy still disabled for silent fallback; explicit paid project billing & API credentials configured via secret manager).
- **Data Processing & Privacy Terms:** Execute Google Cloud / Gemini API Data Processing Addendum (DPA) confirming uploaded prompt/context content is **not** used for model training or human review.
- **Retention & Handling Requirements:** Configure zero-data-retention / zero-logging settings where offered, encrypt data in transit (`HTTPS`) and at rest (DB + S3 encryption), and retain audit trails without logging document contents.
- **Required Approval:** Formal written sign-off from the project owner / legal compliance reviewer before setting production confidential-corpus readiness.
