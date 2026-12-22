FROM node:24-alpine

WORKDIR /app

# Install production dependency (Hono) only — server uses Node's built-in SQLite (node:sqlite) and Web Crypto.
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --prod --frozen-lockfile

COPY src ./src
COPY server ./server
COPY migrations ./migrations
COPY cli ./cli
COPY skills ./skills

RUN mkdir -p /data/blobs && chown -R node:node /app /data
USER node

ENV HOST=0.0.0.0 \
	PORT=8787 \
	NAHBOARD_DB_PATH=/data/nahboard.sqlite \
	STORAGE_DRIVER=local \
	STORAGE_LOCAL_DIR=/data/blobs

EXPOSE 8787
VOLUME ["/data"]

CMD ["node", "server/node.mjs"]
