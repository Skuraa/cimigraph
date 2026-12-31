ARG NODE_IMAGE=node:22-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
ARG BUILDPLATFORM
ARG TARGETPLATFORM
ARG NPM_VERSION=11.14.1

# node:22-bookworm-slim
FROM ${NODE_IMAGE} AS builder
ARG NPM_VERSION

WORKDIR /app

RUN npx --yes npm@${NPM_VERSION} install -g npm@${NPM_VERSION}

# Toolchain for node-gyp / native builds.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ git && rm -rf /var/lib/apt/lists/*

# Build cimigraph-shared first - cimigraph depends on it as a workspace.
COPY cimigraph-shared/package.json cimigraph-shared/package-lock.json ./cimigraph-shared/
RUN npm ci --prefix cimigraph-shared
COPY cimigraph-shared ./cimigraph-shared
RUN rm -f cimigraph-shared/tsconfig.tsbuildinfo
RUN npm run build --prefix cimigraph-shared

# Copy the full cimigraph package before installing - `npm ci` triggers
# `postinstall` (patches tree-sitter-swift, builds the vendored
# tree-sitter-proto) and `prepare` (compiles TypeScript via scripts/build.js),
# both of which need the source tree.
COPY cimigraph ./cimigraph
# Native grammars share node-addon-api build targets. Run their install
# scripts serially to avoid concurrent node-gyp writes to the same directory.
RUN npm ci --prefix cimigraph --foreground-scripts

# Drop dev dependencies for a smaller runtime layer.
RUN npm prune --omit=dev --prefix cimigraph

# `npm prune` removes anything not in package.json's dependency tree — which
# includes the VENDORED tree-sitter grammars (materialized into node_modules/ by
# postinstall, but not declared as deps) and their freshly-built native bindings.
# The enterprise worker parses repositories at runtime, so those grammars
# must survive into the runtime layer. Re-run the grammar postinstall here in the
# builder (which still has python3/make/g++ and the hoisted node-addon-api /
# node-gyp-build) to re-materialize + rebuild them after the prune. This is
# load-bearing for tree-sitter-c (a core, REQUIRED grammar now vendored, #2116):
# The runtime imports this grammar directly from the package root.
RUN npm run postinstall --prefix cimigraph

COPY enterprise/package.json enterprise/package-lock.json ./enterprise/
RUN npm ci --prefix enterprise --omit=dev --ignore-scripts --no-fund --no-audit

# -- Runtime -----------------------------------------------------------
# node:22-bookworm-slim
FROM ${NODE_IMAGE} AS runtime

# curl for the healthcheck; git for cloning; procps for watch process identity;
# ca-certificates for TLS verification; openssh-client so auto-sync SSH remotes
# can clone (git invokes `ssh`; --no-install-recommends omits it from git).
RUN apt-get update && apt-get install -y --no-install-recommends curl git procps ca-certificates openssh-client && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm \
    && rm -rf /usr/local/lib/node_modules/corepack \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

WORKDIR /app


COPY --from=builder --chown=node:node /app/cimigraph/dist ./cimigraph/dist
COPY --from=builder --chown=node:node /app/cimigraph/node_modules ./cimigraph/node_modules
COPY --from=builder --chown=node:node /app/cimigraph/package.json ./cimigraph/package.json
COPY --from=builder --chown=node:node /app/cimigraph/vendor/leiden ./cimigraph/vendor/leiden
COPY --from=builder /app/enterprise ./enterprise
COPY enterprise/src ./enterprise/src

USER node
WORKDIR /app/enterprise
ENV HOME=/home/node NODE_ENV=production PORT=8080
EXPOSE 8080
CMD ["node", "src/index-worker.js"]
