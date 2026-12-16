import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderWranglerConfig } from "../scripts/render-wrangler.mjs";

const template = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");

describe("render-wrangler", () => {
  it("throws when AI_PROXY_KV_ID is missing", () => {
    expect(() => renderWranglerConfig(template, {})).toThrow(/AI_PROXY_KV_ID/);
  });

  it("renders wrangler.local.jsonc with KV id, worker name, and computed AI Gateway URL", () => {
    const out = renderWranglerConfig(template, {
      workerName: "dev-cf-ai-proxy",
      kvId: "0123456789abcdef0123456789abcdef",
      accountId: "acct-123",
      defaultId: "gw-dev",
    });

    expect(out).toContain('"name": "dev-cf-ai-proxy"');
    expect(out).toContain('"workers_dev": false');
    expect(out).toContain('"preview_urls": false');
    expect(out).toContain('"id": "0123456789abcdef0123456789abcdef"');
    expect(out).toContain('"AI_GATEWAY_ACCOUNT_ID": "acct-123"');
    expect(out).toContain('"AI_GATEWAY_DEFAULT_ID": "gw-dev"');
    expect(out).toContain(
      '"AI_GATEWAY_BASE_URL": "https://gateway.ai.cloudflare.com/v1/acct-123/gw-dev/compat"'
    );
    expect(out).not.toContain("REPLACE_WITH_KV_NAMESPACE_ID");
  });

  it("respects explicit AI_GATEWAY_BASE_URL and validates inputs", () => {
    const out = renderWranglerConfig(template, {
      kvId: "kv-999",
      accountId: "acct-1",
      defaultId: "gw-1",
      baseUrl: "https://custom.gateway.example/v1/compat/",
    });
    expect(out).toContain('"AI_GATEWAY_BASE_URL": "https://custom.gateway.example/v1/compat"');

    expect(() =>
      renderWranglerConfig(template, { kvId: "kv-999", workerName: "Invalid_Name" })
    ).toThrow(/AI_PROXY_WORKER_NAME/);

    expect(() =>
      renderWranglerConfig(template, { kvId: "kv-999", baseUrl: "http://insecure.example" })
    ).toThrow(/AI_GATEWAY_BASE_URL/);
  });
});
