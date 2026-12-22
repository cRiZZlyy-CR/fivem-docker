# syntax=docker/dockerfile:1
# FXServer/cfx-server image for one GTA V edition. Build arguments come from .env via Compose.

FROM node:26-trixie-slim AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl mariadb-client xz-utils \
 && rm -rf /var/lib/apt/lists/*

FROM base AS server
ARG GAME_EDITION=legacy
ARG FXSERVER_BUILD=recommended
COPY src/artifact.ts /tmp/artifact.ts
RUN set -eu; \
    info=$(node /tmp/artifact.ts); \
    build=${info%% *}; url=${info#* }; \
    echo "GTA V ${GAME_EDITION}, server build ${build}: ${url}"; \
    curl -fSL --retry 5 --retry-all-errors "$url" -o /tmp/server.tar.xz; \
    mkdir -p /opt/cfx-server; \
    tar -xJf /tmp/server.tar.xz -C /opt/cfx-server; \
    echo "${GAME_EDITION} ${build}" | tr '[:upper:]' '[:lower:]' > /opt/cfx-server/image-info

FROM base AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM base
COPY --from=server /opt/cfx-server /opt/cfx-server
COPY --from=dependencies /app /app
COPY src /app/src
WORKDIR /server-data
EXPOSE 30120/tcp 30120/udp 40120/tcp
# The first start downloads a whole framework, so it gets plenty of time.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15m --start-interval=5s \
  CMD curl -fsS -o /dev/null http://127.0.0.1:40120/ || exit 1
# Node runs TypeScript directly. The flag hides the notice about process.execve.
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "/app/src/main.ts"]
CMD ["start"]
