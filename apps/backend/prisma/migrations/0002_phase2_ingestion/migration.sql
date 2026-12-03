-- CreateEnum
CREATE TYPE "JudgmentVisibility" AS ENUM ('PRIVATE', 'PUBLIC_CORPUS');

-- CreateEnum
CREATE TYPE "JudgmentStatus" AS ENUM ('UPLOADING', 'QUEUED', 'PROCESSING', 'EXTRACTING', 'OCR_PROCESSING', 'CHUNKING', 'EMBEDDING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "IngestionStage" AS ENUM ('QUEUED', 'EXTRACTING', 'OCR_PROCESSING', 'CHUNKING', 'EMBEDDING', 'INDEXING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "OutboxEventType" AS ENUM ('INGEST_JUDGMENT', 'DELETE_S3_OBJECT');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'DISPATCHED', 'FAILED');

-- CreateTable
CREATE TABLE "embedding_index_configs" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'gemini',
    "model_name" TEXT NOT NULL,
    "model_version" TEXT NOT NULL,
    "dimensions" INTEGER NOT NULL,
    "config_metadata_json" JSONB,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "embedding_index_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "judgments" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "visibility" "JudgmentVisibility" NOT NULL DEFAULT 'PRIVATE',
    "status" "JudgmentStatus" NOT NULL DEFAULT 'UPLOADING',
    "original_filename" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "file_size_bytes" INTEGER NOT NULL,
    "sha256_checksum" TEXT NOT NULL,
    "object_key" TEXT NOT NULL,
    "page_count" INTEGER,
    "extraction_summary_json" JSONB,
    "case_title" TEXT,
    "court_name" TEXT,
    "case_number" TEXT,
    "judgment_date" DATE,
    "neutral_citation" TEXT,
    "judges_json" JSONB,
    "parties_json" JSONB,
    "statutes_json" JSONB,
    "metadata_confidence_json" JSONB,
    "embedding_provider" TEXT,
    "embedding_model" TEXT,
    "embedding_model_version" TEXT,
    "embedding_dimensions" INTEGER,
    "error_code" TEXT,
    "error_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "judgments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ingestion_jobs" (
    "id" UUID NOT NULL,
    "judgment_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "bullmq_job_id" TEXT,
    "stage" "IngestionStage" NOT NULL DEFAULT 'QUEUED',
    "status" "JudgmentStatus" NOT NULL DEFAULT 'QUEUED',
    "progress_percent" INTEGER NOT NULL DEFAULT 0,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "request_id" TEXT,
    "error_code" TEXT,
    "error_message" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ingestion_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "event_type" "OutboxEventType" NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "judgment_id" UUID,
    "user_id" UUID NOT NULL,
    "object_key" TEXT NOT NULL,
    "payload_json" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_retry_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "dispatched_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "judgment_chunks" (
    "id" UUID NOT NULL,
    "judgment_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "chunk_index" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "section_label" TEXT,
    "paragraph_start" INTEGER,
    "paragraph_end" INTEGER,
    "page_start" INTEGER NOT NULL,
    "page_end" INTEGER NOT NULL,
    "char_start" INTEGER NOT NULL,
    "char_end" INTEGER NOT NULL,
    "metadata_json" JSONB,
    "embedding_provider" TEXT,
    "embedding_model" TEXT,
    "embedding_model_version" TEXT,
    "embedding_dimensions" INTEGER,
    "embedding" vector(768),
    "search_vector" tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce("section_label", '') || ' ' || "content")) STORED,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "judgment_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "embedding_index_configs_single_active_idx" ON "embedding_index_configs"("is_active") WHERE "is_active" = true;

-- CreateIndex
CREATE UNIQUE INDEX "judgments_object_key_key" ON "judgments"("object_key");

-- CreateIndex
CREATE INDEX "judgments_user_id_status_idx" ON "judgments"("user_id", "status");

-- CreateIndex
CREATE INDEX "judgments_user_id_created_at_idx" ON "judgments"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "judgments_user_id_sha256_checksum_key" ON "judgments"("user_id", "sha256_checksum");

-- CreateIndex
CREATE INDEX "ingestion_jobs_judgment_id_created_at_idx" ON "ingestion_jobs"("judgment_id", "created_at");

-- CreateIndex
CREATE INDEX "ingestion_jobs_user_id_status_idx" ON "ingestion_jobs"("user_id", "status");

-- CreateIndex
CREATE INDEX "outbox_events_status_next_retry_at_idx" ON "outbox_events"("status", "next_retry_at");

-- CreateIndex
CREATE INDEX "outbox_events_judgment_id_idx" ON "outbox_events"("judgment_id");

-- CreateIndex
CREATE INDEX "judgment_chunks_user_id_judgment_id_idx" ON "judgment_chunks"("user_id", "judgment_id");

-- CreateIndex
CREATE INDEX "judgment_chunks_judgment_id_page_start_idx" ON "judgment_chunks"("judgment_id", "page_start");

-- CreateIndex
CREATE UNIQUE INDEX "judgment_chunks_judgment_id_chunk_index_key" ON "judgment_chunks"("judgment_id", "chunk_index");

-- CreateIndex (pgvector HNSW cosine distance index for 768-dim Gemini vectors)
CREATE INDEX "judgment_chunks_embedding_hnsw_idx" ON "judgment_chunks" USING hnsw ("embedding" vector_cosine_ops);

-- CreateIndex (PostgreSQL FTS GIN index on generated search_vector)
CREATE INDEX "judgment_chunks_search_vector_gin_idx" ON "judgment_chunks" USING gin ("search_vector");

-- AddForeignKey
ALTER TABLE "judgments" ADD CONSTRAINT "judgments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_judgment_id_fkey" FOREIGN KEY ("judgment_id") REFERENCES "judgments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "judgment_chunks" ADD CONSTRAINT "judgment_chunks_judgment_id_fkey" FOREIGN KEY ("judgment_id") REFERENCES "judgments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "judgment_chunks" ADD CONSTRAINT "judgment_chunks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
