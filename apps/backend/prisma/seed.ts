import argon2 from "argon2";
import { z } from "zod";
import { createPrismaClient } from "../src/lib/prisma.js";

const seedEnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  SEED_ADMIN_EMAIL: z.string().email(),
  SEED_ADMIN_PASSWORD: z.string().min(12, "SEED_ADMIN_PASSWORD must be at least 12 characters"),
  SEED_ADMIN_NAME: z.string().min(1).default("System Administrator"),
  EMBEDDING_PROVIDER: z.enum(["gemini"]).default("gemini"),
  EMBEDDING_MODEL: z.string().min(1).default("gemini-embedding-001"),
  EMBEDDING_MODEL_VERSION: z.string().min(1).default("001"),
  EMBEDDING_DIM: z.coerce.number().int().min(1).max(2000).default(768),
});

async function main(): Promise<void> {
  const parsed = seedEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error("Invalid seed configuration:", parsed.error.flatten().fieldErrors);
    process.exit(1);
  }

  const {
    DATABASE_URL,
    SEED_ADMIN_EMAIL,
    SEED_ADMIN_PASSWORD,
    SEED_ADMIN_NAME,
    EMBEDDING_PROVIDER,
    EMBEDDING_MODEL,
    EMBEDDING_MODEL_VERSION,
    EMBEDDING_DIM,
  } = parsed.data;
  const email = SEED_ADMIN_EMAIL.trim().toLowerCase();
  const passwordHash = await argon2.hash(SEED_ADMIN_PASSWORD, { type: argon2.argon2id });

  const prisma = createPrismaClient(DATABASE_URL);
  try {
    const admin = await prisma.user.upsert({
      where: { email },
      update: {
        fullName: SEED_ADMIN_NAME,
        passwordHash,
        role: "ADMIN",
        isActive: true,
      },
      create: {
        email,
        fullName: SEED_ADMIN_NAME,
        passwordHash,
        role: "ADMIN",
        isActive: true,
      },
      select: {
        id: true,
        email: true,
        role: true,
      },
    });
    console.log(`Seeded admin user: ${admin.id} (role=${admin.role})`);

    const expectedTaskConfig = {
      documentTaskType: "RETRIEVAL_DOCUMENT",
      queryTaskType: "RETRIEVAL_QUERY",
      normalization: "adapter_l2",
      distanceMetric: "cosine",
      batchSizeRange: "8-16",
      maxRetryAttempts: 3,
      paidFallbackEnabled: false,
      privacyMode: "synthetic_dev_only_until_privacy_gate",
    };

    const existingActive = await prisma.embeddingIndexConfig.findFirst({
      where: { isActive: true },
    });

    if (existingActive) {
      if (
        existingActive.provider !== EMBEDDING_PROVIDER ||
        existingActive.modelName !== EMBEDDING_MODEL ||
        existingActive.modelVersion !== EMBEDDING_MODEL_VERSION ||
        existingActive.dimensions !== EMBEDDING_DIM
      ) {
        throw new Error(
          `Active EmbeddingIndexConfig mismatch: DB has (${existingActive.provider}/${existingActive.modelName}@${existingActive.modelVersion}, dim=${existingActive.dimensions}) vs env (${EMBEDDING_PROVIDER}/${EMBEDDING_MODEL}@${EMBEDDING_MODEL_VERSION}, dim=${EMBEDDING_DIM}). Refusing silent overwrite.`,
        );
      }

      await prisma.embeddingIndexConfig.update({
        where: { id: existingActive.id },
        data: { configMetadataJson: expectedTaskConfig },
      });
      console.log(
        `Verified active EmbeddingIndexConfig: ${existingActive.id} (${existingActive.provider}/${existingActive.modelName}@${existingActive.modelVersion}, dim=${existingActive.dimensions})`,
      );
    } else {
      const createdConfig = await prisma.embeddingIndexConfig.create({
        data: {
          provider: EMBEDDING_PROVIDER,
          modelName: EMBEDDING_MODEL,
          modelVersion: EMBEDDING_MODEL_VERSION,
          dimensions: EMBEDDING_DIM,
          configMetadataJson: expectedTaskConfig,
          isActive: true,
        },
      });
      console.log(
        `Seeded active EmbeddingIndexConfig: ${createdConfig.id} (${createdConfig.provider}/${createdConfig.modelName}@${createdConfig.modelVersion}, dim=${createdConfig.dimensions})`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
