# cf-ai-proxy

Private, zero-public-ingress Cloudflare Worker (`workers_dev: false`, `preview_urls: false`) that acts as a curated OpenAI-compatible AI Gateway proxy for `cf-dev-sandbox` (`vscode`) and `agent-flare` (`hermes`).

## Features

- **Zero public exposure:** No `workers.dev` or public routes; reached only over Cloudflare Service Bindings (`interceptOutboundHttps("cf-aig-proxy.dev", ...)`).
- **Curated model allowlist:** `GET /v1/models` returns only approved models from `models.json` in `MODEL_CATALOG_KV` (30s in-memory cache + `DEFAULT_MODEL_CATALOG_JSON` fallback). Unlisted models on `POST /v1/chat/completions` and `POST /v1/responses` are rejected with `403`.
- **Layered inheritance (`User Override > Resolved Team > Base Config`):**
  - **Base Config** (`base.json` + `secret:base` in KV): Global fallback AI Gateway and encrypted token.
  - **Teams & Assignments** (`teams.json`, `assignments.json`, `secret:team:<id>`): Group users by `users` map, email `domains` map, or `default`, with optional per-team model subsets and gateways.
  - **User Rules** (`users.json` + `secret:user:<user>`): Per-user team overrides, custom gateways, encrypted token overrides, `extra_headers`, and instant `disabled` kill switch.
- **Encrypted tokens at rest:** Per-user, per-team, and base AI Gateway API tokens are encrypted with AES-256-GCM + HKDF-SHA256 using `MASTER_KEY` (with the KV key bound as AAD). Plaintext tokens are never displayed in `/admin`.
- **Verified upstream metadata:** Strips client `Authorization` and stamps `cf-aig-metadata` (`user`, `label`, `team`, `surface`, `gateway`), `X-AF-User`, `X-AF-User-Label`, and `X-AF-Surface`.

## Standalone Setup

### 1. Generate `MASTER_KEY`

Generate a 32+ character random key:

```bash
openssl rand -base64 48
```

### 2. Create `MODEL_CATALOG_KV`

```bash
npx wrangler kv namespace create cf-ai-proxy-catalog
```

Record the returned KV namespace ID for `AI_PROXY_KV_ID`.

### 3. Configure GitHub Actions (**Secrets Only**)

All configuration in `.github/workflows/deploy-dev.yml` is read exclusively from `${{ secrets.* }}` (never GitHub Variables / `${{ vars.* }}`). Set these secrets in your GitHub `development` environment:

| Secret | Required | Description |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Yes | Cloudflare API token with Workers + KV edit permissions |
| `CLOUDFLARE_ACCOUNT_ID` | Yes | Cloudflare Account ID |
| `AI_PROXY_KV_ID` | Yes | KV namespace ID for `MODEL_CATALOG_KV` |
| `MASTER_KEY` | Yes | AES-256-GCM master key (`openssl rand -base64 48`) |
| `AI_PROXY_WORKER_NAME` | No | Worker name (defaults to `dev-cf-ai-proxy`) |
| `AI_GATEWAY_ACCOUNT_ID` | No | Account ID used when building `gateway_id` URLs |
| `AI_GATEWAY_DEFAULT_ID` | No | Fallback AI Gateway slug |
| `AI_GATEWAY_BASE_URL` | No | Explicit fallback compat URL |

### 4. Manage Configuration in `/admin`

When mounted behind `agent-flare` at `/__af/admin/ai` (or called directly with `X-AF-Admin: 1`):

- **Base Config (`/admin/base`):** Set the global fallback gateway and encrypted `secret:base` AI Gateway token.
- **Teams (`/admin/teams`):** Create teams, set team gateways/tokens/model subsets, and edit `assignments.json`.
- **Users (`/admin/users`):** Inspect each user's effective team, gateway, and token source (`user` / `team` / `base` / `none`), and set per-user overrides or `disabled`.
- **Models (`/admin/models`):** Live-edit `models.json` in KV (validated before saving; immediately clears the 30s cache).

## Development

```bash
npm install
npm test
npm run check
```
