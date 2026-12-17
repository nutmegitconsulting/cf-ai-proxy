export interface TeamRule {
  id: string;
  name: string;
  gateway_id?: string;
  gateway_base_url?: string;
  models?: string[];
  is_default?: boolean;
}

export interface TeamsEnv {
  MODEL_CATALOG_KV?: KVNamespace;
}

export const TEAMS_KV_KEY = "teams.json";
export const TEAMS_CACHE_TTL_MS = 30_000;

interface TeamsCacheEntry {
  teams: TeamRule[];
  expiresAt: number;
}

let teamsCache: TeamsCacheEntry | null = null;

/**
 * Clears the in-memory teams cache. Intended for tests and admin writes.
 */
export function resetTeamsCache(): void {
  teamsCache = null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses and validates a JSON string representing team gateway rules.
 * Throws if the input is not valid JSON or not an array.
 */
export function parseTeamsJson(raw: string): TeamRule[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("Teams config must be a JSON array");
  }

  const seen = new Set<string>();
  const teams: TeamRule[] = [];
  let hasDefault = false;

  for (const entry of parsed) {
    if (!isPlainObject(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!id || !name || seen.has(id)) continue;

    const team: TeamRule = { id, name };

    if (typeof entry.gateway_id === "string" && entry.gateway_id.trim()) {
      team.gateway_id = entry.gateway_id.trim();
    }
    if (typeof entry.gateway_base_url === "string" && entry.gateway_base_url.trim()) {
      team.gateway_base_url = entry.gateway_base_url.trim().replace(/\/+$/, "");
    }
    if (Array.isArray(entry.models)) {
      const models = entry.models
        .filter((m): m is string => typeof m === "string")
        .map((m) => m.trim())
        .filter(Boolean);
      if (models.length > 0) {
        team.models = Array.from(new Set(models));
      }
    }
    if (entry.is_default === true && !hasDefault) {
      team.is_default = true;
      hasDefault = true;
    }

    seen.add(id);
    teams.push(team);
  }

  return teams;
}

/**
 * Loads teams from MODEL_CATALOG_KV ("teams.json") with a 30s in-memory cache.
 */
export async function loadTeams(env: TeamsEnv, nowMs: number = Date.now()): Promise<TeamRule[]> {
  if (teamsCache !== null && nowMs < teamsCache.expiresAt) {
    return teamsCache.teams;
  }

  let teams: TeamRule[] = [];
  if (env.MODEL_CATALOG_KV) {
    try {
      const raw = await env.MODEL_CATALOG_KV.get(TEAMS_KV_KEY, "text");
      if (typeof raw === "string" && raw.trim().length > 0) {
        teams = parseTeamsJson(raw);
      }
    } catch {
      teams = [];
    }
  }

  teamsCache = {
    teams,
    expiresAt: nowMs + TEAMS_CACHE_TTL_MS,
  };

  return teams;
}

/**
 * Persists teams to MODEL_CATALOG_KV ("teams.json") and clears the in-memory cache.
 */
export async function saveTeams(env: TeamsEnv, teams: TeamRule[]): Promise<void> {
  if (!env.MODEL_CATALOG_KV) {
    throw new Error("MODEL_CATALOG_KV is not configured");
  }
  await env.MODEL_CATALOG_KV.put(TEAMS_KV_KEY, JSON.stringify(teams, null, 2));
  resetTeamsCache();
}

/**
 * Resolves the effective team for a user: explicit teamId -> default team -> null.
 */
export function resolveTeam(teamId: string | undefined, teams: TeamRule[]): TeamRule | null {
  if (teamId) {
    const match = teams.find((t) => t.id === teamId);
    if (match) return match;
  }
  return teams.find((t) => t.is_default === true) ?? null;
}
