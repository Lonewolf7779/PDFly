FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY client/package.json ./client/package.json
COPY server/package.json ./server/package.json
RUN npm ci
COPY . .
RUN npm run build

FROM node:26-bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
ENV PORT=3001
ENV HOST=0.0.0.0
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node client/package.json ./client/package.json
COPY --chown=node:node server/package.json ./server/package.json
RUN npm ci --omit=dev && npm cache clean --force \
  && mkdir -p /app/.data/storage /tmp/pdfly-storage \
  && chown -R node:node /app/.data /tmp/pdfly-storage
COPY --chown=node:node --from=build /app/client/dist ./client/dist
COPY --chown=node:node --from=build /app/server/dist ./server/dist
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/dist/index.js"]
