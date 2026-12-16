FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY server.js ./
COPY src ./src

ENV NODE_ENV=production
ENV CONFIG_DIR=/config

EXPOSE 8998

VOLUME ["/config"]

HEALTHCHECK --interval=120s --timeout=10s --start-period=60s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-8998}/health" >/dev/null || exit 1

CMD ["node", "server.js"]
