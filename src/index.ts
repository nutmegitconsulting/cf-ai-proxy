import { AdminEnv, handleAdmin } from "./admin";
import { findCuratedModel, formatModelsResponse } from "./catalog";
import { EffectiveAiConfig, EffectiveEnv, resolveEffective } from "./effective";

export interface Env extends EffectiveEnv, AdminEnv {}

export type ProxySurface = "hermes" | "vscode" | "unknown";

export const MAX_INFERENCE_BODY_BYTES = 10 * 1024 * 1024;

type ReadJsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413; error: string };

async function readJsonBodyWithLimit(
  request: Request,
  maxBytes: number
): Promise<ReadJsonBodyResult> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const parsedLength = Number(contentLengthHeader.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return { ok: false, status: 413, error: "request body too large" };
    }
  }

  if (!request.body) {
    return { ok: false, status: 400, error: "invalid JSON body" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 413, error: "request body too large" };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, status: 400, error: "invalid JSON body" };
  }

  if (totalBytes === 0) {
    return { ok: false, status: 400, error: "invalid JSON body" };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(merged)) };
  } catch {
    return { ok: false, status: 400, error: "invalid JSON body" };
  }
}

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

function readUserLabel(request: Request): string | undefined {
  return request.headers.get("X-AF-User-Label")?.trim() || undefined;
}

function buildUpstreamHeaders(
  request: Request,
  effective: EffectiveAiConfig,
  token: string,
  surface: ProxySurface
): Headers {
  const headers = new Headers();

  // Apply per-user extra_headers first so verified identity/auth headers cannot be overwritten.
  for (const [key, val] of Object.entries(effective.extraHeaders)) {
    headers.set(key, val);
  }

  headers.set("Content-Type", "application/json");
  headers.set("Authorization", `Bearer ${token}`);
  headers.set(
    "cf-aig-metadata",
    JSON.stringify({
      user: effective.user,
      ...(effective.label ? { label: effective.label } : {}),
      ...(effective.team ? { team: effective.team.id } : {}),
      surface,
      gateway: effective.gateway,
    })
  );
  headers.set("X-AF-User", effective.user);
  if (effective.label) {
    headers.set("X-AF-User-Label", effective.label);
  } else {
    headers.delete("X-AF-User-Label");
  }
  headers.set("X-AF-Surface", surface);
  if (
    effective.gateway &&
    effective.gateway !== "base" &&
    effective.gateway !== "default"
  ) {
    headers.set("cf-aig-gateway-id", effective.gateway);
  }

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
  label: string | undefined,
  surface: ProxySurface,
  upstreamSuffix: "/chat/completions" | "/responses"
): Promise<Response> {
  const effective = await resolveEffective(user, env, { label, includeToken: true });
  if (effective.disabled) {
    return openAiError(403, "user is disabled");
  }
  if (!effective.baseUrl) {
    return openAiError(500, "AI gateway is not configured", "server_error");
  }

  const parsedBody = await readJsonBodyWithLimit(request, MAX_INFERENCE_BODY_BYTES);
  if (!parsedBody.ok) {
    return openAiError(parsedBody.status, parsedBody.error, "invalid_request_error");
  }
  const body = parsedBody.value;

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return openAiError(400, "request body must be a JSON object");
  }

  const payload = body as Record<string, unknown>;
  const requestedModel = typeof payload.model === "string" ? payload.model.trim() : "";
  if (!requestedModel) {
    return openAiError(400, "model is required");
  }

  const curated = findCuratedModel(effective.models, requestedModel);
  if (!curated) {
    return openAiError(403, "model not allowed");
  }

  if (!effective.token) {
    return openAiError(
      503,
      "no AI Gateway token configured for user/team; set one in /__af/admin/ai",
      "server_error"
    );
  }

  const outgoingPayload: Record<string, unknown> = {
    ...payload,
    model: curated.upstream_model ?? curated.id,
  };

  const upstream = await fetch(`${effective.baseUrl}${upstreamSuffix}`, {
    method: "POST",
    headers: buildUpstreamHeaders(request, effective, effective.token, surface),
    body: JSON.stringify(outgoingPayload),
  });

  if (!upstream.ok) {
    console.warn(
      "upstream AI Gateway error",
      JSON.stringify({
        status: upstream.status,
        url: `${effective.baseUrl}${upstreamSuffix}`,
        gateway: effective.gateway,
        model: outgoingPayload.model,
        tokenSource: effective.tokenSource,
      })
    );
  }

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
      const effective = await resolveEffective(readUser(request), env, {
        label: readUserLabel(request),
        includeToken: false,
      });
      if (effective.disabled) {
        return openAiError(403, "user is disabled");
      }

      return new Response(JSON.stringify(formatModelsResponse(effective.models)), {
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
        readUserLabel(request),
        readSurface(request),
        "/chat/completions"
      );
    }

    if (request.method === "POST" && pathname === "/v1/responses") {
      return handleProxyCompletion(
        request,
        env,
        readUser(request),
        readUserLabel(request),
        readSurface(request),
        "/responses"
      );
    }

    return openAiError(404, "not found");
  },
};
