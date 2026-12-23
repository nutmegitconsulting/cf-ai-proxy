import type { TeamRule } from "./teams";

export interface UserGatewayRule {
  user: string;
  label?: string;
  team_id?: string;
  gateway_id?: string;
  gateway_base_url?: string;
  extra_headers?: Record<string, string>;
  disabled?: boolean;
}

export interface UsersEnv {
  MODEL_CATALOG_KV?: KVNamespace;
  AI_GATEWAY_ACCOUNT_ID?: string;
  AI_GATEWAY_DEFAULT_ID?: string;
  AI_GATEWAY_BASE_URL?: string;
}

export type ResolvedUserRoute =
  | {
      allowed: true;
      user: string;
      label?: string;
      gateway: string;
      baseUrl: string;
      extraHeaders: Record<string, string>;
    }
  | {
      allowed: false;
      reason: "disabled" | "unconfigured";
    };

export const USERS_KV_KEY = "users.json";
export const USERS_CACHE_TTL_MS = 30_000;

interface UsersCacheEntry {
  rules: UserGatewayRule[];
  expiresAt: number;
}

let usersCache: UsersCacheEntry | null = null;

/**
 * Clears the in-memory per-user gateway rules cache. Intended for tests and admin writes.
 */
export function resetUsersCache(): void {
  usersCache = null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeExtraHeaders(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key || typeof v !== "string") continue;
    if (/[\r\n]/.test(key) || /[\r\n]/.test(v)) continue;
    out[key] = v.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Parses and validates a JSON string representing per-user AI Gateway rules.
 * Throws if the input is not valid JSON or not an array.
 */
export function parseUsersJson(raw: string): UserGatewayRule[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("User gateway rules must be a JSON array");
  }

  const seen = new Set<string>();
  const rules: UserGatewayRule[] = [];

  for (const entry of parsed) {
    if (!isPlainObject(entry)) continue;
    const user = typeof entry.user === "string" ? entry.user.trim() : "";
    if (!user || seen.has(user)) continue;

    const rule: UserGatewayRule = { user };
    if (typeof entry.label === "string" && entry.label.trim()) {
      rule.label = entry.label.trim();
    }
    if (typeof entry.team_id === "string" && entry.team_id.trim()) {
      rule.team_id = entry.team_id.trim();
    }
    if (typeof entry.gateway_id === "string" && entry.gateway_id.trim()) {
      rule.gateway_id = entry.gateway_id.trim();
    }
    if (typeof entry.gateway_base_url === "string" && entry.gateway_base_url.trim()) {
      rule.gateway_base_url = entry.gateway_base_url.trim().replace(/\/+$/, "");
    }
    const extraHeaders = sanitizeExtraHeaders(entry.extra_headers);
    if (extraHeaders) {
      rule.extra_headers = extraHeaders;
    }
    if (entry.disabled === true) {
      rule.disabled = true;
    }

    seen.add(user);
    rules.push(rule);
  }

  return rules;
}

/**
 * Loads per-user AI Gateway rules from MODEL_CATALOG_KV ("users.json") with a 30s
 * in-memory cache. Returns [] if KV is absent, empty, or invalid.
 */
export async function loadUserRules(
  env: UsersEnv,
  nowMs: number = Date.now()
): Promise<UserGatewayRule[]> {
  if (usersCache !== null && nowMs < usersCache.expiresAt) {
    return usersCache.rules;
  }

  let rules: UserGatewayRule[] = [];

  if (env.MODEL_CATALOG_KV) {
    try {
      const raw = await env.MODEL_CATALOG_KV.get(USERS_KV_KEY, "text");
      if (typeof raw === "string" && raw.trim().length > 0) {
        rules = parseUsersJson(raw);
      }
    } catch {
      rules = [];
    }
  }

  usersCache = {
    rules,
    expiresAt: nowMs + USERS_CACHE_TTL_MS,
  };

  return rules;
}

/**
 * Persists per-user AI Gateway rules to MODEL_CATALOG_KV ("users.json") and
 * clears the in-memory cache.
 */
export async function saveUserRules(env: UsersEnv, rules: UserGatewayRule[]): Promise<void> {
  if (!env.MODEL_CATALOG_KV) {
    throw new Error("MODEL_CATALOG_KV is not configured");
  }
  await env.MODEL_CATALOG_KV.put(USERS_KV_KEY, JSON.stringify(rules, null, 2));
  resetUsersCache();
}

function buildGatewayUrl(accountId: string, gatewayId: string): string {
  return `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(accountId)}/${encodeURIComponent(gatewayId)}/compat`;
}

/**
 * Resolves the upstream AI Gateway URL and metadata for a verified user.
 */
export function resolveUserRoute(
  user: string,
  rules: UserGatewayRule[],
  env: UsersEnv,
  team: TeamRule | null = null
): ResolvedUserRoute {
  const rule = rules.find((r) => r.user === user);
  if (rule?.disabled) {
    return { allowed: false, reason: "disabled" };
  }

  const accountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
  const defaultGatewayId = env.AI_GATEWAY_DEFAULT_ID?.trim();
  const defaultBaseUrl = env.AI_GATEWAY_BASE_URL?.trim().replace(/\/+$/, "");

  let baseUrl = "";
  let gateway = "";

  if (rule?.gateway_base_url) {
    baseUrl = rule.gateway_base_url.trim().replace(/\/+$/, "");
    gateway = rule.gateway_id?.trim() || "custom";
  } else if (rule?.gateway_id && accountId) {
    gateway = rule.gateway_id.trim();
    baseUrl = buildGatewayUrl(accountId, gateway);
  } else if (team?.gateway_base_url) {
    baseUrl = team.gateway_base_url.trim().replace(/\/+$/, "");
    gateway = team.gateway_id?.trim() || team.id;
  } else if (team?.gateway_id && accountId) {
    gateway = team.gateway_id.trim();
    baseUrl = buildGatewayUrl(accountId, gateway);
  } else if (defaultBaseUrl) {
    baseUrl = defaultBaseUrl;
    gateway = defaultGatewayId || "default";
  } else if (accountId && defaultGatewayId) {
    gateway = defaultGatewayId;
    baseUrl = buildGatewayUrl(accountId, gateway);
  }

  if (!baseUrl) {
    return { allowed: false, reason: "unconfigured" };
  }

  return {
    allowed: true,
    user,
    ...(rule?.label ? { label: rule.label } : {}),
    gateway,
    baseUrl,
    extraHeaders: rule?.extra_headers ?? {},
  };
}
