import {
  CATALOG_KV_KEY,
  CuratedModel,
  loadCatalog,
  parseCatalogJson,
  resetCatalogCache,
} from "./catalog";
import {
  AssignmentsConfig,
  BaseConfig,
  EffectiveEnv,
  isValidHttpsUrl,
  loadAssignments,
  loadBaseConfig,
  parseAssignmentsJson,
  resolveEffective,
  saveAssignments,
  saveBaseConfig,
} from "./effective";
import {
  baseSecretKey,
  deleteSealedToken,
  hasSealedToken,
  putSealedToken,
  teamSecretKey,
  userSecretKey,
} from "./secrets";
import { loadTeams, saveTeams, TeamRule } from "./teams";
import { loadUserRules, saveUserRules, UserGatewayRule } from "./users";

export type AdminEnv = EffectiveEnv;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const ADMIN_PREFIX_RE = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;

export function resolvePrefix(request: Request): string {
  const raw = request.headers.get("X-AF-Admin-Prefix")?.trim();
  if (!raw) return "/admin";
  const normalized = raw.replace(/\/+$/, "");
  if (!normalized || !ADMIN_PREFIX_RE.test(normalized)) {
    return "/admin";
  }
  return normalized;
}

function htmlPage(
  title: string,
  prefix: string,
  active: "users" | "teams" | "base" | "models",
  body: string,
  status = 200
): Response {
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
  input[type=text],input[type=password],input[type=url],select,textarea { width:34rem; }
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
  ${navLink(`${prefix}/users`, "Users", active === "users")}
  ${navLink(`${prefix}/teams`, "Teams", active === "teams")}
  ${navLink(`${prefix}/base`, "Base Config", active === "base")}
  ${navLink(`${prefix}/models`, "Models", active === "models")}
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

function parseModelsListInput(raw: string): string[] | undefined {
  const items = raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? Array.from(new Set(items)) : undefined;
}

async function renderUsersPage(
  request: Request,
  env: AdminEnv,
  prefix: string
): Promise<Response> {
  const url = new URL(request.url);
  const [rules, teams] = await Promise.all([loadUserRules(env), loadTeams(env)]);
  const targetEdit = url.searchParams.get("edit")?.trim() ?? "";
  const editing = rules.find((r) => r.user === targetEdit);

  const savedBanner =
    url.searchParams.get("saved") === "1"
      ? "User gateway rule saved."
      : url.searchParams.get("deleted") === "1"
        ? "User gateway rule deleted."
        : "";

  const effectiveList = await Promise.all(
    rules.map((r) => resolveEffective(r.user, env, { label: r.label, includeToken: false }))
  );

  const rows =
    rules.length === 0
      ? `<tr><td colspan="7" class="muted">No per-user rules configured. Users inherit team/base defaults via assignments.</td></tr>`
      : rules
          .map((r, i) => {
            const eff = effectiveList[i];
            const teamDisplay = eff.team
              ? `<code>${escapeHtml(eff.team.id)}</code> <span class="muted">(${escapeHtml(eff.teamSource)})</span>`
              : `<span class="muted">none</span>`;
            const gwDisplay = eff.gateway
              ? `<code>${escapeHtml(eff.gateway)}</code> <span class="muted">(${escapeHtml(eff.gatewaySource)})</span>`
              : `<span class="muted">unconfigured</span>`;
            const tokenClass = eff.tokenSource === "none" ? "warn" : "ok";
            return `<tr>
              <td><code>${escapeHtml(r.user)}</code>${r.label ? `<div class="muted">${escapeHtml(r.label)}</div>` : ""}</td>
              <td>${teamDisplay}</td>
              <td>${gwDisplay}</td>
              <td><span class="${tokenClass}">${escapeHtml(eff.tokenSource)}</span></td>
              <td>${r.extra_headers ? `<code>${escapeHtml(Object.keys(r.extra_headers).join(", "))}</code>` : '<span class="muted">—</span>'}</td>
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

  const teamOptions = [
    `<option value="">(Inherit via assignments / default)</option>`,
    ...teams.map(
      (t) =>
        `<option value="${escapeHtml(t.id)}"${editing?.team_id === t.id ? " selected" : ""}>${escapeHtml(t.name)} (${escapeHtml(t.id)})</option>`
    ),
  ].join("");

  const body = `
    ${savedBanner ? `<div class="banner ok">${escapeHtml(savedBanner)}</div>` : ""}
    <p class="muted">Effective resolution order: <strong>User Override &gt; Resolved Team &gt; Base Config</strong>.</p>
    <div class="scroll">
      <table>
        <thead><tr><th>User</th><th>Effective Team</th><th>Effective Gateway</th><th>Token Source</th><th>Extra Headers</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <h2>${editing ? `Edit rule: ${escapeHtml(editing.user)}` : "Add / Update User Rule"}</h2>
    <form method="post" action="${escapeHtml(`${prefix}/users`)}">
      <input type="hidden" name="action" value="save">
      <label for="user">User ID (<code>X-AF-User</code> / Access sub)</label>
      <input id="user" name="user" type="text" required value="${escapeHtml(editing?.user ?? "")}">

      <label for="label">Label (optional email / display name, sent as <code>X-AF-User-Label</code>)</label>
      <input id="label" name="label" type="text" value="${escapeHtml(editing?.label ?? "")}">

      <label for="team_id">Team Override</label>
      <select id="team_id" name="team_id">${teamOptions}</select>

      <label for="gateway_id">AI Gateway ID slug override (optional, uses <code>AI_GATEWAY_ACCOUNT_ID</code>)</label>
      <input id="gateway_id" name="gateway_id" type="text" value="${escapeHtml(editing?.gateway_id ?? "")}">

      <label for="gateway_base_url">Custom Gateway Base URL override (optional)</label>
      <input id="gateway_base_url" name="gateway_base_url" type="url" value="${escapeHtml(editing?.gateway_base_url ?? "")}">

      <label for="api_token">Per-user AI Gateway API Token override (write-only, encrypted with <code>MASTER_KEY</code>; blank = inherit)</label>
      <input id="api_token" name="api_token" type="password" autocomplete="new-password" placeholder="Enter new token to set/rotate">

      <label><input type="checkbox" name="clear_token" value="1"> Clear stored user token override</label>

      <label for="extra_headers">Extra Headers (optional, one <code>Key: Value</code> per line or JSON object)</label>
      <textarea id="extra_headers" name="extra_headers" rows="3">${escapeHtml(formatExtraHeadersForForm(editing?.extra_headers))}</textarea>

      <label><input type="checkbox" name="disabled" value="1"${editing?.disabled ? " checked" : ""}> Disabled (block all <code>/v1/*</code> requests with 403)</label>

      <div><button type="submit">${editing ? "Update Rule" : "Save Rule"}</button></div>
    </form>`;

  return htmlPage("AI Proxy · Users", prefix, "users", body);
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
    await deleteSealedToken(env.MODEL_CATALOG_KV, userSecretKey(user));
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
  const teamId = String(form.get("team_id") ?? "").trim();
  const gatewayId = String(form.get("gateway_id") ?? "").trim();
  const gatewayBaseUrl = String(form.get("gateway_base_url") ?? "").trim().replace(/\/+$/, "");
  const disabled = form.get("disabled") === "1";

  if (gatewayBaseUrl && !isValidHttpsUrl(gatewayBaseUrl)) {
    return htmlPage(
      "Invalid Gateway Base URL",
      prefix,
      "users",
      `<p class="warn">Custom Gateway Base URL must be a valid https:// URL.</p><p><a href="${escapeHtml(`${prefix}/users?edit=${encodeURIComponent(user)}`)}">Back</a></p>`,
      400
    );
  }

  const apiToken = String(form.get("api_token") ?? "").trim();
  const clearToken = form.get("clear_token") === "1";
  if (apiToken) {
    if (!env.MASTER_KEY) {
      return htmlPage(
        "MASTER_KEY Missing",
        prefix,
        "users",
        `<p class="warn">MASTER_KEY secret is not configured on cf-ai-proxy.</p>`,
        500
      );
    }
    await putSealedToken(env.MODEL_CATALOG_KV, env.MASTER_KEY, userSecretKey(user), apiToken);
  } else if (clearToken) {
    await deleteSealedToken(env.MODEL_CATALOG_KV, userSecretKey(user));
  }

  const rule: UserGatewayRule = {
    user,
    ...(label ? { label } : {}),
    ...(teamId ? { team_id: teamId } : {}),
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

async function renderTeamsPage(request: Request, env: AdminEnv, prefix: string): Promise<Response> {
  const url = new URL(request.url);
  const [teams, assignments] = await Promise.all([loadTeams(env), loadAssignments(env)]);
  const targetEdit = url.searchParams.get("edit")?.trim() ?? "";
  const editing = teams.find((t) => t.id === targetEdit);

  const syncAvailable = request.headers.get("X-AF-Sync-Available")?.trim() === "1";

  const banner =
    url.searchParams.get("saved") === "1"
      ? "Team saved."
      : url.searchParams.get("deleted") === "1"
        ? "Team deleted."
        : url.searchParams.get("assignments_saved") === "1"
          ? "Assignments saved."
          : url.searchParams.get("synced") === "1"
            ? "Synced roles and assignments from Agent Flare."
            : "";

  const tokenFlags = await Promise.all(
    teams.map((t) => hasSealedToken(env.MODEL_CATALOG_KV, teamSecretKey(t.id)))
  );

  const rows =
    teams.length === 0
      ? `<tr><td colspan="6" class="muted">No teams configured yet.</td></tr>`
      : teams
          .map((t, i) => {
            const gw = t.gateway_base_url
              ? `<code>${escapeHtml(t.gateway_base_url)}</code>`
              : t.gateway_id
                ? `<code>${escapeHtml(t.gateway_id)}</code>`
                : '<span class="muted">base / env</span>';
            const models = t.models?.length
              ? `<code>${escapeHtml(t.models.join(", "))}</code>`
              : '<span class="muted">all catalog models</span>';
            const tokenStatus = tokenFlags[i]
              ? '<span class="ok">configured</span>'
              : '<span class="muted">inherit base</span>';
            return `<tr>
              <td><code>${escapeHtml(t.id)}</code>${t.is_default ? ' <span class="ok">(default)</span>' : ""}</td>
              <td>${escapeHtml(t.name)}</td>
              <td>${gw}</td>
              <td>${models}</td>
              <td>${tokenStatus}</td>
              <td>
                <a href="${escapeHtml(`${prefix}/teams?edit=${encodeURIComponent(t.id)}`)}">Edit</a>
                <form class="inline" method="post" action="${escapeHtml(`${prefix}/teams`)}">
                  <input type="hidden" name="action" value="delete">
                  <input type="hidden" name="id" value="${escapeHtml(t.id)}">
                  <button type="submit" class="danger">Delete</button>
                </form>
              </td>
            </tr>`;
          })
          .join("");

  const body = `
    ${banner ? `<div class="banner ok">${escapeHtml(banner)}</div>` : ""}
    <p class="muted">Teams group users onto shared AI Gateways, encrypted API tokens, and optional model subsets.</p>
    ${syncAvailable ? `<p><form class="inline" method="post" action="${escapeHtml(`${prefix}/sync-from-agent-flare`)}"><button type="submit" class="secondary">Sync Roles from Agent Flare</button></form></p>` : ""}
    <div class="scroll">
      <table>
        <thead><tr><th>Team ID</th><th>Name</th><th>Gateway</th><th>Allowed Models</th><th>Token</th><th>Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <h2>${editing ? `Edit Team: ${escapeHtml(editing.id)}` : "Add / Update Team"}</h2>
    <form method="post" action="${escapeHtml(`${prefix}/teams`)}">
      <input type="hidden" name="action" value="save">
      <label for="id">Team ID (slug, e.g. <code>engineering</code>)</label>
      <input id="id" name="id" type="text" required value="${escapeHtml(editing?.id ?? "")}">

      <label for="name">Display Name</label>
      <input id="name" name="name" type="text" required value="${escapeHtml(editing?.name ?? "")}">

      <label for="gateway_id">AI Gateway ID slug (uses <code>AI_GATEWAY_ACCOUNT_ID</code>)</label>
      <input id="gateway_id" name="gateway_id" type="text" value="${escapeHtml(editing?.gateway_id ?? "")}">

      <label for="gateway_base_url">Custom Gateway Base URL (optional override)</label>
      <input id="gateway_base_url" name="gateway_base_url" type="url" value="${escapeHtml(editing?.gateway_base_url ?? "")}">

      <label for="models">Allowed Models (optional, comma or newline separated; blank = full catalog)</label>
      <textarea id="models" name="models" rows="2">${escapeHtml(editing?.models?.join(", ") ?? "")}</textarea>

      <label for="api_token">AI Gateway API Token (write-only, encrypted with <code>MASTER_KEY</code>; leave blank to keep existing)</label>
      <input id="api_token" name="api_token" type="password" autocomplete="new-password" placeholder="Enter new token to set/rotate">

      <label><input type="checkbox" name="clear_token" value="1"> Clear stored team token</label>
      <label><input type="checkbox" name="is_default" value="1"${editing?.is_default ? " checked" : ""}> Default team</label>

      <div><button type="submit">${editing ? "Update Team" : "Save Team"}</button></div>
    </form>

    <h2>Team Assignments (<code>assignments.json</code>)</h2>
    <p class="muted">Assign users or email domains to teams automatically: <code>users[sub|email] &gt; domains[domain] &gt; default</code>.</p>
    <form method="post" action="${escapeHtml(`${prefix}/teams`)}">
      <input type="hidden" name="action" value="save_assignments">
      <label for="assignments_json">Assignments JSON (<code>{ default?, users: {}, domains: {} }</code>)</label>
      <textarea id="assignments_json" name="assignments_json" rows="8">${escapeHtml(JSON.stringify(assignments, null, 2))}</textarea>
      <div><button type="submit">Save Assignments</button></div>
    </form>`;

  return htmlPage("AI Proxy · Teams", prefix, "teams", body);
}

async function handleTeamsPost(request: Request, env: AdminEnv, prefix: string): Promise<Response> {
  if (!env.MODEL_CATALOG_KV) {
    return htmlPage(
      "Storage Unavailable",
      prefix,
      "teams",
      `<p class="warn">MODEL_CATALOG_KV binding is not configured.</p>`,
      500
    );
  }

  const form = await request.formData();
  const action = String(form.get("action") ?? "save").trim();

  if (action === "save_assignments") {
    let parsed: AssignmentsConfig;
    try {
      parsed = parseAssignmentsJson(String(form.get("assignments_json") ?? "{}"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid assignments JSON";
      return htmlPage(
        "Invalid Assignments JSON",
        prefix,
        "teams",
        `<p class="warn">${escapeHtml(msg)}</p><p><a href="${escapeHtml(`${prefix}/teams`)}">Back</a></p>`,
        400
      );
    }
    await saveAssignments(env, parsed);
    return redirect(`${prefix}/teams?assignments_saved=1`);
  }

  const id = String(form.get("id") ?? "").trim();
  if (!id) {
    return htmlPage(
      "Invalid Request",
      prefix,
      "teams",
      `<p class="warn">Team ID is required.</p><p><a href="${escapeHtml(`${prefix}/teams`)}">Back</a></p>`,
      400
    );
  }

  const teams = await loadTeams(env);

  if (action === "delete") {
    await saveTeams(
      env,
      teams.filter((t) => t.id !== id)
    );
    await deleteSealedToken(env.MODEL_CATALOG_KV, teamSecretKey(id));
    return redirect(`${prefix}/teams?deleted=1`);
  }

  const name = String(form.get("name") ?? "").trim() || id;
  const gatewayId = String(form.get("gateway_id") ?? "").trim();
  const gatewayBaseUrl = String(form.get("gateway_base_url") ?? "").trim().replace(/\/+$/, "");
  const models = parseModelsListInput(String(form.get("models") ?? ""));
  const isDefault = form.get("is_default") === "1";
  const apiToken = String(form.get("api_token") ?? "").trim();
  const clearToken = form.get("clear_token") === "1";

  if (gatewayBaseUrl && !isValidHttpsUrl(gatewayBaseUrl)) {
    return htmlPage(
      "Invalid Gateway Base URL",
      prefix,
      "teams",
      `<p class="warn">Custom Gateway Base URL must be a valid https:// URL.</p><p><a href="${escapeHtml(`${prefix}/teams?edit=${encodeURIComponent(id)}`)}">Back</a></p>`,
      400
    );
  }

  if (apiToken) {
    if (!env.MASTER_KEY) {
      return htmlPage(
        "MASTER_KEY Missing",
        prefix,
        "teams",
        `<p class="warn">MASTER_KEY secret is not configured on cf-ai-proxy.</p>`,
        500
      );
    }
    await putSealedToken(env.MODEL_CATALOG_KV, env.MASTER_KEY, teamSecretKey(id), apiToken);
  } else if (clearToken) {
    await deleteSealedToken(env.MODEL_CATALOG_KV, teamSecretKey(id));
  }

  const team: TeamRule = {
    id,
    name,
    ...(gatewayId ? { gateway_id: gatewayId } : {}),
    ...(gatewayBaseUrl ? { gateway_base_url: gatewayBaseUrl } : {}),
    ...(models ? { models } : {}),
    ...(isDefault ? { is_default: true } : {}),
  };

  const next = teams.map((t) => (isDefault && t.id !== id ? { ...t, is_default: undefined } : t));
  const idx = next.findIndex((t) => t.id === id);
  if (idx >= 0) {
    next[idx] = team;
  } else {
    next.push(team);
  }

  await saveTeams(env, next);
  return redirect(`${prefix}/teams?saved=1`);
}

async function renderBasePage(request: Request, env: AdminEnv, prefix: string): Promise<Response> {
  const url = new URL(request.url);
  const saved = url.searchParams.get("saved") === "1";
  const [base, hasToken] = await Promise.all([
    loadBaseConfig(env),
    hasSealedToken(env.MODEL_CATALOG_KV, baseSecretKey()),
  ]);

  const body = `
    ${saved ? '<div class="banner ok">Base configuration saved.</div>' : ""}
    <p class="muted">Global fallback AI Gateway and encrypted token (<code>secret:base</code>) used when neither the user nor their team specifies one.</p>
    <p>Base token status: ${hasToken ? '<span class="ok">configured</span>' : '<span class="warn">not set</span>'}</p>
    <form method="post" action="${escapeHtml(`${prefix}/base`)}">
      <label for="gateway_id">Default AI Gateway ID slug (uses <code>AI_GATEWAY_ACCOUNT_ID</code>)</label>
      <input id="gateway_id" name="gateway_id" type="text" value="${escapeHtml(base.gateway_id ?? "")}">

      <label for="gateway_base_url">Custom Default Gateway Base URL (optional override)</label>
      <input id="gateway_base_url" name="gateway_base_url" type="url" value="${escapeHtml(base.gateway_base_url ?? "")}">

      <label for="api_token">Base AI Gateway API Token (write-only, encrypted with <code>MASTER_KEY</code>; blank = keep existing)</label>
      <input id="api_token" name="api_token" type="password" autocomplete="new-password" placeholder="Enter new token to set/rotate">

      <label><input type="checkbox" name="clear_token" value="1"> Clear stored base token</label>

      <div><button type="submit">Save Base Config</button></div>
    </form>`;

  return htmlPage("AI Proxy · Base Config", prefix, "base", body);
}

async function handleBasePost(request: Request, env: AdminEnv, prefix: string): Promise<Response> {
  if (!env.MODEL_CATALOG_KV) {
    return htmlPage(
      "Storage Unavailable",
      prefix,
      "base",
      `<p class="warn">MODEL_CATALOG_KV binding is not configured.</p>`,
      500
    );
  }

  const form = await request.formData();
  const gatewayId = String(form.get("gateway_id") ?? "").trim();
  const gatewayBaseUrl = String(form.get("gateway_base_url") ?? "").trim().replace(/\/+$/, "");
  const apiToken = String(form.get("api_token") ?? "").trim();
  const clearToken = form.get("clear_token") === "1";

  if (gatewayBaseUrl && !isValidHttpsUrl(gatewayBaseUrl)) {
    return htmlPage(
      "Invalid Gateway Base URL",
      prefix,
      "base",
      `<p class="warn">Custom Default Gateway Base URL must be a valid https:// URL.</p><p><a href="${escapeHtml(`${prefix}/base`)}">Back</a></p>`,
      400
    );
  }

  if (apiToken) {
    if (!env.MASTER_KEY) {
      return htmlPage(
        "MASTER_KEY Missing",
        prefix,
        "base",
        `<p class="warn">MASTER_KEY secret is not configured on cf-ai-proxy.</p>`,
        500
      );
    }
    await putSealedToken(env.MODEL_CATALOG_KV, env.MASTER_KEY, baseSecretKey(), apiToken);
  } else if (clearToken) {
    await deleteSealedToken(env.MODEL_CATALOG_KV, baseSecretKey());
  }

  const next: BaseConfig = {
    ...(gatewayId ? { gateway_id: gatewayId } : {}),
    ...(gatewayBaseUrl ? { gateway_base_url: gatewayBaseUrl } : {}),
  };
  await saveBaseConfig(env, next);
  return redirect(`${prefix}/base?saved=1`);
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
  const models = await loadCatalog(env);
  if (!rawJson) {
    rawJson = JSON.stringify(models, null, 2);
  }

  const editParam = url.searchParams.get("edit");
  const editIndex =
    editParam !== null && /^\d+$/.test(editParam) ? Number.parseInt(editParam, 10) : -1;
  const editing = editIndex >= 0 && editIndex < models.length ? models[editIndex] : undefined;

  const rows =
    models.length === 0
      ? `<tr><td colspan="5" class="muted">Catalog is empty.</td></tr>`
      : models
          .map(
            (m, i) => `<tr>
              <td><code>${escapeHtml(m.id)}</code></td>
              <td>${m.upstream_model ? `<code>${escapeHtml(m.upstream_model)}</code>` : '<span class="muted">—</span>'}</td>
              <td>${escapeHtml(m.owned_by)}</td>
              <td>${m.context_length !== undefined ? String(m.context_length) : '<span class="muted">—</span>'}</td>
              <td>
                <a href="${escapeHtml(`${prefix}/models?edit=${i}`)}">Edit</a>
                <form class="inline" method="post" action="${escapeHtml(`${prefix}/models`)}">
                  <input type="hidden" name="action" value="move_up">
                  <input type="hidden" name="index" value="${i}">
                  <button type="submit" class="secondary"${i === 0 ? " disabled" : ""}>Up</button>
                </form>
                <form class="inline" method="post" action="${escapeHtml(`${prefix}/models`)}">
                  <input type="hidden" name="action" value="move_down">
                  <input type="hidden" name="index" value="${i}">
                  <button type="submit" class="secondary"${i === models.length - 1 ? " disabled" : ""}>Down</button>
                </form>
                <form class="inline" method="post" action="${escapeHtml(`${prefix}/models`)}">
                  <input type="hidden" name="action" value="delete">
                  <input type="hidden" name="index" value="${i}">
                  <button type="submit" class="danger">Delete</button>
                </form>
              </td>
            </tr>`
          )
          .join("");

  const body = `
    ${saved ? '<div class="banner ok">Model catalog saved and cache cleared.</div>' : ""}
    <p class="muted">Curated model allowlist stored at <code>${escapeHtml(CATALOG_KV_KEY)}</code> in KV. Order here controls picker order.</p>
    <div class="scroll">
      <table>
        <thead><tr><th>Display Name (<code>id</code>)</th><th>Upstream Model</th><th>Owned By</th><th>Context Length</th><th>Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <h2>${editing ? `Edit Model #${editIndex + 1}` : "Add Model"}</h2>
    <form method="post" action="${escapeHtml(`${prefix}/models`)}">
      <input type="hidden" name="action" value="save_model">
      ${editing ? `<input type="hidden" name="index" value="${editIndex}">` : ""}
      <label for="model_id">Display Name (<code>id</code>, e.g. <code>..$ CF Gemma 4 26b (256k)</code>)</label>
      <input id="model_id" name="id" type="text" required value="${escapeHtml(editing?.id ?? "")}">

      <label for="upstream_model">Upstream Model ID (optional, e.g. <code>@cf/google/gemma-4-26b-a4b-it</code>)</label>
      <input id="upstream_model" name="upstream_model" type="text" value="${escapeHtml(editing?.upstream_model ?? "")}">

      <label for="owned_by">Owned By</label>
      <input id="owned_by" name="owned_by" type="text" required value="${escapeHtml(editing?.owned_by ?? "cloudflare")}">

      <label for="context_length">Context Length (optional)</label>
      <input id="context_length" name="context_length" type="text" inputmode="numeric" value="${editing?.context_length !== undefined ? String(editing.context_length) : ""}">

      <div>
        <button type="submit">${editing ? "Update Model" : "Add Model"}</button>
        ${editing ? ` <a href="${escapeHtml(`${prefix}/models`)}" style="margin-left:.6rem">Cancel</a>` : ""}
      </div>
    </form>

    <details style="margin-top:1.75rem">
      <summary style="cursor:pointer;color:var(--link)">Raw JSON Editor (bulk edit <code>models.json</code>)</summary>
      <form method="post" action="${escapeHtml(`${prefix}/models`)}" style="margin-top:.75rem">
        <input type="hidden" name="action" value="save_raw">
        <label for="catalog_json">JSON Array of <code>{ id, owned_by, upstream_model?, context_length? }</code></label>
        <textarea id="catalog_json" name="catalog_json" rows="14">${escapeHtml(rawJson)}</textarea>
        <div><button type="submit">Validate &amp; Save Raw JSON</button></div>
      </form>
    </details>`;

  return htmlPage("AI Proxy · Model Catalog", prefix, "models", body);
}

async function saveCatalogList(env: AdminEnv, models: CuratedModel[]): Promise<void> {
  if (!env.MODEL_CATALOG_KV) {
    throw new Error("MODEL_CATALOG_KV binding is not configured");
  }
  await env.MODEL_CATALOG_KV.put(CATALOG_KV_KEY, JSON.stringify(models, null, 2));
  resetCatalogCache();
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
  const action = String(form.get("action") ?? "save_raw").trim();

  if (action === "save_raw") {
    const raw = String(form.get("catalog_json") ?? "");
    let parsed: CuratedModel[];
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
    await saveCatalogList(env, parsed);
    return redirect(`${prefix}/models?saved=1`);
  }

  const models = [...(await loadCatalog(env))];
  const rawIndex = form.get("index");
  const index = rawIndex !== null && /^\d+$/.test(String(rawIndex)) ? Number.parseInt(String(rawIndex), 10) : -1;

  if (action === "move_up" && index > 0 && index < models.length) {
    [models[index - 1], models[index]] = [models[index], models[index - 1]];
    await saveCatalogList(env, models);
    return redirect(`${prefix}/models?saved=1`);
  }

  if (action === "move_down" && index >= 0 && index < models.length - 1) {
    [models[index], models[index + 1]] = [models[index + 1], models[index]];
    await saveCatalogList(env, models);
    return redirect(`${prefix}/models?saved=1`);
  }

  if (action === "delete" && index >= 0 && index < models.length) {
    models.splice(index, 1);
    await saveCatalogList(env, models);
    return redirect(`${prefix}/models?saved=1`);
  }

  if (action === "save_model") {
    const id = String(form.get("id") ?? "").trim();
    const ownedBy = String(form.get("owned_by") ?? "").trim() || "cloudflare";
    const upstreamModel = String(form.get("upstream_model") ?? "").trim();
    const rawCtx = String(form.get("context_length") ?? "").trim();

    if (!id) {
      return htmlPage(
        "Invalid Model",
        prefix,
        "models",
        `<p class="warn">Display Name (id) is required.</p><p><a href="${escapeHtml(`${prefix}/models`)}">Back</a></p>`,
        400
      );
    }

    let contextLength: number | undefined;
    if (rawCtx) {
      const n = Number(rawCtx);
      if (!Number.isFinite(n) || n <= 0) {
        return htmlPage(
          "Invalid Context Length",
          prefix,
          "models",
          `<p class="warn">Context Length must be a positive number.</p><p><a href="${escapeHtml(`${prefix}/models`)}">Back</a></p>`,
          400
        );
      }
      contextLength = Math.floor(n);
    }

    const entry: CuratedModel = {
      id,
      owned_by: ownedBy,
      ...(upstreamModel ? { upstream_model: upstreamModel } : {}),
      ...(contextLength !== undefined ? { context_length: contextLength } : {}),
    };

    if (index >= 0 && index < models.length) {
      models[index] = entry;
    } else {
      const existingIdx = models.findIndex((m) => m.id === id);
      if (existingIdx >= 0) {
        models[existingIdx] = entry;
      } else {
        models.push(entry);
      }
    }

    await saveCatalogList(env, models);
    return redirect(`${prefix}/models?saved=1`);
  }

  return redirect(`${prefix}/models`);
}

const SYNC_ROLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

interface SyncRoleInput {
  id: string;
  name?: string;
  gateway_id?: string;
}

function normalizeSyncStringMap(raw: unknown): Record<string, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim().toLowerCase();
    const val = typeof v === "string" ? v.trim() : "";
    if (key && val) out[key] = val;
  }
  return out;
}

async function handleSyncTeamsPost(request: Request, env: AdminEnv): Promise<Response> {
  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  if (!env.MODEL_CATALOG_KV) {
    return jsonRes({ error: "MODEL_CATALOG_KV is not configured" }, 500);
  }

  let body: {
    roles?: unknown;
    assignments?: { default?: unknown; users?: unknown; domains?: unknown };
    prune?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return jsonRes({ error: "invalid JSON body" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.roles)) {
    return jsonRes({ error: "roles array is required" }, 400);
  }

  const prune = body.prune === true;
  const incomingRoles: SyncRoleInput[] = [];
  const incomingRoleIds = new Set<string>();
  for (const rawRole of body.roles) {
    if (!rawRole || typeof rawRole !== "object" || Array.isArray(rawRole)) continue;
    const r = rawRole as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id.trim() : "";
    if (!id || !SYNC_ROLE_ID_RE.test(id) || incomingRoleIds.has(id)) continue;
    incomingRoleIds.add(id);
    const name = typeof r.name === "string" && r.name.trim() ? r.name.trim() : id;
    const gatewayId =
      typeof r.gateway_id === "string" && SYNC_ROLE_ID_RE.test(r.gateway_id.trim())
        ? r.gateway_id.trim()
        : undefined;
    incomingRoles.push({ id, name, ...(gatewayId ? { gateway_id: gatewayId } : {}) });
  }

  const [existingTeams, existingAssignments] = await Promise.all([
    loadTeams(env),
    loadAssignments(env),
  ]);
  const existingById = new Map<string, TeamRule>(existingTeams.map((t) => [t.id, { ...t }]));
  const manualOnlyIds = new Set<string>();
  for (const t of existingTeams) {
    if (!incomingRoleIds.has(t.id)) manualOnlyIds.add(t.id);
  }

  let createdTeams = 0;
  let existingCount = 0;
  const nextTeams: TeamRule[] = [];

  for (const role of incomingRoles) {
    const existing = existingById.get(role.id);
    if (existing) {
      existingCount += 1;
      nextTeams.push({ ...existing });
    } else {
      createdTeams += 1;
      nextTeams.push({
        id: role.id,
        name: role.name || role.id,
        ...(role.gateway_id ? { gateway_id: role.gateway_id } : {}),
      });
    }
  }

  if (!prune) {
    for (const t of existingTeams) {
      if (manualOnlyIds.has(t.id)) {
        nextTeams.push({ ...t });
      }
    }
  }

  const rawDefault =
    typeof body.assignments?.default === "string" ? body.assignments.default.trim() : "";
  const hasMatchingIncomingDefault =
    Boolean(rawDefault) && nextTeams.some((t) => t.id === rawDefault);

  if (hasMatchingIncomingDefault) {
    for (const t of nextTeams) {
      if (t.id === rawDefault) {
        t.is_default = true;
      } else {
        delete t.is_default;
      }
    }
  }

  await saveTeams(env, nextTeams);

  const incomingUsers = normalizeSyncStringMap(body.assignments?.users);
  const incomingDomains = normalizeSyncStringMap(body.assignments?.domains);

  const nextUsers: Record<string, string> = {};
  for (const [k, v] of Object.entries(existingAssignments.users)) {
    if (!prune && manualOnlyIds.has(v)) {
      nextUsers[k.toLowerCase()] = v;
    }
  }
  for (const [k, v] of Object.entries(incomingUsers)) {
    nextUsers[k] = v;
  }

  const nextDomains: Record<string, string> = {};
  for (const [k, v] of Object.entries(existingAssignments.domains)) {
    if (!prune && manualOnlyIds.has(v)) {
      nextDomains[k.toLowerCase()] = v;
    }
  }
  for (const [k, v] of Object.entries(incomingDomains)) {
    nextDomains[k] = v;
  }

  const nextAssignments: AssignmentsConfig = {
    users: nextUsers,
    domains: nextDomains,
  };
  if (rawDefault) {
    nextAssignments.default = rawDefault;
  } else if (!prune && existingAssignments.default && manualOnlyIds.has(existingAssignments.default)) {
    nextAssignments.default = existingAssignments.default;
  }

  await saveAssignments(env, nextAssignments);

  return jsonRes({
    ok: true,
    created_teams: createdTeams,
    existing_teams: existingCount,
    total_teams: nextTeams.length,
    synced_users: Object.keys(incomingUsers).length,
    synced_domains: Object.keys(incomingDomains).length,
    default_team: nextAssignments.default ?? null,
  });
}

export async function handleAdmin(request: Request, env: AdminEnv): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const prefix = resolvePrefix(request);

  if (request.method === "POST" && path === "/admin/sync-teams") {
    return handleSyncTeamsPost(request, env);
  }

  if (request.method === "GET" && (path === "/admin" || path === "/admin/users")) {
    return renderUsersPage(request, env, prefix);
  }

  if (request.method === "POST" && path === "/admin/users") {
    return handleUsersPost(request, env, prefix);
  }

  if (request.method === "GET" && path === "/admin/teams") {
    return renderTeamsPage(request, env, prefix);
  }

  if (request.method === "POST" && path === "/admin/teams") {
    return handleTeamsPost(request, env, prefix);
  }

  if (request.method === "GET" && path === "/admin/base") {
    return renderBasePage(request, env, prefix);
  }

  if (request.method === "POST" && path === "/admin/base") {
    return handleBasePost(request, env, prefix);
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
    `<p class="warn">Unknown admin route.</p><p><a href="${escapeHtml(`${prefix}/users`)}">Go to Users</a></p>`,
    404
  );
}
