import { handleAdmin } from "./admin";
import { CatalogEnv, formatModelsResponse, loadCatalog } from "./catalog";
import { loadUserRules, ResolvedUserRoute, resolveUserRoute, UsersEnv } from "./users";

export interface Env extends CatalogEnv, UsersEnv {
  CLOUDFLARE_AI_API_TOKEN: string;
}

export type ProxySurface = "hermes" | "vscode" | "unknown";

function openAiError(status: number, message: string, type = "invalid_request_error"): Response {
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
      },
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    }
  );
}

function readSurface(request: Request): ProxySurface {
  const raw = request.headers.get("X-AF-Surface")?.trim();
  if (raw === "hermes" || raw === "vscode") {
    return raw;
  }
  return "unknown";
}

function readUser(request: Request): string {
  return request.headers.get("X-AF-User")?.trim() || "unknown";
}

function buildUpstreamHeaders(
  request: Request,
  env: Env,
  surface: ProxySurface,
  route: Extract<ResolvedUserRoute, { allowed: true }>
): Headers {
  const headers = new Headers();

  // Apply per-user extra_headers first so verified identity/auth headers cannot be overwritten.
  for (const [key, val] of Object.entries(route.extraHeaders)) {
    headers.set(key, val);
  }

  headers.set("Content-Type", "application/json");
  headers.set("Authorization", `Bearer ${env.CLOUDFLARE_AI_API_TOKEN}`);
  headers.set(
    "cf-aig-metadata",
    JSON.stringify({
      user: route.user,
      ...(route.label ? { label: route.label } : {}),
      surface,
      gateway: route.gateway,
    })
  );
  headers.set("X-AF-User", route.user);
  if (route.label) {
    headers.set("X-AF-User-Label", route.label);
  } else {
    headers.delete("X-AF-User-Label");
  }
  headers.set("X-AF-Surface", surface);

  const accept = request.headers.get("Accept");
  if (accept) {
    headers.set("Accept", accept);
  }

  return headers;
}

function copyPassthroughHeaders(upstream: Headers): Headers {
  const headers = new Headers();
  const contentType = upstream.get("Content-Type");
  if (contentType) {
    headers.set("Content-Type", contentType);
  }
  const cacheControl = upstream.get("Cache-Control");
  if (cacheControl) {
    headers.set("Cache-Control", cacheControl);
  }
  for (const key of ["x-request-id", "cf-aig-cache-status", "cf-aig-event-id"]) {
    const val = upstream.get(key);
    if (val) {
      headers.set(key, val);
    }
  }
  return headers;
}

async function handleProxyCompletion(
  request: Request,
  env: Env,
  user: string,
  surface: ProxySurface,
  upstreamSuffix: "/chat/completions" | "/responses"
): Promise<Response> {
  const rules = await loadUserRules(env);
  const route = resolveUserRoute(user, rules, env);
  if (!route.allowed) {
    if (route.reason === "disabled") {
      return openAiError(403, "user is disabled");
    }
    return openAiError(500, "AI gateway is not configured", "server_error");
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return openAiError(400, "invalid JSON body");
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return openAiError(400, "request body must be a JSON object");
  }

  const payload = body as Record<string, unknown>;
  const requestedModel = typeof payload.model === "string" ? payload.model.trim() : "";
  if (!requestedModel) {
    return openAiError(400, "model is required");
  }

  const catalog = await loadCatalog(env);
  const curated = catalog.find((m) => m.id === requestedModel);
  if (!curated) {
    return openAiError(403, "model not allowed");
  }

  const token = env.CLOUDFLARE_AI_API_TOKEN?.trim();
  if (!token) {
    return openAiError(500, "AI gateway is not configured", "server_error");
  }

  const outgoingPayload: Record<string, unknown> = {
    ...payload,
    model: curated.upstream_model ?? curated.id,
  };

  const upstream = await fetch(`${route.baseUrl}${upstreamSuffix}`, {
    method: "POST",
    headers: buildUpstreamHeaders(request, env, surface, route),
    body: JSON.stringify(outgoingPayload),
  });

  return new Response(upstream.body, {
    status: upstream.status,
    headers: copyPassthroughHeaders(upstream.headers),
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/admin" || pathname.startsWith("/admin/")) {
      if (request.headers.get("X-AF-Admin")?.trim() !== "1") {
        return openAiError(403, "admin access required", "forbidden");
      }
      return handleAdmin(request, env);
    }

    if (request.method === "GET" && pathname === "/v1/models") {
      const user = readUser(request);
      const rules = await loadUserRules(env);
      const route = resolveUserRoute(user, rules, env);
      if (!route.allowed && route.reason === "disabled") {
        return openAiError(403, "user is disabled");
      }

      const catalog = await loadCatalog(env);
      return new Response(JSON.stringify(formatModelsResponse(catalog)), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      });
    }

    if (request.method === "POST" && pathname === "/v1/chat/completions") {
      return handleProxyCompletion(
        request,
        env,
        readUser(request),
        readSurface(request),
        "/chat/completions"
      );
    }

    if (request.method === "POST" && pathname === "/v1/responses") {
      return handleProxyCompletion(
        request,
        env,
        readUser(request),
        readSurface(request),
        "/responses"
      );
    }

    return openAiError(404, "not found");
  },
};
