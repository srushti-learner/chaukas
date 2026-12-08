# syntax=docker/dockerfile:1.3.1@sha256:42399d4635eddd7a9b8a24be879d2f9a930d0ed040a61324cfdf59ef1357b3b2

FROM node:24.18.0-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS base
WORKDIR /app

FROM base AS dependencies
# CPU inference uses the binaries in the locked package, not an extra CUDA download.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund && npm cache clean --force

FROM dependencies AS ci
COPY tsconfig.json vitest.config.ts vitest.postgres.config.ts ./
COPY src/ src/
COPY client/ client/
COPY scripts/ scripts/
COPY test/ test/
COPY integration/ integration/
COPY eval/voice-benchmark/lib/ eval/voice-benchmark/lib/
RUN --network=none npm run typecheck && npm test

FROM dependencies AS production-dependencies
RUN --network=none npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM base AS runtime-base
ENV NODE_ENV=production \
    HOST=127.0.0.1 \
    CHAUKAS_ENV=preproduction \
    CHAUKAS_DB=/data/chaukas-mvp.db \
    RAG_LOCAL_MODEL=bge-m3 \
    RAG_LOCAL_MODEL_DIR=/models
COPY --from=production-dependencies --chown=node:node /app/node_modules/ node_modules/
COPY --chown=node:node package.json package-lock.json tsconfig.json ./
COPY --chown=node:node src/ src/
COPY --chown=node:node client/ client/
COPY --chown=node:node scripts/container-smoke.mjs scripts/container-smoke.mjs
COPY --chown=node:node scripts/public-landing-smoke.mjs scripts/public-landing-smoke.mjs
COPY --chown=node:node scripts/migrate-postgres.ts scripts/migrate-postgres.ts
COPY --chown=node:node scripts/import-maintainx.ts scripts/import-maintainx.ts
COPY --chown=node:node scripts/provision-plant-access.ts scripts/provision-plant-access.ts
COPY --chown=node:node scripts/cloud-model-smoke.ts scripts/cloud-model-smoke.ts
COPY --chown=node:node scripts/qualify-multilingual-rag.ts scripts/ragFixtures.ts scripts/
RUN mkdir /data /models && chown node:node /data
USER node
CMD ["node", "--disable-warning=ExperimentalWarning", "--import", "tsx", "src/main.ts"]

FROM runtime-base AS cloud-run
ENV DEPLOYMENT_MODE=cloud-run \
    HOST=0.0.0.0 \
    CHAUKAS_ENV=production

FROM base AS public-landing
ENV NODE_ENV=production HOST=0.0.0.0
COPY --chown=node:node src/publicLanding.ts src/publicLanding.ts
COPY --chown=node:node client/signed-out.html client/signed-out.html
COPY --chown=node:node client/index.html client/preview.js client/interface.js client/playback-queue.js client/
COPY --chown=node:node client/fonts/ client/fonts/
COPY --chown=node:node scripts/public-landing-smoke.mjs scripts/public-landing-smoke.mjs
USER node
CMD ["node", "--disable-warning=ExperimentalWarning", "src/publicLanding.ts"]

FROM runtime-base AS runtime
