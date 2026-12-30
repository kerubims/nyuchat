FROM node:20-bookworm-slim AS builder

WORKDIR /app

# Copy dependency definitions
COPY package.json package-lock.json* ./
COPY prisma ./prisma/

# Install dependencies (skip CUDA EP download & strip unused cross-platform binaries to keep image lean)
ENV ONNXRUNTIME_NODE_INSTALL=skip
RUN npm ci \
  && rm -rf node_modules/onnxruntime-node/bin/napi-v6/darwin \
            node_modules/onnxruntime-node/bin/napi-v6/win32 \
            node_modules/onnxruntime-node/bin/napi-v6/linux/arm64 \
            node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so \
            node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_tensorrt.so \
            node_modules/onnxruntime-web \
  && npm cache clean --force

# Copy project source
COPY . .
RUN mkdir -p public

ARG SKIP_MODELS=""

RUN if [ -z "$SKIP_MODELS" ]; then \
      apt-get update && apt-get install -y --no-install-recommends \
        curl ca-certificates python3 python3-numpy python3-pip \
      && rm -rf /var/lib/apt/lists/* \
      && bash scripts/fetch_bge_m3.sh onnx/embedder \
      && bash scripts/fetch_reranker.sh onnx/reranker \
      && pip3 install --no-cache-dir --break-system-packages onnx \
      && python3 scripts/to_fp16_stream.py; \
    fi

# Generate Prisma Client & Build Next.js, then prune devDependencies & build cache for a lean runner image
ENV NEXT_TELEMETRY_DISABLED=1
RUN npx prisma generate
RUN npm run build
RUN rm -rf .next/cache && npm prune --omit=dev && node -e "require('@prisma/client'); require('onnxruntime-node')"

# Production runner image
FROM node:20-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

RUN mkdir -p public

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/prisma ./prisma

USER nextjs

EXPOSE 3000
ENV PORT=3000

CMD ["npm", "start"]
