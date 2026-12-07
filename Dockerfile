FROM node:22-alpine@sha256:ab07539e0988b63558ff621f5fbe1077054c39d9809112974fb79993949d41cd AS builder

ARG RFS_COMMIT_SHA=unknown
ARG RFS_IMAGE_REF=unknown
ARG RFS_IMAGE_DIGEST=unknown
ARG RFS_VERSION=0.0.0

# Build RFS
RUN apk add --no-cache git
WORKDIR /app
# pnpm comes from Corepack at the exact version pinned by package.json "packageManager".
RUN corepack enable
# Install deps first (link:../RFMS/shared resolves to /RFMS/shared)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY scripts/bootstrap-rfms-shared.mjs scripts/bootstrap-rfms-shared.mjs
RUN node scripts/bootstrap-rfms-shared.mjs
RUN pnpm install --frozen-lockfile
# Copy source and build
COPY . .
ENV RFS_COMMIT_SHA=${RFS_COMMIT_SHA} \
  RFS_IMAGE_REF=${RFS_IMAGE_REF} \
  RFS_IMAGE_DIGEST=${RFS_IMAGE_DIGEST} \
  RFS_VERSION=${RFS_VERSION}
# Token reaches Vite as a command-scoped env var from a BuildKit secret mount;
# the value never lands in an image layer and defaults to empty (degraded scene policy).
RUN --mount=type=secret,id=cesium_ion_token,required=false \
  VITE_CESIUM_ION_TOKEN="$(cat /run/secrets/cesium_ion_token 2>/dev/null || true)" \
  pnpm run build

FROM nginx:alpine@sha256:df221db836e1754089190208cee7eeda94f233197056426eda74a43ab1abeac2
RUN apk upgrade --no-cache libcrypto3 libssl3 libxml2 libexpat c-ares curl libcurl libuuid pcre2 tiff libx11 libpng libxpm nghttp2-libs zlib brotli-libs libxslt busybox busybox-binsh ssl_client musl musl-utils
ARG RFS_COMMIT_SHA=unknown
ARG RFS_IMAGE_REF=unknown
ARG RFS_VERSION=0.0.0
LABEL org.opencontainers.image.title="RFS" \
  org.opencontainers.image.description="Reidar Flight Simulator web app" \
  org.opencontainers.image.revision="${RFS_COMMIT_SHA}" \
  org.opencontainers.image.version="${RFS_VERSION}" \
  org.opencontainers.image.source="https://github.com/Reedtrullz/ReedFS" \
  org.opencontainers.image.ref.name="${RFS_IMAGE_REF}"
COPY --from=builder --chown=101:101 /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q --spider http://127.0.0.1:8080/ || exit 1
EXPOSE 8080
USER 101:101
CMD ["nginx", "-g", "daemon off;"]
