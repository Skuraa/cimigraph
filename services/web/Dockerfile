ARG NODE_IMAGE=node:22-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
ARG BUILDPLATFORM
ARG TARGETPLATFORM
ARG NPM_VERSION=11.14.1

# node:22-bookworm-slim
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS builder
ARG NPM_VERSION

WORKDIR /app
RUN npx --yes npm@${NPM_VERSION} install -g npm@${NPM_VERSION}
COPY package*.json ./
COPY shared/ ./shared/
RUN npm ci --include=dev --no-audit --no-fund
COPY . .
RUN npm run build

FROM nginx:1.28-alpine
COPY --from=builder /app/dist/ /usr/share/nginx/html/
COPY nginx.conf /etc/nginx/nginx.conf
COPY start.sh /start.sh
EXPOSE 4173
ENTRYPOINT ["sh", "/start.sh"]
