# Deployment

[Back to cimigraph](../README.md)

## Deploy to Render

Deploy cimigraph in one click:

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Skuraa/cimigraph)

The Blueprint creates two services. `cimigraph-server` runs `cimigraph serve` as a private service: no public URL, reachable only over Render's private network, with a persistent disk for indexes and cloned repos. `cimigraph-web` is the public one. It serves the UI and reverse-proxies `/api/*` to the server, so the browser talks to a single origin.

At the Blueprint's defaults this runs about **$35/month**: $25 for the server's `standard` instance, $7 for the web service's `starter` instance, and $2.50 for the 10 GB disk. See [Render's pricing](https://render.com/pricing) for other plans.

The deploy generates an access token, and the UI asks for it on first use:

1. Open the `cimigraph-web` service in your [Render dashboard](https://dashboard.render.com/).
2. Copy `CIMIGRAPH_SERVE_AUTH_TOKEN` from its **Environment** tab.
3. Load the site and paste the token into the prompt (or the settings panel).

Every `/api/*` request carries that token as a header, and the proxy answers `401` without it. The browser keeps it in `sessionStorage`, so a new tab asks again. To rotate it, edit the environment variable and redeploy.

The proxy strips `Origin` before forwarding, so the server's CSRF guard does nothing for proxied traffic; it passes `Origin`-less requests through by design. The token is the only control on this deploy, not a second layer behind the guard. Anyone holding it can read every indexed repo. See [SECURITY.md](../SECURITY.md#hosted-deploys-on-render).

Indexing is memory-bound. If `cimigraph-server` runs out of memory on a large repo, raise its `plan`, which sets available RAM: `standard` is 2 GB, `pro` is 4 GB. Raise `sizeGB` only if the disk fills with clones and indexes.

## Deploy to RepoCloud

[![Deploy on RepoCloud](https://d16t0pc4846x52.cloudfront.net/deploylobe.svg)](https://repocloud.io/details/cimigraph/)

## Docker

For the knowledge base API and Kubernetes deployment, see the [enterprise deployment guide](enterprise/deployment.md).

Build the server and web UI locally from the repository root. These commands use the local images without contacting a registry for the application images.

```bash
export SERVER_IMAGE=cimigraph-cli:local WEB_IMAGE=cimigraph-web:local
docker build -f Dockerfile.cli -t "$SERVER_IMAGE" .
docker build -f Dockerfile.web -t "$WEB_IMAGE" .
docker compose up -d --pull never
```

The API listens on `http://localhost:4747` and the web UI on `http://localhost:4173`.

A named volume (`cimigraph-data`) persists the global registry, indexes, and cloned repos at `/data/cimigraph` inside the server container. To make repos on your host machine indexable, set `WORKSPACE_DIR` before bringing the stack up:

```bash
WORKSPACE_DIR=$HOME/code docker compose up -d
# Inside the server container the directory is mounted read-only at /workspace.
docker compose exec cimigraph-server cimigraph index /workspace/my-repo
```

## Direct docker run & env file

```bash
# Server
docker run --rm -d \
  --name cimigraph-server \
  -p 4747:4747 \
  -v cimigraph-data:/data/cimigraph \
  cimigraph-cli:local

# Web UI
docker run --rm -d \
  --name cimigraph-web \
  -p 4173:4173 \
  cimigraph-web:local
```

Optional env file (override image tags, container names, ports, workspace dir):

```bash
cp .env.example .env
docker compose --env-file .env up -d
```

<details>
<summary><strong>Same-origin API behind a reverse proxy</strong></summary>

`CIMIGRAPH_BACKEND_URL` is normally an absolute URL, which ties the UI to one API hostname. Set it to `/` instead and the browser calls the API on the origin that served the page — so one `cimigraph-web` container can be reached on several hostnames (an internal `*.localhost` name and a public one, say) as long as `/api/*` is served next to the UI on each of them. A path such as `/cimigraph` works the same way for an API mounted under a prefix.

`/api/*` goes through the web container's own proxy: give `cimigraph-web` `CIMIGRAPH_UPSTREAM_URL=http://cimigraph-server:4747` and a `CIMIGRAPH_SERVE_AUTH_TOKEN`; it forwards `/api/*` to the server and ends the browser origin there, so the server's CORS allowlist never sees the public hostnames. The UI asks for the token once. With Traefik, one router for the whole UI is enough:

```yaml
services:
  cimigraph-web:
    environment:
      - CIMIGRAPH_BACKEND_URL=/
      - CIMIGRAPH_UPSTREAM_URL=http://cimigraph-server:4747
      - CIMIGRAPH_SERVE_AUTH_TOKEN=${CIMIGRAPH_SERVE_AUTH_TOKEN}
    labels:
      - traefik.http.routers.cimigraph.rule=Host(`cimigraph.example.com`) || Host(`cimigraph.localhost`)
      - traefik.http.services.cimigraph.loadbalancer.server.port=4173
```

Routing `/api/*` straight to `cimigraph serve` on a public hostname is not supported: `serve` has no authentication of its own yet, and it refuses to start with `CIMIGRAPH_PUBLIC_ORIGIN` set until it does. Reach it through the proxy above.

</details>

Files:

- [Dockerfile.web](../Dockerfile.web) — builds `cimigraph-shared` and `cimigraph-web`, then serves the production frontend.
- [Dockerfile.cli](../Dockerfile.cli) — builds the CLI/server (with its native deps) and runs `cimigraph serve --host 0.0.0.0`. Local embeddings are **not** in the image (`onnxruntime-node` is opt-in; runtime npm is stripped). Bind-mount a prefix or set `CIMIGRAPH_EMBEDDING_URL`.
- [docker-compose.yaml](../docker-compose.yaml) — starts both images side by side.
- [.env.example](../.env.example) — overrides for image names, container names, ports, and the workspace mount.

## Signing and verifying images

The [reference workflow](../.github/reference-workflows/docker.yml) illustrates how to sign images with [Cosign][cosign-keyless] and publish build provenance. To use it, configure the registries and enable the workflow in your own release pipeline. Set `DOCKERHUB_NAMESPACE` to the Docker Hub account or organization that owns the mirror.

Verify a released image against the expected workflow identity and tag before deploying it. Set `IMAGE` to the fully qualified image reference with its digest, and `TAG` to the corresponding release tag.

```bash
cosign verify "$IMAGE" \
  --certificate-identity "https://github.com/Skuraa/cimigraph/.github/workflows/docker.yml@refs/tags/$TAG" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
cosign download attestation "$IMAGE"
```

For Kubernetes, configure your admission policy to match your registry and workflow identity. See the [Sigstore policy controller][policy-controller] for details.

[cosign-keyless]: https://docs.sigstore.dev/cosign/signing/overview/
[policy-controller]: https://docs.sigstore.dev/policy-controller/overview/

## Run the frontend locally

```bash
git clone https://github.com/Skuraa/cimigraph.git
cd cimigraph/cimigraph-web && npm install
# Compile sibling cimigraph-shared with this package's TypeScript 7 (do not npm ci shared).
cd ../cimigraph-shared && node ../cimigraph-web/node_modules/typescript/lib/tsc.js
cd ../cimigraph-web && npm run dev
# Then in another terminal, start the backend the frontend connects to:
npx cimigraph@latest serve
```
