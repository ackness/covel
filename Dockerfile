# syntax=docker/dockerfile:1

FROM node:26-slim AS deps
WORKDIR /app
RUN npm install -g pnpm@12.23.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM node:26-slim
WORKDIR /app
ENV NODE_ENV=production PORT=3300 COVEL_HOST=0.0.0.0

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node kernel ./kernel
COPY --chown=node:node contracts ./contracts
COPY --chown=node:node cli ./cli
COPY --chown=node:node web ./web
COPY --chown=node:node plugins ./plugins
COPY --chown=node:node worlds ./worlds
COPY --chown=node:node themes ./themes

USER node
EXPOSE 3300

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3300) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "web/serve.ts"]
CMD ["--public", "--trust-proxy"]
