# Groundwork: gamified task towns + MCP endpoint for Claude. No npm packages needed.
# Fully offline at runtime: three.js and fonts are bundled from vendor/.
FROM node:22-alpine

WORKDIR /app
COPY shared/ ./shared/
COPY server/ ./server/
COPY groundwork.html ./groundwork.html
COPY vendor/ ./vendor/

RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8787
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/api/health >/dev/null || exit 1

CMD ["node", "server/server.mjs"]
