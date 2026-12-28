FROM node:24-bookworm-slim
WORKDIR /opt/maxfo
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && install -d -o node -g node -m 0700 /var/lib/maxfo /var/lib/maxfo-backups
COPY src/cloud ./src/cloud
COPY src/kernel/store ./src/kernel/store
COPY src/shared/file-text.ts ./src/shared/
COPY src/shared/agent-templates.ts ./src/shared/
ENV NODE_ENV=production MAXFO_CLOUD_DATA=/var/lib/maxfo MAXFO_CLOUD_HOST=0.0.0.0 MAXFO_CLOUD_DB=postgres
USER node
EXPOSE 3788
CMD ["node", "src/cloud/main.ts"]
