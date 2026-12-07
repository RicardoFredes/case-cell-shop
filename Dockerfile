# syntax=docker/dockerfile:1

# Major version kept in sync with .nvmrc (Node LTS)
ARG NODE_VERSION=26
ARG PNPM_VERSION=11.18.0

# ---------- base: Node + pnpm (corepack no longer ships with Node 25+) ----------
FROM node:${NODE_VERSION}-alpine AS base
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# ---------- build: full dependencies + TypeScript compilation ----------
FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# ---------- prod-deps: runtime dependencies only ----------
FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod

# ---------- runtime: lean final image, non-root user ----------
FROM node:${NODE_VERSION}-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# The API applies migrations on boot (and `node dist/seed.js` too); resolved relative to dist/.
COPY --chown=node:node db/migrations ./db/migrations
# Simulation panel served at /devtools/ui outside production; resolved relative to dist/ too.
COPY --chown=node:node devtools-ui ./devtools-ui
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1
# Plain node (no pnpm/npm wrapper) so the process receives SIGTERM and shuts down gracefully
CMD ["node", "dist/server.js"]
