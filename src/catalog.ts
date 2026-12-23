export interface CuratedModel {
  id: string;
  owned_by: string;
  upstream_model?: string;
  context_length?: number;
}

export interface CatalogEnv {
  MODEL_CATALOG_KV?: KVNamespace;
  DEFAULT_MODEL_CATALOG_JSON?: string;
}

export interface OpenAIModelObject {
  id: string;
  name: string;
  object: "model";
  owned_by: string;
  context_length?: number;
}

export interface OpenAIModelsListResponse {
  object: "list";
  data: OpenAIModelObject[];
}

export const CATALOG_KV_KEY = "models.json";
export const CATALOG_CACHE_TTL_MS = 30_000;

interface CatalogCacheEntry {
  models: CuratedModel[];
  expiresAt: number;
}

let catalogCache: CatalogCacheEntry | null = null;

/**
 * Clears the in-memory catalog cache. Intended for unit tests.
 */
export function resetCatalogCache(): void {
  catalogCache = null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses and validates a JSON string representing the curated model catalog.
 * Throws if the input is not valid JSON or not an array.
 * Invalid individual entries are skipped; duplicate model IDs keep the first entry.
 */
export function parseCatalogJson(raw: string): CuratedModel[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("Model catalog must be a JSON array");
  }

  const seen = new Set<string>();
  const models: CuratedModel[] = [];

  for (const entry of parsed) {
    if (!isPlainObject(entry)) continue;

    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const ownedBy = typeof entry.owned_by === "string" ? entry.owned_by.trim() : "";
    if (!id || !ownedBy || seen.has(id)) continue;

    const model: CuratedModel = { id, owned_by: ownedBy };

    if (typeof entry.upstream_model === "string") {
      const upstream = entry.upstream_model.trim();
      if (upstream) {
        model.upstream_model = upstream;
      }
    }

    if (
      typeof entry.context_length === "number" &&
      Number.isFinite(entry.context_length) &&
      entry.context_length > 0
    ) {
      model.context_length = Math.floor(entry.context_length);
    }

    seen.add(id);
    models.push(model);
  }

  return models;
}

function parseFallbackCatalog(raw: string | undefined): CuratedModel[] {
  if (!raw || !raw.trim()) return [];
  try {
    return parseCatalogJson(raw);
  } catch {
    return [];
  }
}

/**
 * Loads the curated model catalog from MODEL_CATALOG_KV ("models.json") with a 30s
 * in-memory cache, falling back to DEFAULT_MODEL_CATALOG_JSON if KV is absent,
 * empty, or invalid.
 */
export async function loadCatalog(
  env: CatalogEnv,
  nowMs: number = Date.now()
): Promise<CuratedModel[]> {
  if (catalogCache !== null && nowMs < catalogCache.expiresAt) {
    return catalogCache.models;
  }

  let models: CuratedModel[] | null = null;

  if (env.MODEL_CATALOG_KV) {
    try {
      const raw = await env.MODEL_CATALOG_KV.get(CATALOG_KV_KEY, "text");
      if (typeof raw === "string" && raw.trim().length > 0) {
        models = parseCatalogJson(raw);
      }
    } catch {
      models = null;
    }
  }

  if (models === null) {
    models = parseFallbackCatalog(env.DEFAULT_MODEL_CATALOG_JSON);
  }

  catalogCache = {
    models,
    expiresAt: nowMs + CATALOG_CACHE_TTL_MS,
  };

  return models;
}

export function findCuratedModel(
  models: CuratedModel[],
  requested: string
): CuratedModel | undefined {
  return (
    models.find((m) => m.id === requested) ??
    models.find((m) => m.upstream_model === requested)
  );
}

/**
 * Formats the curated catalog as an OpenAI GET /v1/models response without
 * exposing internal upstream_model aliases.
 */
export function formatModelsResponse(models: CuratedModel[]): OpenAIModelsListResponse {
  return {
    object: "list",
    data: models.map((m) => {
      const item: OpenAIModelObject = {
        id: m.id,
        name: m.id,
        object: "model",
        owned_by: m.owned_by,
      };
      if (m.context_length !== undefined) {
        item.context_length = m.context_length;
      }
      return item;
    }),
  };
}
