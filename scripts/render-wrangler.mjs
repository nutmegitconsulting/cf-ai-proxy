#!/usr/bin/env node
// Renders a deployable wrangler.local.jsonc from wrangler.jsonc, injecting the
// MODEL_CATALOG_KV namespace ID and optional worker name / AI Gateway vars.
//
// Usage:
//   node scripts/render-wrangler.mjs [--config wrangler.jsonc] [--out wrangler.local.jsonc]
//
// Environment variables:
//   AI_PROXY_WORKER_NAME   optional Worker name (CLI default: "dev-cf-ai-proxy")
//   AI_PROXY_KV_ID         required KV namespace ID for MODEL_CATALOG_KV
//   AI_GATEWAY_ACCOUNT_ID  optional Cloudflare account ID for AI Gateway
//   AI_GATEWAY_DEFAULT_ID  optional default AI Gateway slug
//   AI_GATEWAY_BASE_URL    optional full AI Gateway compat base URL

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WORKER_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const KV_PLACEHOLDER = "REPLACE_WITH_KV_NAMESPACE_ID";

function replaceJsonStringField(text, key, value) {
  const re = new RegExp(`("${key}"\\s*:\\s*)"[^"]*"`);
  if (!re.test(text)) {
    throw new Error(`template does not contain "${key}"`);
  }
  return text.replace(re, `$1${JSON.stringify(value)}`);
}

export function renderWranglerConfig(templateText, options = {}) {
  const kvId = (options.kvId ?? "").trim();
  if (!kvId || kvId === KV_PLACEHOLDER) {
    throw new Error("AI_PROXY_KV_ID is required to render wrangler config");
  }
  if (!templateText.includes(KV_PLACEHOLDER)) {
    throw new Error(`template does not contain ${KV_PLACEHOLDER}`);
  }

  let out = templateText.replace(KV_PLACEHOLDER, kvId);

  const workerName = (options.workerName ?? "").trim();
  if (workerName) {
    if (!WORKER_RE.test(workerName)) {
      throw new Error(`AI_PROXY_WORKER_NAME "${workerName}" is invalid`);
    }
    out = replaceJsonStringField(out, "name", workerName);
  }

  const accountId = (options.accountId ?? "").trim();
  if (accountId) {
    out = replaceJsonStringField(out, "AI_GATEWAY_ACCOUNT_ID", accountId);
  }

  const defaultId = (options.defaultId ?? "").trim();
  if (defaultId) {
    out = replaceJsonStringField(out, "AI_GATEWAY_DEFAULT_ID", defaultId);
  }

  const explicitBaseUrl = (options.baseUrl ?? "").trim().replace(/\/+$/, "");
  if (explicitBaseUrl) {
    if (!/^https:\/\/[^\s"]+$/i.test(explicitBaseUrl)) {
      throw new Error(`AI_GATEWAY_BASE_URL "${explicitBaseUrl}" must be an https:// URL`);
    }
    out = replaceJsonStringField(out, "AI_GATEWAY_BASE_URL", explicitBaseUrl);
  } else if (accountId && defaultId) {
    const computed = `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(accountId)}/${encodeURIComponent(defaultId)}/compat`;
    out = replaceJsonStringField(out, "AI_GATEWAY_BASE_URL", computed);
  }

  return out;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config" && argv[i + 1]) {
      args.config = argv[++i];
    } else if (argv[i] === "--out" && argv[i + 1]) {
      args.out = argv[++i];
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const input = args.config || "wrangler.jsonc";
    const output = args.out || "wrangler.local.jsonc";
    const workerName = process.env.AI_PROXY_WORKER_NAME || "dev-cf-ai-proxy";
    const rendered = renderWranglerConfig(readFileSync(input, "utf8"), {
      workerName,
      kvId: process.env.AI_PROXY_KV_ID || "",
      accountId: process.env.AI_GATEWAY_ACCOUNT_ID || "",
      defaultId: process.env.AI_GATEWAY_DEFAULT_ID || "",
      baseUrl: process.env.AI_GATEWAY_BASE_URL || "",
    });
    writeFileSync(output, rendered);
    console.log(`wrote ${output} from ${input} (worker: ${workerName})`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
