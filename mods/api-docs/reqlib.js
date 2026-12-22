// Request logic with no Herdr calls, so self-check can run it. api-docs/reqlib.js is a copy (sync-from-live.sh).
// A request: { id, name, method, url, params, path, headers, vars, body, docs, auth, desc, settings, history };
// params, path, headers and vars are "key: value" lines, "#" switches a line off. :name in the URL is a path value.

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
export const newRequest = (over = {}) => ({ name: "", method: "GET", url: "", params: "", path: "", headers: "", vars: "", body: "", docs: "", desc: {}, history: [], ...over,
  id: over.id || `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
  auth: { type: "none", token: "", user: "", pass: "", ...over.auth }, settings: { timeout: 30, follow: false, ...over.settings } });

const VAR = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;
const SECRET = /auth|token|secret|passw|cookie|api[-_]?key|private[-_]?key/i;

export function envPairs(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1); else v = v.replace(/\s+#.*$/, "");
    out.push({ key: m[1], value: v });
  }
  return out;
}

export const lines = (text) => String(text ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
  .map((l) => { const i = l.indexOf(":"); return i < 0 ? [l, ""] : [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }).filter(([k]) => k);

// The table editor's rows ↔ the stored text.
export const toRows = (text) => String(text ?? "").split("\n").filter((l) => l.trim()).map((l) => {
  const on = !l.trim().startsWith("#"), bare = l.trim().replace(/^#\s*/, ""), i = bare.indexOf(":");
  return { on, name: (i < 0 ? bare : bare.slice(0, i)).trim(), value: i < 0 ? "" : bare.slice(i + 1).trim() };
});
export const fromRows = (rows) => rows.filter((r) => r.name || r.value).map((r) => `${r.on ? "" : "# "}${r.name}: ${r.value}`).join("\n");

export const pathNames = (url) => [...new Set([...String(url ?? "").replace(/^[a-z]+:\/\/[^/]*/i, "").split("?")[0].matchAll(/\/:([A-Za-z_]\w*)/g)].map((m) => m[1]))];
function withPath(url, path, value) {
  const given = new Map(lines(path));
  return pathNames(url).reduce((u, n) => (given.get(n) ? u.replace(new RegExp(`/:${n}(?![\\w])`, "g"), () => `/${value(given.get(n))}`) : u), url);
}

// {{name}} → the value from `env`; names it can't fill are collected in `missing`.
export function resolve(req, env) {
  const missing = new Set();
  const lookup = (vars) => (s) => String(s ?? "").replace(VAR, (all, k) => (vars && Object.hasOwn(vars, k) ? vars[k] : (missing.add(k), all)));
  // the request's own vars win over .env, and may use it
  const own = Object.fromEntries(lines(req.vars).map(([k, v]) => [k, lookup(env)(v)]));
  const fill = lookup({ ...env, ...own });
  const path = fill(req.path), url = withPath(fill(req.url), path, encodeURIComponent);
  for (const n of pathNames(url)) missing.add(`:${n}`);
  const r = { ...req, url, path, params: fill(req.params), headers: fill(req.headers), body: fill(req.body), auth: { ...req.auth, token: fill(req.auth.token), user: fill(req.auth.user), pass: fill(req.auth.pass) } };
  return { req: r, missing: [...missing] };
}

export function fullUrl(r) {
  const q = lines(r.params).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  const [base, hash] = r.url.trim().split("#");
  return (q ? `${base}${base.includes("?") ? "&" : "?"}${q}` : base) + (hash !== undefined ? `#${hash}` : "");
}

export function headerList(r) {
  const h = lines(r.headers), has = (n) => h.some(([k]) => k.toLowerCase() === n);
  if (r.auth.type === "bearer" && r.auth.token) h.push(["Authorization", `Bearer ${r.auth.token}`]);
  if (r.body.trim() && !has("content-type") && /^\s*[[{]/.test(r.body)) h.push(["Content-Type", "application/json"]);
  return h;
}

// The request as a curl config file (-K), so tokens never show in the process list.
export function curlConfig(r) {
  const url = fullUrl(r);
  if (!/^https?:\/\/[^\s]+$/i.test(url)) throw new Error("The URL has to start with http:// or https:// and have no spaces.");
  const q = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}"`;
  const out = [`url = ${q(url)}`, r.method === "HEAD" ? "head" : `request = ${q(r.method)}`, "globoff", 'proto = "=http,https"'];
  for (const [k, v] of headerList(r)) {
    // "@file" would make curl read a local file into the request
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k) || /[\r\n]/.test(v)) throw new Error(`Bad header: ${k}`);
    out.push(`header = ${q(v ? `${k}: ${v}` : `${k};`)}`);
  }
  if (r.auth.type === "basic") out.push(`user = ${q(`${r.auth.user}:${r.auth.pass}`)}`);
  if (r.body && r.method !== "GET" && r.method !== "HEAD") out.push(`data-raw = ${q(r.body)}`);
  out.push(`max-time = ${Math.min(300, Math.max(1, Math.round(+r.settings?.timeout) || 30))}`);
  if (r.settings?.follow) out.push("location", "max-redirs = 10");
  return out.join("\n") + "\n";
}

// $1 = the config file (removed at once after curl read it). Prints "code seconds bytes", headers, body.
export const SEND = `f="$1"; d=$(mktemp -d) || exit 1; trap 'rm -rf "$d" "$f"' EXIT
m=$(curl -sS --max-filesize 5000000 -D "$d/h" -o "$d/b" -w '%{http_code} %{time_total} %{size_download}' -K "$f"); c=$?
[ $c = 0 ] || exit $c
printf '%s\\n\\036' "$m"; cat "$d/h" 2>/dev/null; printf '\\036'; head -c 200000 "$d/b" 2>/dev/null; true`;

export function parseResponse(stdout) {
  const [meta = "", headers = "", ...body] = String(stdout).split("\x1e");
  const [code, time, size] = meta.trim().split(" ");
  return { code: +code || 0, ms: Math.round(+time * 1000) || 0, size: +size || 0, headers: headers.replace(/\r/g, "").trim(), body: body.join("\x1e") };
}

// A shell command to paste in a terminal: {{name}} becomes $name, so no secret is copied.
export function curlCommand(r) {
  const word = (s) => {
    const parts = String(s).split(VAR); // even: text, odd: variable name
    if (parts.length === 1) return `'${s.replace(/'/g, "'\\''")}'`;
    return `"${parts.map((p, i) => (i % 2 ? `\${${p.replace(/[.-]/g, "_")}}` : p.replace(/["\\$`]/g, "\\$&"))).join("")}"`;
  };
  // the URL keeps its variables, so the query is joined by hand (encoding would break them)
  const query = lines(r.params).map(([k, v]) => `${k}=${/\{\{/.test(v) ? v : encodeURIComponent(v)}`).join("&");
  const base = withPath(r.url, r.path, (v) => v).replace(/\/:([A-Za-z_]\w*)/g, "/{{$1}}");
  const url = query ? `${base}${base.includes("?") ? "&" : "?"}${query}` : base;
  const out = [`curl -X ${r.method} ${word(url)}`, ...headerList(r).map(([k, v]) => `-H ${word(`${k}: ${v}`)}`)];
  if (r.auth.type === "basic") out.push(`-u ${word(`${r.auth.user}:${r.auth.pass}`)}`);
  if (r.body && r.method !== "GET" && r.method !== "HEAD") out.push(`--data-raw ${word(r.body)}`);
  return out.join(" \\\n  ");
}

// What gets written to disk: a secret typed as plain text is dropped, {{variables}} stay.
export function redact(r) {
  const keep = (v) => (!v || /^(Bearer\s+|Basic\s+)?\{\{[^}]+\}\}$/i.test(String(v).trim()) ? v : "");
  const kv = (text) => String(text ?? "").split("\n").map((l) => {
    const i = l.indexOf(":");
    return i < 0 || !SECRET.test(l.slice(0, i)) ? l : `${l.slice(0, i)}: ${keep(l.slice(i + 1).trim())}`;
  }).join("\n");
  const url = String(r.url ?? "").replace(/:\/\/[^/@\s]+@/, "://").replace(/([?&])([^=&#]+)=([^&#]*)/g, (all, s, k, v) => (SECRET.test(k) ? `${s}${k}=${keep(v)}` : all));
  const body = String(r.body ?? "").replace(/("([^"\\]*)"\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (all, head, k, v) => (SECRET.test(k) ? `${head}"${keep(v)}"` : all));
  return { ...r, url, params: kv(r.params), path: kv(r.path), headers: kv(r.headers), vars: kv(r.vars), body, auth: { ...r.auth, token: keep(r.auth.token), pass: keep(r.auth.pass) } };
}

// An operation from an OpenAPI file as a request: {{variables}} where the file has placeholders.
export function fromOperation({ method, path, server, params = [], body = null, type = "application/json", name = "" }) {
  const base = (/^https?:\/\//i.test(server ?? "") ? server : `{{BASE_URL}}${server ?? ""}`).replace(/\/$/, "");
  const sample = (p) => p.example ?? p.schema?.example ?? p.schema?.default ?? p.default ?? `{{${p.name}}}`;
  const line = (p) => `${p.required ? "" : "# "}${p.name}: ${sample(p)}`;
  return newRequest({
    name: name || `${method.toUpperCase()} ${path}`, method: method.toUpperCase(),
    url: base + path.replace(/\{([^}]+)\}/g, ":$1"),
    path: params.filter((p) => p.in === "path").map((p) => line({ ...p, required: true })).join("\n"),
    params: params.filter((p) => p.in === "query").map(line).join("\n"),
    headers: [...params.filter((p) => p.in === "header").map(line), ...(body != null ? [`Content-Type: ${type}`] : [])].join("\n"),
    body: body == null ? "" : typeof body === "string" ? body : JSON.stringify(body, null, 2),
  });
}

// A pasted `curl …` command as request fields, or null when it isn't one.
export function parseCurl(cmd) {
  if (!/^\s*curl\s/.test(cmd)) return null;
  const words = [];
  let word = null, quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) { if (c === quote) quote = null; else if (c === "\\" && quote === '"' && '"\\$`'.includes(cmd[i + 1])) word += cmd[++i]; else word += c; }
    else if (c === "'" || c === '"') { quote = c; word ??= ""; }
    else if (c === "\\" && /\s/.test(cmd[i + 1] ?? "")) i++; // line continuation (the URL box may have eaten the newline)
    else if (/\s/.test(c)) { if (word !== null) words.push(word); word = null; }
    else word = (word ?? "") + (c === "\\" ? cmd[++i] ?? "" : c);
  }
  if (word !== null) words.push(word);
  const headers = [], data = [], auth = {};
  let method = null, url = "";
  for (let i = 1; i < words.length; i++) {
    const w = words[i], next = () => words[++i] ?? "";
    if (w === "-X" || w === "--request") method = next().toUpperCase();
    else if (w === "-H" || w === "--header") { const h = next(), k = h.indexOf(":"); if (k > 0) headers.push(`${h.slice(0, k).trim()}: ${h.slice(k + 1).trim()}`); }
    else if (["-d", "--data", "--data-raw", "--data-binary", "--data-ascii", "--data-urlencode"].includes(w)) data.push(next());
    else if (w === "-u" || w === "--user") { const [u, ...p] = next().split(":"); Object.assign(auth, { type: "basic", user: u, pass: p.join(":") }); }
    else if (w === "-I" || w === "--head") method = "HEAD";
    else if (w === "--url") url = next();
    else if (["-o", "-A", "-e", "-b", "-m", "--output", "--user-agent", "--referer", "--cookie", "--max-time", "--connect-timeout"].includes(w)) next();
    else if (!w.startsWith("-") && !url) url = w;
  }
  const [base, query = ""] = url.split("?"), dec = (v) => { try { return decodeURIComponent(v.replace(/\+/g, " ")); } catch { return v; } };
  return { method: method ?? (data.length ? "POST" : "GET"), url: base, headers: headers.join("\n"), body: data.join("&"),
    params: query.split("&").filter(Boolean).map((p) => { const k = p.indexOf("="); return `${dec(k < 0 ? p : p.slice(0, k))}: ${k < 0 ? "" : dec(p.slice(k + 1))}`; }).join("\n"),
    ...(auth.type ? { auth } : {}) };
}
