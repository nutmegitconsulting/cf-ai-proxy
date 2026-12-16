import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CATALOG_CACHE_TTL_MS,
  CATALOG_KV_KEY,
  CuratedModel,
  formatModelsResponse,
  loadCatalog,
  parseCatalogJson,
  resetCatalogCache,
} from "../src/catalog";
import worker, { Env } from "../src/index";
import {
  loadUserRules,
  parseUsersJson,
  resetUsersCache,
  resolveUserRoute,
  USERS_CACHE_TTL_MS,
  USERS_KV_KEY,
  UserGatewayRule,
} from "../src/users";

function createMockKv(initial: Record<string, string | Error> = {}) {
  const store = new Map<string, string | Error>(Object.entries(initial));
  const get = vi.fn(async (key: string) => {
    const val = store.get(key);
    if (val instanceof Error) throw val;
    return val ?? null;
  });
  const put = vi.fn(async (key: string, value: string) => {
    store.set(key, value);
  });
  return {
    kv: { get, put } as unknown as KVNamespace,
    get,
    put,
    store,
  };
}

const SAMPLE_CATALOG: CuratedModel[] = [
  {
    id: "claude-sonnet",
    owned_by: "anthropic",
    upstream_model: "anthropic/claude-sonnet-4-5",
    context_length: 200000,
  },
  {
    id: "gpt-4o-mini",
    owned_by: "openai",
  },
];

function createEnv(overrides: Partial<Env> = {}, kvInitial?: Record<string, string | Error>): Env {
  const { kv } = createMockKv(
    kvInitial ?? {
      [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
    }
  );
  return {
    MODEL_CATALOG_KV: kv,
    AI_GATEWAY_ACCOUNT_ID: "acct",
    AI_GATEWAY_DEFAULT_ID: "gw",
    AI_GATEWAY_BASE_URL: "https://gateway.ai.cloudflare.com/v1/acct/gw/compat/",
    CLOUDFLARE_AI_API_TOKEN: "cf-secret-token-123",
    DEFAULT_MODEL_CATALOG_JSON: JSON.stringify([{ id: "fallback-model", owned_by: "local" }]),
    ...overrides,
  };
}

describe("catalog", () => {
  beforeEach(() => {
    resetCatalogCache();
    resetUsersCache();
  });

  it("parses valid models, skips invalid entries, and deduplicates by id", () => {
    const raw = JSON.stringify([
      { id: "m1", owned_by: "org1", upstream_model: "up/m1", context_length: 8192 },
      { id: "m1", owned_by: "duplicate-ignored" },
      { id: "", owned_by: "missing-id" },
      { id: "no-owner" },
      "not-an-object",
      { id: "m2", owned_by: "org2", context_length: -5 },
    ]);
    expect(parseCatalogJson(raw)).toEqual([
      { id: "m1", owned_by: "org1", upstream_model: "up/m1", context_length: 8192 },
      { id: "m2", owned_by: "org2" },
    ]);
  });

  it("caches KV catalog for 30s and refreshes after TTL", async () => {
    const mock = createMockKv({
      [CATALOG_KV_KEY]: JSON.stringify([{ id: "v1", owned_by: "o1" }]),
    });
    const env = createEnv({ MODEL_CATALOG_KV: mock.kv });

    const first = await loadCatalog(env, 1_000);
    expect(first).toEqual([{ id: "v1", owned_by: "o1" }]);
    expect(mock.get).toHaveBeenCalledTimes(1);

    mock.store.set(CATALOG_KV_KEY, JSON.stringify([{ id: "v2", owned_by: "o2" }]));
    const cached = await loadCatalog(env, 1_000 + CATALOG_CACHE_TTL_MS - 1);
    expect(cached).toEqual([{ id: "v1", owned_by: "o1" }]);
    expect(mock.get).toHaveBeenCalledTimes(1);

    const refreshed = await loadCatalog(env, 1_000 + CATALOG_CACHE_TTL_MS);
    expect(refreshed).toEqual([{ id: "v2", owned_by: "o2" }]);
    expect(mock.get).toHaveBeenCalledTimes(2);
  });

  it("falls back to DEFAULT_MODEL_CATALOG_JSON when KV is null, invalid, or throws", async () => {
    const fallback = JSON.stringify([{ id: "fb", owned_by: "fallback" }]);

    const nullKv = createMockKv();
    expect(
      await loadCatalog(createEnv({ MODEL_CATALOG_KV: nullKv.kv, DEFAULT_MODEL_CATALOG_JSON: fallback }))
    ).toEqual([{ id: "fb", owned_by: "fallback" }]);

    resetCatalogCache();
    const badJsonKv = createMockKv({ [CATALOG_KV_KEY]: "{not-json" });
    expect(
      await loadCatalog(
        createEnv({ MODEL_CATALOG_KV: badJsonKv.kv, DEFAULT_MODEL_CATALOG_JSON: fallback })
      )
    ).toEqual([{ id: "fb", owned_by: "fallback" }]);

    resetCatalogCache();
    const errKv = createMockKv({ [CATALOG_KV_KEY]: new Error("KV unavailable") });
    expect(
      await loadCatalog(createEnv({ MODEL_CATALOG_KV: errKv.kv, DEFAULT_MODEL_CATALOG_JSON: fallback }))
    ).toEqual([{ id: "fb", owned_by: "fallback" }]);
  });

  it("formats /v1/models without leaking upstream_model", () => {
    const formatted = formatModelsResponse(SAMPLE_CATALOG);
    expect(formatted).toEqual({
      object: "list",
      data: [
        { id: "claude-sonnet", object: "model", owned_by: "anthropic", context_length: 200000 },
        { id: "gpt-4o-mini", object: "model", owned_by: "openai" },
      ],
    });
    expect(JSON.stringify(formatted)).not.toContain("anthropic/claude-sonnet-4-5");
  });
});

describe("users & gateway routing", () => {
  beforeEach(() => {
    resetUsersCache();
  });

  it("parses user rules, caches for 30s, and resolves per-user routes", async () => {
    const rules: UserGatewayRule[] = [
      {
        user: "sub-alice",
        label: "alice@example.com",
        gateway_id: "alice-gw",
        extra_headers: { "x-team": "alpha" },
      },
      {
        user: "sub-bob",
        gateway_base_url: "https://custom.gw.example/v1/compat/",
      },
      {
        user: "sub-disabled",
        disabled: true,
      },
    ];

    const parsed = parseUsersJson(JSON.stringify(rules));
    expect(parsed).toHaveLength(3);

    const mock = createMockKv({ [USERS_KV_KEY]: JSON.stringify(rules) });
    const env = createEnv({ MODEL_CATALOG_KV: mock.kv });

    const loaded1 = await loadUserRules(env, 10_000);
    expect(loaded1).toHaveLength(3);
    expect(mock.get).toHaveBeenCalledTimes(1);

    await loadUserRules(env, 10_000 + USERS_CACHE_TTL_MS - 1);
    expect(mock.get).toHaveBeenCalledTimes(1);

    await loadUserRules(env, 10_000 + USERS_CACHE_TTL_MS);
    expect(mock.get).toHaveBeenCalledTimes(2);

    expect(resolveUserRoute("sub-alice", loaded1, env)).toEqual({
      allowed: true,
      user: "sub-alice",
      label: "alice@example.com",
      gateway: "alice-gw",
      baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/alice-gw/compat",
      extraHeaders: { "x-team": "alpha" },
    });

    expect(resolveUserRoute("sub-bob", loaded1, env)).toEqual({
      allowed: true,
      user: "sub-bob",
      gateway: "custom",
      baseUrl: "https://custom.gw.example/v1/compat",
      extraHeaders: {},
    });

    expect(resolveUserRoute("sub-disabled", loaded1, env)).toEqual({
      allowed: false,
      reason: "disabled",
    });

    expect(resolveUserRoute("sub-default", loaded1, env)).toEqual({
      allowed: true,
      user: "sub-default",
      gateway: "gw",
      baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/compat",
      extraHeaders: {},
    });
  });
});

describe("cf-ai-proxy worker", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetCatalogCache();
    resetUsersCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("GET /v1/models returns curated OpenAI model list", async () => {
    const env = createEnv();
    const res = await worker.fetch(new Request("https://cf-aig-proxy.dev/v1/models"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    const json = (await res.json()) as { object: string; data: Array<Record<string, unknown>> };
    expect(json.object).toBe("list");
    expect(json.data.map((m) => m.id)).toEqual(["claude-sonnet", "gpt-4o-mini"]);
    expect(json.data[0].upstream_model).toBeUndefined();
  });

  it("blocks disabled users with 403 on /v1/models and /v1/chat/completions", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const env = createEnv(
      {},
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [USERS_KV_KEY]: JSON.stringify([{ user: "sub-blocked", disabled: true }]),
      }
    );

    const modelsRes = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/models", {
        headers: { "X-AF-User": "sub-blocked" },
      }),
      env
    );
    expect(modelsRes.status).toBe(403);

    const chatRes = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-User": "sub-blocked" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      }),
      env
    );
    expect(chatRes.status).toBe(403);
    expect(await chatRes.json()).toEqual({
      error: { message: "user is disabled", type: "invalid_request_error" },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("blocks unlisted models with 403 and does not call upstream fetch", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const env = createEnv();
    const res = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-AF-User": "user-123",
          "X-AF-Surface": "vscode",
        },
        body: JSON.stringify({
          model: "unapproved-expensive-model",
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
      env
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: {
        message: "model not allowed",
        type: "invalid_request_error",
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("routes to per-user gateway, rewrites upstream_model, strips client auth, and forwards verified user headers + extra_headers", async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(JSON.stringify({ id: "chatcmpl-1", choices: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const env = createEnv(
      {},
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [USERS_KV_KEY]: JSON.stringify([
          {
            user: "sub-abc",
            label: "alice@example.com",
            gateway_id: "alice-gw",
            extra_headers: {
              "x-custom-tag": "vip",
              Authorization: "Bearer should-not-override",
            },
          },
        ]),
      }
    );

    const res = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer client-spoofed-token",
          "X-AF-User": "sub-abc",
          "X-AF-Surface": "hermes",
        },
        body: JSON.stringify({
          model: "claude-sonnet",
          messages: [{ role: "user", content: "hello" }],
          temperature: 0.2,
        }),
      }),
      env
    );

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const [targetUrl, init] = fetchSpy.mock.calls[0];
    expect(targetUrl).toBe(
      "https://gateway.ai.cloudflare.com/v1/acct/alice-gw/compat/chat/completions"
    );
    expect(init?.method).toBe("POST");

    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer cf-secret-token-123");
    expect(headers.get("cf-aig-metadata")).toBe(
      JSON.stringify({
        user: "sub-abc",
        label: "alice@example.com",
        surface: "hermes",
        gateway: "alice-gw",
      })
    );
    expect(headers.get("X-AF-User")).toBe("sub-abc");
    expect(headers.get("X-AF-User-Label")).toBe("alice@example.com");
    expect(headers.get("X-AF-Surface")).toBe("hermes");
    expect(headers.get("x-custom-tag")).toBe("vip");

    const sentBody = JSON.parse(init?.body as string);
    expect(sentBody.model).toBe("anthropic/claude-sonnet-4-5");
    expect(sentBody.temperature).toBe(0.2);
  });

  it("proxies POST /v1/responses and streams SSE responses straight through", async () => {
    const encoder = new TextEncoder();
    const sseStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"delta":"hi"}\n\n'));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });

    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(sseStream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "x-request-id": "req-999",
        },
      });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const env = createEnv();
    const res = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/responses", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "X-AF-User": "sub-xyz",
          "X-AF-Surface": "vscode",
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          input: "hello",
          stream: true,
        }),
      }),
      env
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    expect(res.headers.get("x-request-id")).toBe("req-999");

    const text = await res.text();
    expect(text).toContain('data: {"delta":"hi"}');
    expect(text).toContain("data: [DONE]");

    const [targetUrl, init] = fetchSpy.mock.calls[0];
    expect(targetUrl).toBe("https://gateway.ai.cloudflare.com/v1/acct/gw/compat/responses");
    const headers = new Headers(init?.headers);
    expect(headers.get("cf-aig-metadata")).toBe(
      JSON.stringify({ user: "sub-xyz", surface: "vscode", gateway: "gw" })
    );
    expect(headers.get("X-AF-User")).toBe("sub-xyz");
    expect(headers.get("X-AF-User-Label")).toBeNull();
    expect(headers.get("X-AF-Surface")).toBe("vscode");
    expect(headers.get("Accept")).toBe("text/event-stream");
    expect(JSON.parse(init?.body as string).model).toBe("gpt-4o-mini");
  });

  it("returns 400 on invalid JSON or missing model, and 404 on unknown routes", async () => {
    const env = createEnv();

    const notFound = await worker.fetch(new Request("https://cf-aig-proxy.dev/unknown"), env);
    expect(notFound.status).toBe(404);

    const wrongMethod = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", { method: "GET" }),
      env
    );
    expect(wrongMethod.status).toBe(404);

    const badJson = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        body: "{bad",
      }),
      env
    );
    expect(badJson.status).toBe(400);

    const missingModel = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/responses", {
        method: "POST",
        body: JSON.stringify({ input: "hi" }),
      }),
      env
    );
    expect(missingModel.status).toBe(400);
  });
});

describe("admin UI (/admin/*)", () => {
  beforeEach(() => {
    resetCatalogCache();
    resetUsersCache();
  });

  it("rejects /admin and /admin/* with 403 unless X-AF-Admin: 1 is present", async () => {
    const env = createEnv();

    const res1 = await worker.fetch(new Request("https://cf-aig-proxy.dev/admin"), env);
    expect(res1.status).toBe(403);

    const res2 = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/admin/users", {
        headers: { "X-AF-Admin": "0" },
      }),
      env
    );
    expect(res2.status).toBe(403);
  });

  it("renders /admin/users with X-AF-Admin-Prefix and supports KV CRUD", async () => {
    const mock = createMockKv({ [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG) });
    const env = createEnv({ MODEL_CATALOG_KV: mock.kv });

    const getRes = await worker.fetch(
      new Request("http://internal/admin/users", {
        headers: {
          "X-AF-Admin": "1",
          "X-AF-Admin-Prefix": "/__af/admin/ai",
        },
      }),
      env
    );
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    expect(html).toContain('href="/__af/admin/ai/users"');
    expect(html).toContain('href="/__af/admin/ai/models"');
    expect(html).toContain('action="/__af/admin/ai/users"');

    const form = new FormData();
    form.set("action", "save");
    form.set("user", "sub-new");
    form.set("label", "new@example.com");
    form.set("gateway_id", "new-gw");
    form.set("extra_headers", "x-org: acme");
    form.set("disabled", "1");

    const postRes = await worker.fetch(
      new Request("http://internal/admin/users", {
        method: "POST",
        headers: {
          "X-AF-Admin": "1",
          "X-AF-Admin-Prefix": "/__af/admin/ai",
        },
        body: form,
      }),
      env
    );
    expect(postRes.status).toBe(303);
    expect(postRes.headers.get("Location")).toBe("/__af/admin/ai/users?saved=1");

    const saved = JSON.parse(mock.store.get(USERS_KV_KEY) as string);
    expect(saved).toEqual([
      {
        user: "sub-new",
        label: "new@example.com",
        gateway_id: "new-gw",
        extra_headers: { "x-org": "acme" },
        disabled: true,
      },
    ]);

    const delForm = new FormData();
    delForm.set("action", "delete");
    delForm.set("user", "sub-new");

    const delRes = await worker.fetch(
      new Request("http://internal/admin/users", {
        method: "POST",
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
        body: delForm,
      }),
      env
    );
    expect(delRes.status).toBe(303);
    expect(delRes.headers.get("Location")).toBe("/__af/admin/ai/users?deleted=1");
    expect(JSON.parse(mock.store.get(USERS_KV_KEY) as string)).toEqual([]);
  });

  it("validates and saves models.json via /admin/models and busts cache", async () => {
    const mock = createMockKv({ [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG) });
    const env = createEnv({ MODEL_CATALOG_KV: mock.kv });

    // Prime cache
    await loadCatalog(env);

    const badForm = new FormData();
    badForm.set("catalog_json", "{invalid");
    const badRes = await worker.fetch(
      new Request("http://internal/admin/models", {
        method: "POST",
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
        body: badForm,
      }),
      env
    );
    expect(badRes.status).toBe(400);

    const goodForm = new FormData();
    goodForm.set(
      "catalog_json",
      JSON.stringify([{ id: "new-model", owned_by: "anthropic", context_length: 100000 }])
    );
    const goodRes = await worker.fetch(
      new Request("http://internal/admin/models", {
        method: "POST",
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
        body: goodForm,
      }),
      env
    );
    expect(goodRes.status).toBe(303);
    expect(goodRes.headers.get("Location")).toBe("/__af/admin/ai/models?saved=1");

    const refreshed = await loadCatalog(env);
    expect(refreshed).toEqual([
      { id: "new-model", owned_by: "anthropic", context_length: 100000 },
    ]);
  });
});
