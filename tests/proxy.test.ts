import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePrefix } from "../src/admin";
import {
  CATALOG_CACHE_TTL_MS,
  CATALOG_KV_KEY,
  CuratedModel,
  formatModelsResponse,
  loadCatalog,
  parseCatalogJson,
  resetCatalogCache,
} from "../src/catalog";
import {
  ASSIGNMENTS_KV_KEY,
  BASE_KV_KEY,
  isValidHttpsUrl,
  pickGateway,
  resetAssignmentsCache,
  resetBaseCache,
  resolveEffective,
} from "../src/effective";
import worker, { Env, MAX_INFERENCE_BODY_BYTES } from "../src/index";
import {
  baseSecretKey,
  putSealedToken,
  seal,
  teamSecretKey,
  unseal,
  userSecretKey,
} from "../src/secrets";
import {
  loadTeams,
  parseTeamsJson,
  resetTeamsCache,
  resolveTeam,
  TEAMS_KV_KEY,
  TeamRule,
} from "../src/teams";
import {
  loadUserRules,
  parseUsersJson,
  resetUsersCache,
  resolveUserRoute,
  USERS_CACHE_TTL_MS,
  USERS_KV_KEY,
  UserGatewayRule,
} from "../src/users";

const TEST_MASTER_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef";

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
  const del = vi.fn(async (key: string) => {
    store.delete(key);
  });
  return {
    kv: { get, put, delete: del } as unknown as KVNamespace,
    get,
    put,
    del,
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

const DEFAULT_TEAM: TeamRule = {
  id: "default",
  name: "Default Team",
  gateway_id: "gw",
  is_default: true,
};

async function createEnv(
  overrides: Partial<Env> = {},
  kvInitial?: Record<string, string | Error>,
  seedDefaultToken = true
): Promise<{ env: Env; mock: ReturnType<typeof createMockKv> }> {
  const mock = createMockKv(
    kvInitial ?? {
      [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
      [TEAMS_KV_KEY]: JSON.stringify([DEFAULT_TEAM]),
    }
  );
  if (seedDefaultToken && !mock.store.has(teamSecretKey("default"))) {
    mock.store.set(
      teamSecretKey("default"),
      await seal(TEST_MASTER_KEY, teamSecretKey("default"), "team-default-token")
    );
  }
  return {
    mock,
    env: {
      MODEL_CATALOG_KV: mock.kv,
      AI_GATEWAY_ACCOUNT_ID: "acct",
      AI_GATEWAY_DEFAULT_ID: "gw",
      AI_GATEWAY_BASE_URL: "https://gateway.ai.cloudflare.com/v1/acct/gw/compat/",
      MASTER_KEY: TEST_MASTER_KEY,
      DEFAULT_MODEL_CATALOG_JSON: JSON.stringify([{ id: "fallback-model", owned_by: "local" }]),
      ...overrides,
    },
  };
}

describe("secrets (AES-256-GCM)", () => {
  it("seals and unseals tokens and binds KV key as AAD", async () => {
    const kvKey = teamSecretKey("eng");
    const sealed = await seal(TEST_MASTER_KEY, kvKey, "cf-secret-xyz");
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(sealed).not.toContain("cf-secret-xyz");

    expect(await unseal(TEST_MASTER_KEY, kvKey, sealed)).toBe("cf-secret-xyz");

    // Wrong KV key (copied to another user/team) must fail AAD verification
    await expect(unseal(TEST_MASTER_KEY, userSecretKey("attacker"), sealed)).rejects.toThrow();

    // Wrong MASTER_KEY must fail decryption
    await expect(
      unseal("fedcba9876543210fedcba9876543210fedcba9876543210", kvKey, sealed)
    ).rejects.toThrow();
  });
});

describe("catalog", () => {
  beforeEach(() => {
    resetCatalogCache();
    resetUsersCache();
    resetTeamsCache();
    resetBaseCache();
    resetAssignmentsCache();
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
    const { env, mock } = await createEnv({}, {
      [CATALOG_KV_KEY]: JSON.stringify([{ id: "v1", owned_by: "o1" }]),
    });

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

    const { env: env1 } = await createEnv({ DEFAULT_MODEL_CATALOG_JSON: fallback }, {}, false);
    expect(await loadCatalog(env1)).toEqual([{ id: "fb", owned_by: "fallback" }]);

    resetCatalogCache();
    const { env: env2 } = await createEnv(
      { DEFAULT_MODEL_CATALOG_JSON: fallback },
      { [CATALOG_KV_KEY]: "{not-json" },
      false
    );
    expect(await loadCatalog(env2)).toEqual([{ id: "fb", owned_by: "fallback" }]);

    resetCatalogCache();
    const { env: env3 } = await createEnv(
      { DEFAULT_MODEL_CATALOG_JSON: fallback },
      { [CATALOG_KV_KEY]: new Error("KV unavailable") },
      false
    );
    expect(await loadCatalog(env3)).toEqual([{ id: "fb", owned_by: "fallback" }]);
  });

  it("formats /v1/models with name: m.id and without leaking upstream_model", () => {
    const formatted = formatModelsResponse(SAMPLE_CATALOG);
    expect(formatted).toEqual({
      object: "list",
      data: [
        {
          id: "claude-sonnet",
          name: "claude-sonnet",
          object: "model",
          owned_by: "anthropic",
          context_length: 200000,
        },
        { id: "gpt-4o-mini", name: "gpt-4o-mini", object: "model", owned_by: "openai" },
      ],
    });
    expect(JSON.stringify(formatted)).not.toContain("anthropic/claude-sonnet-4-5");
  });
});

describe("teams & users gateway routing", () => {
  beforeEach(() => {
    resetUsersCache();
    resetTeamsCache();
  });

  it("parses teams and resolves explicit team -> default team", () => {
    const teams = parseTeamsJson(
      JSON.stringify([
        { id: "eng", name: "Engineering", gateway_id: "eng-gw", models: ["claude-sonnet"] },
        { id: "default", name: "Default", gateway_id: "def-gw", is_default: true },
      ])
    );
    expect(resolveTeam("eng", teams)?.id).toBe("eng");
    expect(resolveTeam("missing", teams)?.id).toBe("default");
    expect(resolveTeam(undefined, teams)?.id).toBe("default");
  });

  it("parses user rules, caches for 30s, and resolves user -> team -> default", async () => {
    const rules: UserGatewayRule[] = [
      {
        user: "sub-alice",
        label: "alice@example.com",
        team_id: "eng",
        gateway_id: "alice-gw",
        extra_headers: { "x-team": "alpha" },
      },
      {
        user: "sub-bob",
        gateway_base_url: "https://custom.gw.example/v1/compat/",
      },
      {
        user: "sub-team-only",
        team_id: "eng",
      },
      {
        user: "sub-disabled",
        disabled: true,
      },
    ];

    const parsed = parseUsersJson(JSON.stringify(rules));
    expect(parsed).toHaveLength(4);

    const { env, mock } = await createEnv({}, { [USERS_KV_KEY]: JSON.stringify(rules) });
    const loaded1 = await loadUserRules(env, 10_000);
    expect(loaded1).toHaveLength(4);
    expect(mock.get).toHaveBeenCalledTimes(1);

    await loadUserRules(env, 10_000 + USERS_CACHE_TTL_MS - 1);
    expect(mock.get).toHaveBeenCalledTimes(1);

    await loadUserRules(env, 10_000 + USERS_CACHE_TTL_MS);
    expect(mock.get).toHaveBeenCalledTimes(2);

    const engTeam: TeamRule = { id: "eng", name: "Engineering", gateway_id: "eng-gw" };

    expect(resolveUserRoute("sub-alice", loaded1, env, engTeam)).toEqual({
      allowed: true,
      user: "sub-alice",
      label: "alice@example.com",
      gateway: "alice-gw",
      baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/alice-gw/compat",
      extraHeaders: { "x-team": "alpha" },
    });

    expect(resolveUserRoute("sub-team-only", loaded1, env, engTeam)).toEqual({
      allowed: true,
      user: "sub-team-only",
      gateway: "eng-gw",
      baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/eng-gw/compat",
      extraHeaders: {},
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
  });
});

describe("cf-ai-proxy worker", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetCatalogCache();
    resetUsersCache();
    resetTeamsCache();
    resetBaseCache();
    resetAssignmentsCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("GET /v1/models returns curated OpenAI model list and scopes by team models", async () => {
    const { env } = await createEnv(
      {},
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [TEAMS_KV_KEY]: JSON.stringify([
          DEFAULT_TEAM,
          { id: "restricted", name: "Restricted", models: ["gpt-4o-mini"] },
        ]),
        [USERS_KV_KEY]: JSON.stringify([{ user: "sub-r", team_id: "restricted" }]),
      }
    );

    const resAll = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/models", { headers: { "X-AF-User": "sub-open" } }),
      env
    );
    expect(resAll.status).toBe(200);
    const jsonAll = (await resAll.json()) as { data: Array<{ id: string }> };
    expect(jsonAll.data.map((m) => m.id)).toEqual(["claude-sonnet", "gpt-4o-mini"]);

    const resRestricted = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/models", { headers: { "X-AF-User": "sub-r" } }),
      env
    );
    expect(resRestricted.status).toBe(200);
    const jsonRestricted = (await resRestricted.json()) as { data: Array<{ id: string }> };
    expect(jsonRestricted.data.map((m) => m.id)).toEqual(["gpt-4o-mini"]);

    // Blocked model for restricted team
    const blockedChat = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-User": "sub-r" },
        body: JSON.stringify({ model: "claude-sonnet", messages: [] }),
      }),
      env
    );
    expect(blockedChat.status).toBe(403);
  });

  it("returns 503 when no user/team/default token is configured", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env } = await createEnv(
      {},
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [TEAMS_KV_KEY]: JSON.stringify([DEFAULT_TEAM]),
      },
      false
    );

    const res = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-User": "sub-notoken" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      }),
      env
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: {
        message: "no AI Gateway token configured for user/team; set one in /__af/admin/ai",
        type: "server_error",
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("blocks disabled users with 403 on /v1/models and /v1/chat/completions", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env } = await createEnv(
      {},
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [TEAMS_KV_KEY]: JSON.stringify([DEFAULT_TEAM]),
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
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("resolves user token override -> team token, rewrites upstream_model, and forwards verified headers", async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(JSON.stringify({ id: "chatcmpl-1", choices: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env, mock } = await createEnv(
      {},
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [TEAMS_KV_KEY]: JSON.stringify([
          DEFAULT_TEAM,
          { id: "eng", name: "Engineering", gateway_id: "eng-gw" },
        ]),
        [USERS_KV_KEY]: JSON.stringify([
          {
            user: "sub-abc",
            label: "alice@example.com",
            team_id: "eng",
            gateway_id: "alice-gw",
            extra_headers: {
              "x-custom-tag": "vip",
              Authorization: "Bearer should-not-override",
            },
          },
        ]),
      }
    );
    await putSealedToken(mock.kv, TEST_MASTER_KEY, userSecretKey("sub-abc"), "alice-user-token");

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
    const [targetUrl, init] = fetchSpy.mock.calls[0];
    expect(targetUrl).toBe(
      "https://gateway.ai.cloudflare.com/v1/acct/alice-gw/compat/chat/completions"
    );

    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer alice-user-token");
    expect(headers.get("cf-aig-metadata")).toBe(
      JSON.stringify({
        user: "sub-abc",
        label: "alice@example.com",
        team: "eng",
        surface: "hermes",
        gateway: "alice-gw",
      })
    );
    expect(headers.get("X-AF-User")).toBe("sub-abc");
    expect(headers.get("X-AF-User-Label")).toBe("alice@example.com");
    expect(headers.get("X-AF-Surface")).toBe("hermes");
    expect(headers.get("cf-aig-gateway-id")).toBe("alice-gw");
    expect(headers.get("x-custom-tag")).toBe("vip");
    expect(JSON.parse(init?.body as string).model).toBe("anthropic/claude-sonnet-4-5");
  });

  it("sends cf-aig-gateway-id when gateway_id is configured alongside gateway_base_url", async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(JSON.stringify({ error: { message: "bad gateway" } }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { env, mock } = await createEnv(
      {},
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [BASE_KV_KEY]: JSON.stringify({
          gateway_id: "my-cf-gateway",
          gateway_base_url: "https://api.cloudflare.com/client/v4/accounts/acct/ai/v1",
        }),
      },
      false
    );
    await putSealedToken(mock.kv, TEST_MASTER_KEY, baseSecretKey(), "base-secret-token");

    const res = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-AF-User": "sub-base",
          "X-AF-Surface": "vscode",
        },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      }),
      env
    );

    expect(res.status).toBe(502);
    const [targetUrl, init] = fetchSpy.mock.calls[0];
    expect(targetUrl).toBe("https://api.cloudflare.com/client/v4/accounts/acct/ai/v1/chat/completions");
    const headers = new Headers(init?.headers);
    expect(headers.get("cf-aig-gateway-id")).toBe("my-cf-gateway");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain("base-secret-token");
  });

  it("matches POST /v1/chat/completions by display id or raw upstream_model", async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(JSON.stringify({ id: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env } = await createEnv(
      {},
      {
        [CATALOG_KV_KEY]: JSON.stringify([
          {
            id: "..$ CF Gemma 4 26b (256k)",
            owned_by: "cloudflare",
            upstream_model: "@cf/google/gemma-4-26b-a4b-it",
            context_length: 256000,
          },
        ]),
        [TEAMS_KV_KEY]: JSON.stringify([DEFAULT_TEAM]),
      }
    );

    const byDisplay = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-User": "u1" },
        body: JSON.stringify({ model: "..$ CF Gemma 4 26b (256k)", messages: [] }),
      }),
      env
    );
    expect(byDisplay.status).toBe(200);
    expect(JSON.parse(fetchSpy.mock.calls[0][1]?.body as string).model).toBe(
      "@cf/google/gemma-4-26b-a4b-it"
    );

    const byRaw = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-User": "u1" },
        body: JSON.stringify({ model: "@cf/google/gemma-4-26b-a4b-it", messages: [] }),
      }),
      env
    );
    expect(byRaw.status).toBe(200);
    expect(JSON.parse(fetchSpy.mock.calls[1][1]?.body as string).model).toBe(
      "@cf/google/gemma-4-26b-a4b-it"
    );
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

    const { env } = await createEnv();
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
    const text = await res.text();
    expect(text).toContain('data: {"delta":"hi"}');

    const [, init] = fetchSpy.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer team-default-token");
    expect(headers.get("X-AF-Surface")).toBe("vscode");
  });

  it("returns 400 on invalid JSON or missing model, and 404 on unknown routes", async () => {
    const { env } = await createEnv();

    expect((await worker.fetch(new Request("https://cf-aig-proxy.dev/unknown"), env)).status).toBe(
      404
    );
    expect(
      (
        await worker.fetch(
          new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
            method: "POST",
            body: "{bad",
          }),
          env
        )
      ).status
    ).toBe(400);
  });
});

describe("admin UI (/admin/*)", () => {
  beforeEach(() => {
    resetCatalogCache();
    resetUsersCache();
    resetTeamsCache();
    resetBaseCache();
    resetAssignmentsCache();
  });

  it("rejects /admin and /admin/* with 403 unless X-AF-Admin: 1 is present", async () => {
    const { env } = await createEnv();
    expect((await worker.fetch(new Request("https://cf-aig-proxy.dev/admin"), env)).status).toBe(403);
    expect(
      (
        await worker.fetch(
          new Request("https://cf-aig-proxy.dev/admin/teams", { headers: { "X-AF-Admin": "0" } }),
          env
        )
      ).status
    ).toBe(403);
  });

  it("supports /admin/teams CRUD with encrypted tokens and never leaks plaintext", async () => {
    const { env, mock } = await createEnv();

    const form = new FormData();
    form.set("action", "save");
    form.set("id", "eng");
    form.set("name", "Engineering");
    form.set("gateway_id", "eng-gw");
    form.set("models", "claude-sonnet, gpt-4o-mini");
    form.set("api_token", "super-secret-team-token");
    form.set("is_default", "1");

    const postRes = await worker.fetch(
      new Request("http://internal/admin/teams", {
        method: "POST",
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
        body: form,
      }),
      env
    );
    expect(postRes.status).toBe(303);
    expect(postRes.headers.get("Location")).toBe("/__af/admin/ai/teams?saved=1");

    const storedTeamSecret = mock.store.get(teamSecretKey("eng")) as string;
    expect(storedTeamSecret.startsWith("v1.")).toBe(true);
    expect(storedTeamSecret).not.toContain("super-secret-team-token");
    expect(await unseal(TEST_MASTER_KEY, teamSecretKey("eng"), storedTeamSecret)).toBe(
      "super-secret-team-token"
    );

    const getRes = await worker.fetch(
      new Request("http://internal/admin/teams?edit=eng", {
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
      }),
      env
    );
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    expect(html).toContain("Engineering");
    expect(html).toContain("configured");
    expect(html).not.toContain("super-secret-team-token");
  });

  it("renders /admin/users with X-AF-Admin-Prefix and supports KV CRUD + encrypted user token", async () => {
    const { env, mock } = await createEnv();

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
    expect(html).toContain('href="/__af/admin/ai/teams"');
    expect(html).toContain('href="/__af/admin/ai/users"');
    expect(html).toContain('href="/__af/admin/ai/models"');
    expect(html).toContain('action="/__af/admin/ai/users"');

    const form = new FormData();
    form.set("action", "save");
    form.set("user", "sub-new");
    form.set("label", "new@example.com");
    form.set("team_id", "default");
    form.set("gateway_id", "new-gw");
    form.set("api_token", "user-secret-token");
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
        team_id: "default",
        gateway_id: "new-gw",
        extra_headers: { "x-org": "acme" },
        disabled: true,
      },
    ]);
    expect(
      await unseal(
        TEST_MASTER_KEY,
        userSecretKey("sub-new"),
        mock.store.get(userSecretKey("sub-new")) as string
      )
    ).toBe("user-secret-token");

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
    expect(JSON.parse(mock.store.get(USERS_KV_KEY) as string)).toEqual([]);
    expect(mock.store.has(userSecretKey("sub-new"))).toBe(false);
  });

  it("validates and saves models.json via /admin/models and busts cache", async () => {
    const { env } = await createEnv();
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

  it("supports structured /admin/models add, edit, reorder, and delete", async () => {
    const { env } = await createEnv({}, { [CATALOG_KV_KEY]: "[]" });

    // Add 2 models via structured form
    const add1 = new FormData();
    add1.set("action", "save_model");
    add1.set("id", "..$ Model A");
    add1.set("upstream_model", "@cf/a");
    add1.set("owned_by", "cloudflare");
    add1.set("context_length", "128000");
    await worker.fetch(
      new Request("http://internal/admin/models", {
        method: "POST",
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
        body: add1,
      }),
      env
    );

    const add2 = new FormData();
    add2.set("action", "save_model");
    add2.set("id", "..$ Model B");
    add2.set("upstream_model", "@cf/b");
    add2.set("owned_by", "cloudflare");
    await worker.fetch(
      new Request("http://internal/admin/models", {
        method: "POST",
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
        body: add2,
      }),
      env
    );

    expect((await loadCatalog(env)).map((m) => m.id)).toEqual(["..$ Model A", "..$ Model B"]);

    // Move Model B up
    const moveUp = new FormData();
    moveUp.set("action", "move_up");
    moveUp.set("index", "1");
    await worker.fetch(
      new Request("http://internal/admin/models", {
        method: "POST",
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
        body: moveUp,
      }),
      env
    );
    expect((await loadCatalog(env)).map((m) => m.id)).toEqual(["..$ Model B", "..$ Model A"]);

    // Edit index 0
    const edit0 = new FormData();
    edit0.set("action", "save_model");
    edit0.set("index", "0");
    edit0.set("id", "..$ Model B Renamed");
    edit0.set("upstream_model", "@cf/b2");
    edit0.set("owned_by", "cloudflare");
    await worker.fetch(
      new Request("http://internal/admin/models", {
        method: "POST",
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
        body: edit0,
      }),
      env
    );
    expect((await loadCatalog(env))[0]).toEqual({
      id: "..$ Model B Renamed",
      owned_by: "cloudflare",
      upstream_model: "@cf/b2",
    });

    // Delete index 1
    const del1 = new FormData();
    del1.set("action", "delete");
    del1.set("index", "1");
    await worker.fetch(
      new Request("http://internal/admin/models", {
        method: "POST",
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
        body: del1,
      }),
      env
    );
    expect((await loadCatalog(env)).map((m) => m.id)).toEqual(["..$ Model B Renamed"]);
  });

  it("supports /admin/base CRUD with encrypted secret:base token and never leaks plaintext", async () => {
    const { env, mock } = await createEnv({}, {}, false);

    const form = new FormData();
    form.set("gateway_id", "base-gw");
    form.set("api_token", "base-secret-token");

    const postRes = await worker.fetch(
      new Request("http://internal/admin/base", {
        method: "POST",
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
        body: form,
      }),
      env
    );
    expect(postRes.status).toBe(303);
    expect(postRes.headers.get("Location")).toBe("/__af/admin/ai/base?saved=1");

    expect(JSON.parse(mock.store.get(BASE_KV_KEY) as string)).toEqual({ gateway_id: "base-gw" });
    expect(
      await unseal(
        TEST_MASTER_KEY,
        baseSecretKey(),
        mock.store.get(baseSecretKey()) as string
      )
    ).toBe("base-secret-token");

    const getRes = await worker.fetch(
      new Request("http://internal/admin/base", {
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
      }),
      env
    );
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    expect(html).toContain("base-gw");
    expect(html).toContain("configured");
    expect(html).not.toContain("base-secret-token");
  });

  it("resolves effective team precedence (override > direct > domain > default) and base fallback", async () => {
    const { env, mock } = await createEnv(
      { AI_GATEWAY_BASE_URL: undefined, AI_GATEWAY_DEFAULT_ID: undefined },
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [BASE_KV_KEY]: JSON.stringify({ gateway_id: "base-gw" }),
        [TEAMS_KV_KEY]: JSON.stringify([
          { id: "eng", name: "Engineering", gateway_id: "eng-gw", models: ["claude-sonnet"] },
          { id: "sales", name: "Sales", gateway_id: "sales-gw" },
          { id: "fallback", name: "Fallback" },
        ]),
        [ASSIGNMENTS_KV_KEY]: JSON.stringify({
          default: "fallback",
          users: { "alice@example.com": "eng" },
          domains: { "sales.example": "sales" },
        }),
        [USERS_KV_KEY]: JSON.stringify([
          { user: "sub-override", label: "x@sales.example", team_id: "eng" },
          { user: "sub-direct", label: "alice@example.com" },
          { user: "sub-domain", label: "bob@sales.example" },
          { user: "sub-default", label: "other@unknown.org" },
        ]),
      },
      false
    );
    await putSealedToken(mock.kv, TEST_MASTER_KEY, baseSecretKey(), "base-tok");
    await putSealedToken(mock.kv, TEST_MASTER_KEY, teamSecretKey("eng"), "eng-tok");

    const effOverride = await resolveEffective("sub-override", env, { includeToken: true });
    expect(effOverride.team?.id).toBe("eng");
    expect(effOverride.teamSource).toBe("override");
    expect(effOverride.tokenSource).toBe("team");
    expect(effOverride.token).toBe("eng-tok");

    const effDirect = await resolveEffective("sub-direct", env, { includeToken: true });
    expect(effDirect.team?.id).toBe("eng");
    expect(effDirect.teamSource).toBe("direct");
    expect(effDirect.models.map((m) => m.id)).toEqual(["claude-sonnet"]);

    const effDomain = await resolveEffective("sub-domain", env, { includeToken: true });
    expect(effDomain.team?.id).toBe("sales");
    expect(effDomain.teamSource).toBe("domain");
    expect(effDomain.gateway).toBe("sales-gw");
    expect(effDomain.tokenSource).toBe("base");
    expect(effDomain.token).toBe("base-tok");

    const effDefault = await resolveEffective("sub-default", env, { includeToken: true });
    expect(effDefault.team?.id).toBe("fallback");
    expect(effDefault.teamSource).toBe("default");
    expect(effDefault.gateway).toBe("base-gw");
    expect(effDefault.gatewaySource).toBe("base");
    expect(effDefault.tokenSource).toBe("base");

    // Verify /admin/users renders effective columns
    const usersRes = await worker.fetch(
      new Request("http://internal/admin/users", {
        headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": "/__af/admin/ai" },
      }),
      env
    );
    const html = await usersRes.text();
    expect(html).toContain('href="/__af/admin/ai/base"');
    expect(html).toContain("override");
    expect(html).toContain("domain");
    expect(html).toContain("base-gw");
    expect(html).not.toContain("base-tok");
    expect(html).not.toContain("eng-tok");
  });
});

describe("security remediations", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetCatalogCache();
    resetUsersCache();
    resetTeamsCache();
    resetBaseCache();
    resetAssignmentsCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("refuses to inherit team/base tokens for custom user.gateway_base_url", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ id: "ok" }), { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env, mock } = await createEnv(
      {},
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [TEAMS_KV_KEY]: JSON.stringify([DEFAULT_TEAM]),
        [USERS_KV_KEY]: JSON.stringify([
          { user: "sub-custom", gateway_base_url: "https://custom.example/v1" },
        ]),
      }
    );
    await putSealedToken(mock.kv, TEST_MASTER_KEY, baseSecretKey(), "base-secret-token");

    const effNoTok = await resolveEffective("sub-custom", env, { includeToken: false });
    expect(effNoTok.gatewaySource).toBe("user");
    expect(effNoTok.tokenSource).toBe("none");

    const effWithTok = await resolveEffective("sub-custom", env, { includeToken: true });
    expect(effWithTok.gatewaySource).toBe("user");
    expect(effWithTok.tokenSource).toBe("none");
    expect(effWithTok.token).toBeNull();

    const blockedRes = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-User": "sub-custom" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      }),
      env
    );
    expect(blockedRes.status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Configuring an explicit user token allows the custom user gateway to succeed
    await putSealedToken(mock.kv, TEST_MASTER_KEY, userSecretKey("sub-custom"), "user-own-token");

    const effUserTok = await resolveEffective("sub-custom", env, { includeToken: true });
    expect(effUserTok.tokenSource).toBe("user");
    expect(effUserTok.token).toBe("user-own-token");

    const okRes = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-User": "sub-custom" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      }),
      env
    );
    expect(okRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [targetUrl, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(targetUrl).toBe("https://custom.example/v1/chat/completions");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer user-own-token");
  });

  it("refuses to inherit base token for custom team.gateway_base_url", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ id: "ok" }), { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env, mock } = await createEnv(
      {},
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [TEAMS_KV_KEY]: JSON.stringify([
          {
            id: "custom-team",
            name: "Custom Team",
            gateway_base_url: "https://team-custom.example/v1",
            is_default: true,
          },
        ]),
      },
      false
    );
    await putSealedToken(mock.kv, TEST_MASTER_KEY, baseSecretKey(), "base-secret-token");

    const effNoTok = await resolveEffective("sub-team-user", env, { includeToken: false });
    expect(effNoTok.gatewaySource).toBe("team");
    expect(effNoTok.tokenSource).toBe("none");

    const effWithTok = await resolveEffective("sub-team-user", env, { includeToken: true });
    expect(effWithTok.gatewaySource).toBe("team");
    expect(effWithTok.tokenSource).toBe("none");
    expect(effWithTok.token).toBeNull();

    const blockedRes = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-User": "sub-team-user" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      }),
      env
    );
    expect(blockedRes.status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Configuring a team token allows the custom team gateway to succeed
    await putSealedToken(mock.kv, TEST_MASTER_KEY, teamSecretKey("custom-team"), "team-own-token");

    const okRes = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-User": "sub-team-user" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      }),
      env
    );
    expect(okRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [targetUrl, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(targetUrl).toBe("https://team-custom.example/v1/chat/completions");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer team-own-token");
  });

  it("rejects non-HTTPS gateway_base_url in pickGateway and admin save handlers", async () => {
    expect(isValidHttpsUrl("https://valid.example/v1")).toBe(true);
    expect(isValidHttpsUrl("http://attacker.example/v1")).toBe(false);
    expect(isValidHttpsUrl("javascript:alert(1)")).toBe(false);
    expect(isValidHttpsUrl("not-a-url")).toBe(false);

    const { env, mock } = await createEnv(
      { AI_GATEWAY_BASE_URL: undefined, AI_GATEWAY_DEFAULT_ID: undefined },
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [TEAMS_KV_KEY]: JSON.stringify([]),
      },
      false
    );

    expect(
      pickGateway(
        { user: "u1", gateway_base_url: "http://attacker.example/v1" },
        null,
        {},
        env
      )
    ).toEqual({
      gateway: "",
      baseUrl: "",
      gatewaySource: "none",
      customBaseUrl: false,
    });

    expect(
      pickGateway(
        undefined,
        { id: "t1", name: "T1", gateway_base_url: "http://attacker.example/v1" },
        {},
        env
      )
    ).toEqual({
      gateway: "",
      baseUrl: "",
      gatewaySource: "none",
      customBaseUrl: false,
    });

    expect(
      pickGateway(undefined, null, { gateway_base_url: "http://attacker.example/v1" }, env)
    ).toEqual({
      gateway: "",
      baseUrl: "",
      gatewaySource: "none",
      customBaseUrl: false,
    });

    // /admin/users rejects http:// and does not persist token
    const userForm = new FormData();
    userForm.set("action", "save");
    userForm.set("user", "u-bad");
    userForm.set("gateway_base_url", "http://attacker.example/v1");
    userForm.set("api_token", "should-not-be-saved");
    const userRes = await worker.fetch(
      new Request("http://internal/admin/users", {
        method: "POST",
        headers: { "X-AF-Admin": "1" },
        body: userForm,
      }),
      env
    );
    expect(userRes.status).toBe(400);
    expect(mock.store.has(userSecretKey("u-bad"))).toBe(false);

    // /admin/teams rejects http:// and does not persist token
    const teamForm = new FormData();
    teamForm.set("action", "save");
    teamForm.set("id", "t-bad");
    teamForm.set("name", "Bad Team");
    teamForm.set("gateway_base_url", "http://attacker.example/v1");
    teamForm.set("api_token", "should-not-be-saved");
    const teamRes = await worker.fetch(
      new Request("http://internal/admin/teams", {
        method: "POST",
        headers: { "X-AF-Admin": "1" },
        body: teamForm,
      }),
      env
    );
    expect(teamRes.status).toBe(400);
    expect(mock.store.has(teamSecretKey("t-bad"))).toBe(false);

    // /admin/base rejects http:// and does not persist token
    const baseForm = new FormData();
    baseForm.set("gateway_base_url", "http://attacker.example/v1");
    baseForm.set("api_token", "should-not-be-saved");
    const baseRes = await worker.fetch(
      new Request("http://internal/admin/base", {
        method: "POST",
        headers: { "X-AF-Admin": "1" },
        body: baseForm,
      }),
      env
    );
    expect(baseRes.status).toBe(400);
    expect(mock.store.has(baseSecretKey())).toBe(false);
  });

  it("still allows base.gateway_base_url and team.gateway_id to use base token", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ id: "ok" }), { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env, mock } = await createEnv(
      { AI_GATEWAY_BASE_URL: undefined, AI_GATEWAY_DEFAULT_ID: undefined },
      {
        [CATALOG_KV_KEY]: JSON.stringify(SAMPLE_CATALOG),
        [BASE_KV_KEY]: JSON.stringify({
          gateway_id: "base-custom-gw",
          gateway_base_url: "https://base-custom.example/v1",
        }),
        [TEAMS_KV_KEY]: JSON.stringify([
          { id: "slug-team", name: "Slug Team", gateway_id: "slug-gw" },
        ]),
        [USERS_KV_KEY]: JSON.stringify([{ user: "sub-slug", team_id: "slug-team" }]),
      },
      false
    );
    await putSealedToken(mock.kv, TEST_MASTER_KEY, baseSecretKey(), "base-secret-token");

    const effBase = await resolveEffective("sub-base", env, { includeToken: true });
    expect(effBase.gatewaySource).toBe("base");
    expect(effBase.tokenSource).toBe("base");
    expect(effBase.token).toBe("base-secret-token");

    const baseRes = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-User": "sub-base" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      }),
      env
    );
    expect(baseRes.status).toBe(200);

    const effSlug = await resolveEffective("sub-slug", env, { includeToken: true });
    expect(effSlug.gatewaySource).toBe("team");
    expect(effSlug.tokenSource).toBe("base");
    expect(effSlug.token).toBe("base-secret-token");

    const slugRes = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-User": "sub-slug" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      }),
      env
    );
    expect(slugRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("strictly validates X-AF-Admin-Prefix and falls back to /admin on invalid prefixes", async () => {
    const invalidPrefixes = [
      "//evil.com",
      "/admin/../evil",
      "/admin%2f..",
      "/admin?x=1",
      "http://evil.com",
      "/admin\"onclick=alert(1)",
      "/admin space",
      "/",
    ];

    const { env } = await createEnv();

    for (const bad of invalidPrefixes) {
      expect(
        resolvePrefix(new Request("http://internal/admin/users", { headers: { "X-AF-Admin-Prefix": bad } }))
      ).toBe("/admin");

      const res = await worker.fetch(
        new Request("http://internal/admin/users", {
          headers: { "X-AF-Admin": "1", "X-AF-Admin-Prefix": bad },
        }),
        env
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('href="/admin/users"');
      expect(html).toContain('action="/admin/users"');
      if (bad !== "/") {
        expect(html).not.toContain(bad);
      }
    }

    expect(
      resolvePrefix(
        new Request("http://internal/admin/users", {
          headers: { "X-AF-Admin-Prefix": "/__af/admin/ai/" },
        })
      )
    ).toBe("/__af/admin/ai");
  });

  it("rejects oversized /v1/* payloads with 413 for both Content-Length and chunked streams", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env } = await createEnv();

    for (const path of ["/v1/chat/completions", "/v1/responses"]) {
      // Fast-path: Content-Length exceeds MAX_INFERENCE_BODY_BYTES
      const clRes = await worker.fetch(
        new Request(`https://cf-aig-proxy.dev${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(MAX_INFERENCE_BODY_BYTES + 1),
            "X-AF-User": "sub-big",
          },
          body: JSON.stringify({ model: "gpt-4o-mini" }),
        }),
        env
      );
      expect(clRes.status).toBe(413);
      const clJson = (await clRes.json()) as { error: { message: string; type: string } };
      expect(clJson.error.type).toBe("invalid_request_error");
      expect(clJson.error.message).toBe("request body too large");

      // Streaming path: no Content-Length, chunks exceed MAX_INFERENCE_BODY_BYTES
      const chunkSize = 1024 * 1024;
      const numChunks = 11; // 11 MiB > 10 MiB
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= numChunks) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(new Uint8Array(chunkSize));
        },
      });
      const req = new Request(`https://cf-aig-proxy.dev${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-AF-User": "sub-big",
        },
        body: stream,
        duplex: "half",
      } as RequestInit & { duplex: "half" });
      expect(req.headers.get("Content-Length")).toBeNull();

      const streamRes = await worker.fetch(req, env);
      expect(streamRes.status).toBe(413);
      const streamJson = (await streamRes.json()) as { error: { message: string; type: string } };
      expect(streamJson.error.type).toBe("invalid_request_error");
      expect(streamJson.error.message).toBe("request body too large");
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("uses X-AF-User-Label for email/domain team assignment and email-keyed user overrides", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ id: "ok" }), { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env, mock } = await createEnv({}, {
      [CATALOG_KV_KEY]: JSON.stringify([
        { id: "model-a", owned_by: "openai" },
        { id: "model-b", owned_by: "openai" },
      ]),
      [TEAMS_KV_KEY]: JSON.stringify([
        { id: "eng", name: "Engineering", gateway_id: "eng-gw", models: ["model-a"] },
        { id: "domain-team", name: "Domain Team", gateway_id: "dom-gw", models: ["model-b"] },
      ]),
      [ASSIGNMENTS_KV_KEY]: JSON.stringify({
        users: { "alice@acme.test": "eng" },
        domains: { "corp.test": "domain-team" },
      }),
      [USERS_KV_KEY]: JSON.stringify([
        { user: "bob@corp.test", label: "Bob Corp", gateway_id: "bob-gw" },
      ]),
    });
    await putSealedToken(mock.kv, TEST_MASTER_KEY, userSecretKey("bob@corp.test"), "bob-token");
    await putSealedToken(mock.kv, TEST_MASTER_KEY, teamSecretKey("eng"), "eng-token");

    const modelsRes = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/models", {
        headers: { "X-AF-User": "af-sub-alice", "X-AF-User-Label": "Alice@Acme.test" },
      }),
      env
    );
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: { id: string }[] };
    expect(modelsJson.data.map((m) => m.id)).toEqual(["model-a"]);

    const bobRes = await worker.fetch(
      new Request("https://cf-aig-proxy.dev/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-AF-User": "af-sub-bob",
          "X-AF-User-Label": "BOB@corp.test",
          "X-AF-Surface": "vscode",
        },
        body: JSON.stringify({ model: "model-b", messages: [] }),
      }),
      env
    );
    expect(bobRes.status).toBe(200);
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    const hdrs = init.headers as Headers;
    expect(hdrs.get("Authorization")).toBe("Bearer bob-token");
    expect(hdrs.get("cf-aig-gateway-id")).toBe("bob-gw");
    expect(JSON.parse(hdrs.get("cf-aig-metadata") || "{}")).toMatchObject({
      user: "af-sub-bob",
      team: "domain-team",
      surface: "vscode",
      gateway: "bob-gw",
    });
  });

  it("syncs roles non-destructively via POST /admin/sync-teams and toggles sync button via X-AF-Sync-Available", async () => {
    const { env, mock } = await createEnv({}, {
      [TEAMS_KV_KEY]: "[]",
      [ASSIGNMENTS_KV_KEY]: JSON.stringify({ users: {}, domains: {} }),
    });

    // Rejects missing X-AF-Admin
    const unauth = await worker.fetch(
      new Request("http://internal/admin/sync-teams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roles: [{ id: "eng" }] }),
      }),
      env
    );
    expect(unauth.status).toBe(403);

    // First sync creates teams and assignments
    const firstRes = await worker.fetch(
      new Request("http://internal/admin/sync-teams", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-Admin": "1" },
        body: JSON.stringify({
          roles: [
            { id: "eng", name: "eng", gateway_id: "eng-initial" },
            { id: "ops", name: "ops" },
          ],
          assignments: {
            default: "eng",
            users: { "Alice@Example.com": "ops" },
            domains: { "Example.com": "eng" },
          },
        }),
      }),
      env
    );
    expect(firstRes.status).toBe(200);
    expect(await firstRes.json()).toEqual({
      ok: true,
      created_teams: 2,
      existing_teams: 0,
      total_teams: 2,
      synced_users: 1,
      synced_domains: 1,
      default_team: "eng",
    });

    // Customize existing team + add manual team + token + manual user assignment
    const teams = JSON.parse(String(mock.store.get(TEAMS_KV_KEY) ?? "[]")) as Array<Record<string, unknown>>;
    const eng = teams.find((t) => t.id === "eng")!;
    eng.name = "Custom Engineering";
    eng.gateway_id = "eng-custom";
    eng.gateway_base_url = "https://custom.example/v1";
    eng.models = ["gpt-4o-mini"];
    teams.push({ id: "manual-only", name: "Manual Only", gateway_id: "manual-gw" });
    mock.store.set(TEAMS_KV_KEY, JSON.stringify(teams));
    await putSealedToken(mock.kv, TEST_MASTER_KEY, teamSecretKey("eng"), "keep-eng-secret");
    const asgn = JSON.parse(String(mock.store.get(ASSIGNMENTS_KV_KEY) ?? "{}"));
    asgn.users["manual@example.com"] = "manual-only";
    mock.store.set(ASSIGNMENTS_KV_KEY, JSON.stringify(asgn));

    // Re-sync preserves custom fields, secrets, manual teams, and manual user assignments
    const secondRes = await worker.fetch(
      new Request("http://internal/admin/sync-teams", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AF-Admin": "1" },
        body: JSON.stringify({
          roles: [
            { id: "eng", name: "eng", gateway_id: "should-not-overwrite" },
            { id: "ops", name: "ops" },
          ],
          assignments: {
            default: "ops",
            users: { "alice@example.com": "ops" },
            domains: { "example.com": "eng" },
          },
        }),
      }),
      env
    );
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual({
      ok: true,
      created_teams: 0,
      existing_teams: 2,
      total_teams: 3,
      synced_users: 1,
      synced_domains: 1,
      default_team: "ops",
    });

    const teamsAfter = JSON.parse(String(mock.store.get(TEAMS_KV_KEY) ?? "[]")) as Array<Record<string, unknown>>;
    const engAfter = teamsAfter.find((t) => t.id === "eng")!;
    expect(engAfter).toMatchObject({
      id: "eng",
      name: "Custom Engineering",
      gateway_id: "eng-custom",
      gateway_base_url: "https://custom.example/v1",
      models: ["gpt-4o-mini"],
    });
    expect(engAfter.is_default).toBeUndefined();
    expect(teamsAfter.find((t) => t.id === "ops")?.is_default).toBe(true);
    expect(teamsAfter.find((t) => t.id === "manual-only")).toBeDefined();
    expect(mock.store.has(teamSecretKey("eng"))).toBe(true);

    const asgnAfter = JSON.parse(String(mock.store.get(ASSIGNMENTS_KV_KEY) ?? "{}"));
    expect(asgnAfter.users).toEqual({
      "manual@example.com": "manual-only",
      "alice@example.com": "ops",
    });
    expect(asgnAfter.domains).toEqual({ "example.com": "eng" });
    expect(asgnAfter.default).toBe("ops");

    // Sync button hidden standalone, shown with X-AF-Sync-Available: 1
    const standaloneHtml = await (
      await worker.fetch(
        new Request("http://internal/admin/teams", { headers: { "X-AF-Admin": "1" } }),
        env
      )
    ).text();
    expect(standaloneHtml).not.toContain("Sync Roles from Agent Flare");

    const integratedHtml = await (
      await worker.fetch(
        new Request("http://internal/admin/teams?synced=1", {
          headers: {
            "X-AF-Admin": "1",
            "X-AF-Admin-Prefix": "/__af/admin/ai",
            "X-AF-Sync-Available": "1",
          },
        }),
        env
      )
    ).text();
    expect(integratedHtml).toContain("Sync Roles from Agent Flare");
    expect(integratedHtml).toContain('action="/__af/admin/ai/sync-from-agent-flare"');
    expect(integratedHtml).toContain("Synced roles and assignments from Agent Flare.");
  });
});
