import {
  CATALOG_KV_KEY,
  CatalogEnv,
  loadCatalog,
  parseCatalogJson,
  resetCatalogCache,
} from "./catalog";
import {
  loadUserRules,
  saveUserRules,
  UserGatewayRule,
  UsersEnv,
} from "./users";

export type AdminEnv = CatalogEnv & UsersEnv;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function resolvePrefix(request: Request): string {
  const raw = request.headers.get("X-AF-Admin-Prefix")?.trim();
  if (!raw || !raw.startsWith("/") || /[\s"'<>]/.test(raw)) {
    return "/admin";
  }
  return raw.replace(/\/+$/, "") || "/admin";
}

function htmlPage(title: string, prefix: string, active: "users" | "models", body: string, status = 200): Response {
  const navLink = (href: string, label: string, isCurrent: boolean) =>
    `<a href="${escapeHtml(href)}"${isCurrent ? ' aria-current="page" style="font-weight:600;color:var(--fg)"' : ""}>${escapeHtml(label)}</a>`;

  const html = `<!doctype html>
<html lang="en" style="background:#0d0f12"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${escapeHtml(title)} · AI Proxy Admin</title>
<style>
  :root { color-scheme:dark; --bg:#0d0f12; --surface:#161a20; --surface-2:#1e242c; --fg:#f0f3f7; --muted:#9aa4b2; --line:#2a313c; --field-line:#3a4352; --warn:#f87171; --ok:#4ade80; --link:#7dd3fc; --accent:#f97316; --on-accent:#111317; --accent-hover:#fb923c; }
  html { background:var(--bg); }
  body { margin:0 auto; max-width:60rem; padding:16px; background:var(--bg); color:var(--fg); font:15px/1.5 system-ui,sans-serif; }
  a { color:var(--link); }
  nav { background:var(--surface-2); margin:-16px -16px 0; padding:.5rem 16px; display:flex; flex-wrap:wrap; align-items:center; gap:.25rem 1rem; }
  nav a { display:inline-block; padding:.45rem 0; text-decoration:none; }
  nav a:hover { text-decoration:underline; }
  h1 { font-size:1.3rem; margin-top:1.25rem; }
  h2 { font-size:1.05rem; margin-top:1.75rem; }
  .scroll { overflow-x:auto; }
  table { border-collapse:collapse; width:100%; }
  th,td { text-align:left; padding:.4rem .6rem; border-bottom:1px solid var(--line); vertical-align:top; overflow-wrap:anywhere; }
  th { background:var(--surface); }
  label { display:block; margin:.65rem 0 .2rem; }
  input,select,textarea { font:inherit; max-width:100%; box-sizing:border-box; background:var(--surface); color:var(--fg); border:1px solid var(--field-line); border-radius:4px; padding:.35rem .5rem; }
  input[type=text],input[type=url],textarea { width:34rem; }
  textarea { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13px; }
  .muted { color:var(--muted); }
  .warn { color:var(--warn); }
  .ok { color:var(--ok); }
  code { overflow-wrap:anywhere; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13px; }
  form.inline { display:inline; }
  button { font:inherit; margin-top:.6rem; padding:.4rem .9rem; background:var(--accent); color:var(--on-accent); border:0; border-radius:4px; cursor:pointer; font-weight:500; }
  button:hover { background:var(--accent-hover); }
  button.secondary { background:transparent; color:var(--link); border:1px solid var(--field-line); margin-top:0; padding:.25rem .6rem; }
  button.danger { background:transparent; color:var(--warn); border:1px solid var(--field-line); margin-top:0; padding:.25rem .6rem; }
  .banner { padding:.55rem .8rem; border:1px solid var(--line); background:var(--surface); border-radius:4px; margin:1rem 0; }
  :focus-visible { outline:2px solid var(--link); outline-offset:2px; }
  @media (pointer:coarse), (max-width:40rem) { input,select,button,nav a { min-height:44px; } }
</style></head><body>
<nav>
  ${navLink(`${prefix}/users`, "Users & Gateways", active === "users")}
  ${navLink(`${prefix}/models`, "Model Catalog", active === "models")}
</nav>
<h1>${escapeHtml(title)}</h1>${body}</body></html>`;

  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "same-origin",
      "x-content-type-options": "nosniff",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 303,
    headers: {
      Location: location,
      "Cache-Control": "no-store",
    },
  });
}

function parseExtraHeadersInput(raw: string): Record<string, string> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith("{")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("extra_headers JSON must be an object");
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const key = k.trim();
      if (!key || typeof v !== "string") continue;
      if (/[\r\n]/.test(key) || /[\r\n]/.test(v)) {
        throw new Error("Header values cannot contain newlines");
      }
      out[key] = v.trim();
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  const out: Record<string, string> = {};
  for (const line of trimmed.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const idx = t.indexOf(":");
    if (idx <= 0) {
      throw new Error(`Invalid header line "${t}" (expected "Key: Value" or JSON object)`);
    }
    const key = t.slice(0, idx).trim();
    const val = t.slice(idx + 1).trim();
    if (!key) continue;
    out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatExtraHeadersForForm(headers?: Record<string, string>): string {
  if (!headers) return "";
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}

async function renderUsersPage(
  request: Request,
  env: AdminEnv,
  prefix: string,
  editUser?: string,
  notice?: string
): Promise<Response> {
  const url = new URL(request.url);
  const rules = await loadUserRules(env);
  const targetEdit = editUser ?? url.searchParams.get("edit")?.trim() ?? "";
  const editing = rules.find((r) => r.user === targetEdit);

  const savedBanner =
    notice ??
    (url.searchParams.get("saved") === "1"
      ? "User gateway rule saved."
      : url.searchParams.get("deleted") === "1"
        ? "User gateway rule deleted."
        : "");

  const rows =
    rules.length === 0
      ? `<tr><td colspan="6" class="muted">No per-user rules configured. All users fall back to the default AI Gateway.</td></tr>`
      : rules
          .map((r) => {
            const headersSummary = r.extra_headers
              ? Object.entries(r.extra_headers)
                  .map(([k, v]) => `${k}: ${v}`)
                  .join(", ")
              : "";
            return `<tr>
              <td><code>${escapeHtml(r.user)}</code></td>
              <td>${r.label ? escapeHtml(r.label) : '<span class="muted">—</span>'}</td>
              <td>${r.gateway_base_url ? `<code>${escapeHtml(r.gateway_base_url)}</code>` : r.gateway_id ? `<code>${escapeHtml(r.gateway_id)}</code>` : '<span class="muted">default</span>'}</td>
              <td>${headersSummary ? `<code>${escapeHtml(headersSummary)}</code>` : '<span class="muted">—</span>'}</td>
              <td>${r.disabled ? '<span class="warn">disabled</span>' : '<span class="ok">active</span>'}</td>
              <td>
                <a href="${escapeHtml(`${prefix}/users?edit=${encodeURIComponent(r.user)}`)}">Edit</a>
                <form class="inline" method="post" action="${escapeHtml(`${prefix}/users`)}">
                  <input type="hidden" name="action" value="delete">
                  <input type="hidden" name="user" value="${escapeHtml(r.user)}">
                  <button type="submit" class="danger">Delete</button>
                </form>
              </td>
            </tr>`;
          })
          .join("");

  const body = `
    ${savedBanner ? `<div class="banner ok">${escapeHtml(savedBanner)}</div>` : ""}
    <p class="muted">Per-user AI Gateway routing stored in <code>users.json</code> (KV). Unlisted users use the default gateway.</p>
    <div class="scroll">
      <table>
        <thead><tr><th>User (sub)</th><th>Label</th><th>Gateway</th><th>Extra Headers</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <h2>${editing ? `Edit rule: ${escapeHtml(editing.user)}` : "Add / Update User Gateway Rule"}</h2>
    <form method="post" action="${escapeHtml(`${prefix}/users`)}">
      <input type="hidden" name="action" value="save">
      <label for="user">User ID (<code>X-AF-User</code> / Access sub)</label>
      <input id="user" name="user" type="text" required value="${escapeHtml(editing?.user ?? "")}">

      <label for="label">Label (optional display name / email, sent as <code>X-AF-User-Label</code>)</label>
      <input id="label" name="label" type="text" value="${escapeHtml(editing?.label ?? "")}">

      <label for="gateway_id">AI Gateway ID slug (uses <code>AI_GATEWAY_ACCOUNT_ID</code>)</label>
      <input id="gateway_id" name="gateway_id" type="text" value="${escapeHtml(editing?.gateway_id ?? "")}">

      <label for="gateway_base_url">Custom Gateway Base URL (optional override)</label>
      <input id="gateway_base_url" name="gateway_base_url" type="url" value="${escapeHtml(editing?.gateway_base_url ?? "")}">

      <label for="extra_headers">Extra Headers (optional, one <code>Key: Value</code> per line or JSON object)</label>
      <textarea id="extra_headers" name="extra_headers" rows="3">${escapeHtml(formatExtraHeadersForForm(editing?.extra_headers))}</textarea>

      <label><input type="checkbox" name="disabled" value="1"${editing?.disabled ? " checked" : ""}> Disabled (block all <code>/v1/*</code> requests with 403)</label>

      <div><button type="submit">${editing ? "Update Rule" : "Save Rule"}</button></div>
    </form>`;

  return htmlPage("AI Proxy · Users & Gateways", prefix, "users", body);
}

async function handleUsersPost(request: Request, env: AdminEnv, prefix: string): Promise<Response> {
  if (!env.MODEL_CATALOG_KV) {
    return htmlPage(
      "Storage Unavailable",
      prefix,
      "users",
      `<p class="warn">MODEL_CATALOG_KV binding is not configured.</p>`,
      500
    );
  }

  const form = await request.formData();
  const action = String(form.get("action") ?? "save").trim();
  const user = String(form.get("user") ?? "").trim();

  if (!user) {
    return htmlPage(
      "Invalid Request",
      prefix,
      "users",
      `<p class="warn">User ID is required.</p><p><a href="${escapeHtml(`${prefix}/users`)}">Back</a></p>`,
      400
    );
  }

  const rules = await loadUserRules(env);

  if (action === "delete") {
    const next = rules.filter((r) => r.user !== user);
    await saveUserRules(env, next);
    return redirect(`${prefix}/users?deleted=1`);
  }

  let extraHeaders: Record<string, string> | undefined;
  try {
    extraHeaders = parseExtraHeadersInput(String(form.get("extra_headers") ?? ""));
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid extra_headers";
    return htmlPage(
      "Invalid Headers",
      prefix,
      "users",
      `<p class="warn">${escapeHtml(msg)}</p><p><a href="${escapeHtml(`${prefix}/users?edit=${encodeURIComponent(user)}`)}">Back</a></p>`,
      400
    );
  }

  const label = String(form.get("label") ?? "").trim();
  const gatewayId = String(form.get("gateway_id") ?? "").trim();
  const gatewayBaseUrl = String(form.get("gateway_base_url") ?? "").trim().replace(/\/+$/, "");
  const disabled = form.get("disabled") === "1";

  const rule: UserGatewayRule = {
    user,
    ...(label ? { label } : {}),
    ...(gatewayId ? { gateway_id: gatewayId } : {}),
    ...(gatewayBaseUrl ? { gateway_base_url: gatewayBaseUrl } : {}),
    ...(extraHeaders ? { extra_headers: extraHeaders } : {}),
    ...(disabled ? { disabled: true } : {}),
  };

  const idx = rules.findIndex((r) => r.user === user);
  const next = [...rules];
  if (idx >= 0) {
    next[idx] = rule;
  } else {
    next.push(rule);
  }

  await saveUserRules(env, next);
  return redirect(`${prefix}/users?saved=1`);
}

async function renderModelsPage(request: Request, env: AdminEnv, prefix: string): Promise<Response> {
  const url = new URL(request.url);
  const saved = url.searchParams.get("saved") === "1";

  let rawJson = "";
  if (env.MODEL_CATALOG_KV) {
    const fromKv = await env.MODEL_CATALOG_KV.get(CATALOG_KV_KEY, "text");
    if (typeof fromKv === "string" && fromKv.trim()) {
      rawJson = fromKv;
    }
  }
  if (!rawJson) {
    const catalog = await loadCatalog(env);
    rawJson = JSON.stringify(catalog, null, 2);
  }

  const models = await loadCatalog(env);
  const rows =
    models.length === 0
      ? `<tr><td colspan="4" class="muted">Catalog is empty.</td></tr>`
      : models
          .map(
            (m) => `<tr>
              <td><code>${escapeHtml(m.id)}</code></td>
              <td>${escapeHtml(m.owned_by)}</td>
              <td>${m.upstream_model ? `<code>${escapeHtml(m.upstream_model)}</code>` : '<span class="muted">—</span>'}</td>
              <td>${m.context_length !== undefined ? String(m.context_length) : '<span class="muted">—</span>'}</td>
            </tr>`
          )
          .join("");

  const body = `
    ${saved ? '<div class="banner ok">Model catalog saved and cache cleared.</div>' : ""}
    <p class="muted">Curated model allowlist stored at <code>${escapeHtml(CATALOG_KV_KEY)}</code> in KV.</p>
    <div class="scroll">
      <table>
        <thead><tr><th>Model ID</th><th>Owned By</th><th>Upstream Alias</th><th>Context Length</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <h2>Edit <code>models.json</code></h2>
    <form method="post" action="${escapeHtml(`${prefix}/models`)}">
      <label for="catalog_json">JSON Array of <code>{ id, owned_by, upstream_model?, context_length? }</code></label>
      <textarea id="catalog_json" name="catalog_json" rows="14">${escapeHtml(rawJson)}</textarea>
      <div><button type="submit">Validate &amp; Save Catalog</button></div>
    </form>`;

  return htmlPage("AI Proxy · Model Catalog", prefix, "models", body);
}

async function handleModelsPost(request: Request, env: AdminEnv, prefix: string): Promise<Response> {
  if (!env.MODEL_CATALOG_KV) {
    return htmlPage(
      "Storage Unavailable",
      prefix,
      "models",
      `<p class="warn">MODEL_CATALOG_KV binding is not configured.</p>`,
      500
    );
  }

  const form = await request.formData();
  const raw = String(form.get("catalog_json") ?? "");

  let parsed;
  try {
    parsed = parseCatalogJson(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid catalog JSON";
    return htmlPage(
      "Invalid Catalog JSON",
      prefix,
      "models",
      `<p class="warn">${escapeHtml(msg)}</p><p>Nothing was saved. <a href="${escapeHtml(`${prefix}/models`)}">Back</a></p>`,
      400
    );
  }

  await env.MODEL_CATALOG_KV.put(CATALOG_KV_KEY, JSON.stringify(parsed, null, 2));
  resetCatalogCache();
  return redirect(`${prefix}/models?saved=1`);
}

export async function handleAdmin(request: Request, env: AdminEnv): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const prefix = resolvePrefix(request);

  if (request.method === "GET" && (path === "/admin" || path === "/admin/users")) {
    return renderUsersPage(request, env, prefix);
  }

  if (request.method === "POST" && path === "/admin/users") {
    return handleUsersPost(request, env, prefix);
  }

  if (request.method === "GET" && path === "/admin/models") {
    return renderModelsPage(request, env, prefix);
  }

  if (request.method === "POST" && path === "/admin/models") {
    return handleModelsPost(request, env, prefix);
  }

  return htmlPage(
    "Not Found",
    prefix,
    "users",
    `<p class="warn">Unknown admin route.</p><p><a href="${escapeHtml(`${prefix}/users`)}">Go to Users &amp; Gateways</a></p>`,
    404
  );
}
