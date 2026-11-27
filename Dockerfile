FROM node:24-bookworm-slim AS timeline-web
WORKDIR /build
COPY timeline-web/package*.json ./
RUN npm ci --no-audit
COPY timeline-web/index.html timeline-web/tsconfig.json ./
COPY timeline-web/src ./src
RUN npm run build

FROM node:24-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-noto-cjk espeak-ng \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/lib/storypilot && chown node:node /var/lib/storypilot
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --from=timeline-web --chown=node:node /build/dist ./timeline-web/dist
COPY --chown=node:node scripts/backup.mjs ./scripts/backup.mjs
COPY --chown=node:node scripts/task-monitor.mjs ./scripts/task-monitor.mjs
COPY --chown=node:node scripts/invite.mjs ./scripts/invite.mjs
COPY --chown=node:node scripts/account.mjs ./scripts/account.mjs
USER node
ENV NODE_ENV=production STORYPILOT_DATA_DIR=/var/lib/storypilot
EXPOSE 47831
CMD ["node","--disable-warning=ExperimentalWarning","src/server.mjs"]
