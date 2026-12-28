FROM node:24-bookworm-slim
WORKDIR /opt/maxfo
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && mkdir -p /var/lib/maxfo && chown node:node /var/lib/maxfo
COPY src/cloud ./src/cloud
COPY src/kernel/store ./src/kernel/store
ENV NODE_ENV=production MAXFO_CLOUD_DATA=/var/lib/maxfo MAXFO_CLOUD_HOST=0.0.0.0 MAXFO_CLOUD_DB=postgres
USER node
EXPOSE 3788
CMD ["node", "src/cloud/main.ts"]
