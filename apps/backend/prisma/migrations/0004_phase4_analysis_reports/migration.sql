-- AlterTable
ALTER TABLE "judgments" ADD COLUMN "analysis_extracted_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "judgment_summaries" (
    "id" UUID NOT NULL,
    "judgment_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "facts" TEXT NOT NULL,
    "issues_json" JSONB NOT NULL,
    "arguments_json" JSONB NOT NULL,
    "holding" TEXT NOT NULL,
    "ratio_decidendi" TEXT NOT NULL,
    "cited_precedents_json" JSONB NOT NULL,
    "citations_json" JSONB NOT NULL,
    "verification_status" "CitationVerificationStatus" NOT NULL DEFAULT 'VERIFIED',
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "judgment_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legal_entities" (
    "id" UUID NOT NULL,
    "judgment_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "chunk_id" UUID,
    "entity_type" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "normalized_name" TEXT,
    "context_snippet" TEXT,
    "page_number" INTEGER,
    "confidence" DOUBLE PRECISION,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "legal_entities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "timeline_events" (
    "id" UUID NOT NULL,
    "judgment_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "chunk_id" UUID,
    "event_date" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "source_quote" TEXT,
    "page_number" INTEGER,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "timeline_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "research_reports" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID,
    "title" TEXT NOT NULL,
    "format" TEXT NOT NULL,
    "content_markdown" TEXT NOT NULL,
    "s3_object_key" TEXT,
    "byte_size" INTEGER,
    "checksum_sha256" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "research_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "judgment_summaries_judgment_id_key" ON "judgment_summaries"("judgment_id");

-- CreateIndex
CREATE INDEX "judgment_summaries_user_id_updated_at_idx" ON "judgment_summaries"("user_id", "updated_at");

-- CreateIndex
CREATE INDEX "legal_entities_judgment_id_entity_type_idx" ON "legal_entities"("judgment_id", "entity_type");

-- CreateIndex
CREATE INDEX "legal_entities_user_id_idx" ON "legal_entities"("user_id");

-- CreateIndex
CREATE INDEX "legal_entities_chunk_id_idx" ON "legal_entities"("chunk_id");

-- CreateIndex
CREATE INDEX "timeline_events_judgment_id_sort_order_idx" ON "timeline_events"("judgment_id", "sort_order");

-- CreateIndex
CREATE INDEX "timeline_events_user_id_idx" ON "timeline_events"("user_id");

-- CreateIndex
CREATE INDEX "timeline_events_chunk_id_idx" ON "timeline_events"("chunk_id");

-- CreateIndex
CREATE INDEX "research_reports_user_id_created_at_idx" ON "research_reports"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "research_reports_workspace_id_idx" ON "research_reports"("workspace_id");

-- AddForeignKey
ALTER TABLE "judgment_summaries" ADD CONSTRAINT "judgment_summaries_judgment_id_fkey" FOREIGN KEY ("judgment_id") REFERENCES "judgments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "judgment_summaries" ADD CONSTRAINT "judgment_summaries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legal_entities" ADD CONSTRAINT "legal_entities_judgment_id_fkey" FOREIGN KEY ("judgment_id") REFERENCES "judgments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legal_entities" ADD CONSTRAINT "legal_entities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legal_entities" ADD CONSTRAINT "legal_entities_chunk_id_fkey" FOREIGN KEY ("chunk_id") REFERENCES "judgment_chunks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "timeline_events" ADD CONSTRAINT "timeline_events_judgment_id_fkey" FOREIGN KEY ("judgment_id") REFERENCES "judgments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "timeline_events" ADD CONSTRAINT "timeline_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "timeline_events" ADD CONSTRAINT "timeline_events_chunk_id_fkey" FOREIGN KEY ("chunk_id") REFERENCES "judgment_chunks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "research_reports" ADD CONSTRAINT "research_reports_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "research_reports" ADD CONSTRAINT "research_reports_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;
