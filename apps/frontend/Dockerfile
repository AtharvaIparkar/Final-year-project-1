FROM node:24-bookworm-slim AS base

WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
COPY apps/frontend/package.json ./apps/frontend/package.json
RUN npm ci --workspace=apps/frontend --include-workspace-root

FROM deps AS build
COPY tsconfig.base.json ./
COPY apps/frontend/tsconfig.json apps/frontend/vite.config.ts apps/frontend/index.html ./apps/frontend/
COPY apps/frontend/src ./apps/frontend/src
ARG VITE_API_BASE_URL=http://localhost:4000/api/v1
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL}
RUN npm run build --workspace=apps/frontend

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/apps/frontend/dist ./apps/frontend/dist
COPY --from=build /app/apps/frontend/package.json ./apps/frontend/package.json

WORKDIR /app/apps/frontend
USER node
EXPOSE 5173
CMD ["npx", "--no-install", "vite", "preview", "--host", "0.0.0.0", "--port", "5173"]
