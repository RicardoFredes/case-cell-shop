# syntax=docker/dockerfile:1

# Versão maior alinhada ao .nvmrc (Node LTS)
ARG NODE_VERSION=26
ARG PNPM_VERSION=11.18.0

# ---------- base: Node + pnpm (o corepack não vem mais no Node 25+) ----------
FROM node:${NODE_VERSION}-alpine AS base
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# ---------- build: dependências completas + compilação TypeScript ----------
FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# ---------- prod-deps: apenas dependências de runtime ----------
FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod

# ---------- runtime: imagem final enxuta, usuário non-root ----------
FROM node:${NODE_VERSION}-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1
# node direto (sem pnpm/npm) para receber SIGTERM e encerrar de forma graciosa
CMD ["node", "dist/server.js"]
