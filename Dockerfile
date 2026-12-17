FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/admin-ui/package.json packages/admin-ui/package.json
RUN npm install --ignore-scripts=false
COPY tsconfig.json tsconfig.build.json eslint.config.js .prettierrc.json ./
COPY src src
COPY packages packages
RUN npm run build && npm prune --omit=dev

FROM golang:1.27.5-bookworm AS litestream
ENV GOTOOLCHAIN=local
WORKDIR /src
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && git clone --depth 1 --branch v0.5.21 https://github.com/benbjohnson/litestream.git . \
 && rm -rf vendor \
 && go get github.com/go-jose/go-jose/v4@v4.1.6 \
 && go mod tidy \
 && go build -mod=mod -o /out/litestream ./cmd/litestream

FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN set -eux; \
    apt-get update; \
    apt-get upgrade -y --no-install-recommends; \
    rm -rf /var/lib/apt/lists/* /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
COPY --from=litestream /out/litestream /usr/local/bin/litestream
WORKDIR /app
COPY --from=build --chown=node:node /app/dist dist
COPY --from=build --chown=node:node /app/node_modules node_modules
COPY --from=build --chown=node:node /app/packages/sdk/dist packages/sdk/dist
COPY --chown=node:node package.json ./
COPY --chown=node:node migrations migrations
COPY --chown=node:node config config
COPY --chown=node:node deploy/entrypoint.sh /usr/local/bin/bantam-entrypoint
RUN chmod 0755 /usr/local/bin/bantam-entrypoint && mkdir -p /data && chown node:node /data
USER node
ENV NODE_ENV=production PORT=3000 BANTAM_DATA_DIR=/data LITESTREAM_CONFIG=/data/litestream.generated.yml
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3000/readyz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
ENTRYPOINT ["bantam-entrypoint"]
