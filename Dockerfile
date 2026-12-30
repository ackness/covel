# syntax=docker/dockerfile:1

FROM node:26-slim AS deps
WORKDIR /app
RUN npm install -g pnpm@12.30.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM node:26-slim AS ui
WORKDIR /app
RUN npm install -g pnpm@12.30.1
COPY web-ui/package.json web-ui/pnpm-lock.yaml web-ui/pnpm-workspace.yaml ./web-ui/
RUN pnpm --dir web-ui install --frozen-lockfile --ignore-scripts
COPY kernel ./kernel
COPY contracts ./contracts
COPY cli/shared.ts ./cli/shared.ts
COPY web/messages.ts ./web/messages.ts
COPY web/shared ./web/shared
COPY web-ui/index.html web-ui/tsconfig.json web-ui/vite.config.ts ./web-ui/
COPY web-ui/src ./web-ui/src
RUN pnpm --dir web-ui run build

FROM node:26-slim
WORKDIR /app
ARG COVEL_BUILD_COMMIT=""
ENV NODE_ENV=production PORT=3300 COVEL_HOST=0.0.0.0 COVEL_HEALTH_FILE=/tmp/covel-health.json COVEL_BUILD_COMMIT=$COVEL_BUILD_COMMIT

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node kernel ./kernel
COPY --chown=node:node contracts ./contracts
COPY --chown=node:node cli ./cli
COPY --chown=node:node web ./web
COPY --from=ui --chown=node:node /app/web-ui/dist ./web-ui/dist
COPY --chown=node:node plugins ./plugins
COPY --chown=node:node worlds ./worlds
COPY --chown=node:node themes ./themes
COPY --chown=node:node docs/authors.md docs/plugins.md docs/themes.md ./docs/
COPY --chown=node:node docs/start/gameplay.md ./docs/start/
COPY --chown=node:node docs/mechanics/state-and-plot.md docs/mechanics/checks-and-combat.md docs/mechanics/world-systems.md docs/mechanics/stage-and-media.md docs/mechanics/agents-and-actors.md ./docs/mechanics/
COPY --chown=node:node docs/reference/plugins.md ./docs/reference/
COPY --chown=node:node templates/world ./templates/world
COPY --chown=node:node templates/plugin ./templates/plugin
COPY --chown=node:node .claude/skills/create-world/SKILL.md ./.claude/skills/create-world/SKILL.md
COPY --chown=node:node .claude/skills/create-plugin/SKILL.md ./.claude/skills/create-plugin/SKILL.md

RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 3300

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "web/healthcheck.ts"]

ENTRYPOINT ["node", "web/serve.ts", "--public"]
CMD ["--trust-proxy"]
