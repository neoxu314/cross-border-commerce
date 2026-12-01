FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS dependencies
WORKDIR /app
COPY package*.json ./
RUN npm ci --registry=https://registry.npmjs.org --no-audit --no-fund
FROM dependencies AS commerce
COPY apps/commerce apps/commerce
RUN npm run build:commerce && npm run build:dashboard
USER node
ENV NODE_ENV=production
ENTRYPOINT ["node","dist/commerce/main.js"]

FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS storefront-dependencies
WORKDIR /app/apps/storefront
ENV NEXT_TELEMETRY_DISABLED=1
COPY apps/storefront/package-lock.json ./
RUN node -e 'require("fs").writeFileSync("package.json",JSON.stringify(require("./package-lock.json").packages[""]))' && npm ci --libc=glibc --registry=https://registry.npmjs.org --no-audit --no-fund
FROM storefront-dependencies AS storefront
COPY packages/contracts/shop /app/packages/contracts/shop
COPY apps/storefront .
RUN npm run build
ENV NODE_ENV=production
USER node
CMD ["node","server.mjs"]
