import { parseEnv } from "./config/env.js";
import { createLogger } from "./lib/logger.js";
import { createPrismaClient } from "./lib/prisma.js";
import { createRedisClient } from "./lib/redis.js";
import { createS3Client } from "./lib/s3.js";
import { createIngestionQueues } from "./modules/ingestion/ingestion.queue.js";
import { startIngestionRuntime } from "./modules/ingestion/ingestion.worker.js";
import { createApp } from "./app.js";

const env = parseEnv();
const logger = createLogger(env.LOG_LEVEL);
const prisma = createPrismaClient(env.DATABASE_URL);
const redis = createRedisClient(env.REDIS_URL);
const s3 = createS3Client(env);
const ingestionQueues = createIngestionQueues(env.REDIS_URL, logger);
const ingestionRuntime = startIngestionRuntime({
  env,
  prisma,
  logger,
  s3,
  queues: ingestionQueues,
});

const app = createApp({ env, logger, prisma, redis, s3, ingestionQueues });

const server = app.listen(env.BACKEND_PORT, () => {
  logger.info({ port: env.BACKEND_PORT, env: env.NODE_ENV }, "Backend server started");
});

let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  logger.info({ signal }, "Shutting down backend server");

  const forceExitTimer = setTimeout(() => {
    process.exit(0);
  }, 5_000);
  forceExitTimer.unref();

  await ingestionRuntime.close();
  server.closeAllConnections?.();
  server.close(async () => {
    await Promise.allSettled([ingestionQueues.close(), prisma.$disconnect(), redis.quit()]);
    process.exit(0);
  });
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
