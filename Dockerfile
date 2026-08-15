# Floaterr manager. The only component with the Docker socket.
FROM node:22-bookworm-slim

# The docker CLI (plus the compose plugin) is how the manager creates stacks.
# The daemon itself comes from the mounted socket — this is not docker-in-docker.
# git is needed to deploy servers from a repository.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg git \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
 && chmod a+r /etc/apt/keyrings/docker.asc \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin \
 && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY shared/ ./shared/
COPY server/ ./server/
COPY public/ ./public/
COPY catalog/ ./catalog/
COPY tools/ ./tools/

ENV NODE_ENV=production \
    FLOATERR_PORT=8250 \
    FLOATERR_CATALOG_DIR=/app/catalog \
    FLOATERR_DATA_DIR=/data

EXPOSE 8250
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS -o /dev/null "http://127.0.0.1:${FLOATERR_PORT}/api/host" || exit 1

CMD ["node", "server/index.js"]
