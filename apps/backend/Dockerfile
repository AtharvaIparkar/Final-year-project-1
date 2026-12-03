FROM node:24-bookworm-slim AS base

WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
COPY apps/backend/package.json ./apps/backend/package.json
RUN npm ci --workspace=apps/backend --include-workspace-root

FROM deps AS build
COPY tsconfig.base.json ./
COPY apps/backend/tsconfig.json apps/backend/prisma.config.ts ./apps/backend/
COPY apps/backend/prisma ./apps/backend/prisma
COPY apps/backend/src ./apps/backend/src
RUN DATABASE_URL="postgresql://postgres:build@localhost:5432/build" npm run prisma:generate --workspace=apps/backend
RUN npm run build --workspace=apps/backend

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/apps/backend/dist ./apps/backend/dist
COPY --from=build /app/apps/backend/prisma ./apps/backend/prisma
COPY --from=build /app/apps/backend/package.json /app/apps/backend/prisma.config.ts ./apps/backend/

WORKDIR /app/apps/backend
USER node
EXPOSE 4000
CMD ["node", "dist/src/server.js"]
