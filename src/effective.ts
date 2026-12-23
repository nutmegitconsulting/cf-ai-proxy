import { CatalogEnv, CuratedModel, loadCatalog } from "./catalog";
import {
  baseSecretKey,
  getSealedToken,
  hasSealedToken,
  teamSecretKey,
  userSecretKey,
} from "./secrets";
import { loadTeams, TeamRule, TeamsEnv } from "./teams";
import { loadUserRules, UserGatewayRule, UsersEnv } from "./users";

export interface BaseConfig {
  gateway_id?: string;
  gateway_base_url?: string;
}

export interface AssignmentsConfig {
  default?: string;
  users: Record<string, string>;
  domains: Record<string, string>;
}

export type TeamSource = "override" | "direct" | "domain" | "default" | "none";
export type GatewaySource = "user" | "team" | "base" | "env" | "none";
export type TokenSource = "user" | "team" | "base" | "none";

export interface EffectiveEnv extends CatalogEnv, UsersEnv, TeamsEnv {
  MASTER_KEY?: string;
}

export interface EffectiveAiConfig {
  user: string;
  label?: string;
  disabled: boolean;
  team: TeamRule | null;
  teamSource: TeamSource;
  gateway: string;
  baseUrl: string;
  gatewaySource: GatewaySource;
  extraHeaders: Record<string, string>;
  models: CuratedModel[];
  tokenSource: TokenSource;
  token: string | null;
}

export const BASE_KV_KEY = "base.json";
export const ASSIGNMENTS_KV_KEY = "assignments.json";
export const EFFECTIVE_CACHE_TTL_MS = 30_000;

let baseCache: { value: BaseConfig; expiresAt: number } | null = null;
let assignmentsCache: { value: AssignmentsConfig; expiresAt: number } | null = null;

export function resetBaseCache(): void {
  baseCache = null;
}

export function resetAssignmentsCache(): void {
  assignmentsCache = null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseBaseJson(raw: string): BaseConfig {
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error("Base config must be a JSON object");
  }
  const out: BaseConfig = {};
  if (typeof parsed.gateway_id === "string" && parsed.gateway_id.trim()) {
    out.gateway_id = parsed.gateway_id.trim();
  }
  if (typeof parsed.gateway_base_url === "string" && parsed.gateway_base_url.trim()) {
    out.gateway_base_url = parsed.gateway_base_url.trim().replace(/\/+$/, "");
  }
  return out;
}

export async function loadBaseConfig(
  env: TeamsEnv,
  nowMs: number = Date.now()
): Promise<BaseConfig> {
  if (baseCache !== null && nowMs < baseCache.expiresAt) {
    return baseCache.value;
  }
  let value: BaseConfig = {};
  if (env.MODEL_CATALOG_KV) {
    try {
      const raw = await env.MODEL_CATALOG_KV.get(BASE_KV_KEY, "text");
      if (typeof raw === "string" && raw.trim().length > 0) {
        value = parseBaseJson(raw);
      }
    } catch {
      value = {};
    }
  }
  baseCache = { value, expiresAt: nowMs + EFFECTIVE_CACHE_TTL_MS };
  return value;
}

export async function saveBaseConfig(env: TeamsEnv, base: BaseConfig): Promise<void> {
  if (!env.MODEL_CATALOG_KV) {
    throw new Error("MODEL_CATALOG_KV is not configured");
  }
  await env.MODEL_CATALOG_KV.put(BASE_KV_KEY, JSON.stringify(base, null, 2));
  resetBaseCache();
}

function normalizeStringMap(raw: unknown, lowercaseKeys = false): Record<string, string> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = lowercaseKeys ? k.trim().toLowerCase() : k.trim();
    const val = typeof v === "string" ? v.trim() : "";
    if (key && val) {
      out[key] = val;
    }
  }
  return out;
}

export function parseAssignmentsJson(raw: string): AssignmentsConfig {
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error("Assignments config must be a JSON object");
  }
  const out: AssignmentsConfig = {
    users: normalizeStringMap(parsed.users, true),
    domains: normalizeStringMap(parsed.domains, true),
  };
  if (typeof parsed.default === "string" && parsed.default.trim()) {
    out.default = parsed.default.trim();
  }
  return out;
}

export async function loadAssignments(
  env: TeamsEnv,
  nowMs: number = Date.now()
): Promise<AssignmentsConfig> {
  if (assignmentsCache !== null && nowMs < assignmentsCache.expiresAt) {
    return assignmentsCache.value;
  }
  let value: AssignmentsConfig = { users: {}, domains: {} };
  if (env.MODEL_CATALOG_KV) {
    try {
      const raw = await env.MODEL_CATALOG_KV.get(ASSIGNMENTS_KV_KEY, "text");
      if (typeof raw === "string" && raw.trim().length > 0) {
        value = parseAssignmentsJson(raw);
      }
    } catch {
      value = { users: {}, domains: {} };
    }
  }
  assignmentsCache = { value, expiresAt: nowMs + EFFECTIVE_CACHE_TTL_MS };
  return value;
}

export async function saveAssignments(
  env: TeamsEnv,
  assignments: AssignmentsConfig
): Promise<void> {
  if (!env.MODEL_CATALOG_KV) {
    throw new Error("MODEL_CATALOG_KV is not configured");
  }
  await env.MODEL_CATALOG_KV.put(ASSIGNMENTS_KV_KEY, JSON.stringify(assignments, null, 2));
  resetAssignmentsCache();
}

function buildGatewayUrl(accountId: string, gatewayId: string): string {
  return `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(accountId)}/${encodeURIComponent(gatewayId)}/compat`;
}

function pickTeam(
  user: string,
  label: string | undefined,
  userRule: UserGatewayRule | undefined,
  teams: TeamRule[],
  assignments: AssignmentsConfig
): { team: TeamRule | null; teamSource: TeamSource } {
  if (userRule?.team_id) {
    const t = teams.find((item) => item.id === userRule.team_id);
    if (t) return { team: t, teamSource: "override" };
  }

  const directId =
    assignments.users[user.toLowerCase()] ??
    (label ? assignments.users[label.toLowerCase()] : undefined);
  if (directId) {
    const t = teams.find((item) => item.id === directId);
    if (t) return { team: t, teamSource: "direct" };
  }

  const emailLike = label && label.includes("@") ? label : user.includes("@") ? user : "";
  const domain = emailLike ? emailLike.split("@").pop()?.trim().toLowerCase() : "";
  if (domain && assignments.domains[domain]) {
    const t = teams.find((item) => item.id === assignments.domains[domain]);
    if (t) return { team: t, teamSource: "domain" };
  }

  if (assignments.default) {
    const t = teams.find((item) => item.id === assignments.default);
    if (t) return { team: t, teamSource: "default" };
  }

  const defaultTeam = teams.find((item) => item.is_default === true) ?? null;
  return {
    team: defaultTeam,
    teamSource: defaultTeam ? "default" : "none",
  };
}

export function isValidHttpsUrl(raw: string): boolean {
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

export function pickGateway(
  userRule: UserGatewayRule | undefined,
  team: TeamRule | null,
  base: BaseConfig,
  env: EffectiveEnv
): { gateway: string; baseUrl: string; gatewaySource: GatewaySource; customBaseUrl: boolean } {
  const accountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
  const defaultGatewayId = env.AI_GATEWAY_DEFAULT_ID?.trim();
  const envBaseUrl = env.AI_GATEWAY_BASE_URL?.trim().replace(/\/+$/, "");

  if (userRule?.gateway_base_url) {
    const normalized = userRule.gateway_base_url.trim().replace(/\/+$/, "");
    if (isValidHttpsUrl(normalized)) {
      return {
        baseUrl: normalized,
        gateway: userRule.gateway_id?.trim() || "custom",
        gatewaySource: "user",
        customBaseUrl: true,
      };
    }
  }
  if (userRule?.gateway_id && accountId) {
    const gw = userRule.gateway_id.trim();
    return {
      baseUrl: buildGatewayUrl(accountId, gw),
      gateway: gw,
      gatewaySource: "user",
      customBaseUrl: false,
    };
  }

  if (team?.gateway_base_url) {
    const normalized = team.gateway_base_url.trim().replace(/\/+$/, "");
    if (isValidHttpsUrl(normalized)) {
      return {
        baseUrl: normalized,
        gateway: team.gateway_id?.trim() || team.id,
        gatewaySource: "team",
        customBaseUrl: true,
      };
    }
  }
  if (team?.gateway_id && accountId) {
    const gw = team.gateway_id.trim();
    return {
      baseUrl: buildGatewayUrl(accountId, gw),
      gateway: gw,
      gatewaySource: "team",
      customBaseUrl: false,
    };
  }

  if (base.gateway_base_url) {
    const normalized = base.gateway_base_url.trim().replace(/\/+$/, "");
    if (isValidHttpsUrl(normalized)) {
      return {
        baseUrl: normalized,
        gateway: base.gateway_id?.trim() || "base",
        gatewaySource: "base",
        customBaseUrl: true,
      };
    }
  }
  if (base.gateway_id && accountId) {
    const gw = base.gateway_id.trim();
    return {
      baseUrl: buildGatewayUrl(accountId, gw),
      gateway: gw,
      gatewaySource: "base",
      customBaseUrl: false,
    };
  }

  if (envBaseUrl && isValidHttpsUrl(envBaseUrl)) {
    return {
      baseUrl: envBaseUrl,
      gateway: defaultGatewayId || "default",
      gatewaySource: "env",
      customBaseUrl: false,
    };
  }
  if (accountId && defaultGatewayId) {
    return {
      baseUrl: buildGatewayUrl(accountId, defaultGatewayId),
      gateway: defaultGatewayId,
      gatewaySource: "env",
      customBaseUrl: false,
    };
  }

  return { gateway: "", baseUrl: "", gatewaySource: "none", customBaseUrl: false };
}

async function resolveToken(
  env: EffectiveEnv,
  user: string,
  team: TeamRule | null,
  gatewaySource: GatewaySource,
  customBaseUrl: boolean,
  includeToken: boolean
): Promise<{ tokenSource: TokenSource; token: string | null }> {
  const kv = env.MODEL_CATALOG_KV;
  if (!kv) return { tokenSource: "none", token: null };

  const allowTeam = !(gatewaySource === "user" && customBaseUrl);
  const allowBase = !(customBaseUrl && (gatewaySource === "user" || gatewaySource === "team"));

  if (includeToken) {
    const masterKey = env.MASTER_KEY;
    if (!masterKey) return { tokenSource: "none", token: null };

    const userTok = await getSealedToken(kv, masterKey, userSecretKey(user)).catch(() => null);
    if (userTok) return { tokenSource: "user", token: userTok };

    if (allowTeam && team) {
      const teamTok = await getSealedToken(kv, masterKey, teamSecretKey(team.id)).catch(() => null);
      if (teamTok) return { tokenSource: "team", token: teamTok };
    }

    if (allowBase) {
      const baseTok = await getSealedToken(kv, masterKey, baseSecretKey()).catch(() => null);
      if (baseTok) return { tokenSource: "base", token: baseTok };
    }

    return { tokenSource: "none", token: null };
  }

  if (await hasSealedToken(kv, userSecretKey(user))) {
    return { tokenSource: "user", token: null };
  }
  if (allowTeam && team && (await hasSealedToken(kv, teamSecretKey(team.id)))) {
    return { tokenSource: "team", token: null };
  }
  if (allowBase && (await hasSealedToken(kv, baseSecretKey()))) {
    return { tokenSource: "base", token: null };
  }
  return { tokenSource: "none", token: null };
}

/**
 * Resolves a user's effective AI Proxy configuration (User Override > Resolved Team > Base Config).
 * Used by both /v1/* request routing and /admin/users so they can never disagree.
 */
export async function resolveEffective(
  user: string,
  env: EffectiveEnv,
  options: { label?: string; includeToken?: boolean } = {}
): Promise<EffectiveAiConfig> {
  const [rules, teams, base, assignments, catalog] = await Promise.all([
    loadUserRules(env),
    loadTeams(env),
    loadBaseConfig(env),
    loadAssignments(env),
    loadCatalog(env),
  ]);

  const userRule =
    rules.find((r) => r.user === user) ??
    (options.label
      ? rules.find((r) => r.user.toLowerCase() === options.label!.toLowerCase())
      : undefined);
  const label = userRule?.label ?? options.label;
  const emailHint = options.label && options.label.includes("@") ? options.label : label;
  const disabled = userRule?.disabled === true;
  const { team, teamSource } = pickTeam(user, emailHint, userRule, teams, assignments);
  const { gateway, baseUrl, gatewaySource, customBaseUrl } = pickGateway(userRule, team, base, env);

  const models =
    team?.models && team.models.length > 0
      ? catalog.filter((m) => team.models!.includes(m.id))
      : catalog;

  const { tokenSource, token } = await resolveToken(
    env,
    userRule?.user ?? user,
    team,
    gatewaySource,
    customBaseUrl,
    options.includeToken === true
  );

  return {
    user,
    ...(label ? { label } : {}),
    disabled,
    team,
    teamSource,
    gateway,
    baseUrl,
    gatewaySource,
    extraHeaders: userRule?.extra_headers ?? {},
    models,
    tokenSource,
    token,
  };
}
