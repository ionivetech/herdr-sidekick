// Request logic with no Herdr calls, so self-check can run it. api-docs/reqlib.js is a copy (sync-from-live.sh).
// A request: { name, method, url, params, headers, body, auth: { type, token, user, pass } };
// params and headers are "key: value" lines, "#" switches a line off.

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
export const newRequest = (over = {}) => ({ name: "", method: "GET", url: "", params: "", headers: "", body: "", ...over, auth: { type: "none", token: "", user: "", pass: "", ...over.auth } });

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
  .map((l) => { const i = l.indexOf(":"); return i < 0 ? [l, ""] : [l.slice(0, i).trim(), l.slice(i + 1).trim()]; });

// {{name}} → the value from `env`; names it can't fill are collected in `missing`.
export function resolve(req, env) {
  const missing = new Set();
  const fill = (s) => String(s ?? "").replace(VAR, (all, k) => (env && Object.hasOwn(env, k) ? env[k] : (missing.add(k), all)));
  const r = { ...req, url: fill(req.url), params: fill(req.params), headers: fill(req.headers), body: fill(req.body), auth: { ...req.auth, token: fill(req.auth.token), user: fill(req.auth.user), pass: fill(req.auth.pass) } };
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
  return out.join("\n") + "\n";
}

// $1 = the config file (removed at once after curl read it). Prints "code seconds bytes", headers, body.
export const SEND = `f="$1"; d=$(mktemp -d) || exit 1; trap 'rm -rf "$d" "$f"' EXIT
m=$(curl -sS --max-time 30 --max-filesize 5000000 -D "$d/h" -o "$d/b" -w '%{http_code} %{time_total} %{size_download}' -K "$f"); c=$?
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
  const url = query ? `${r.url}${r.url.includes("?") ? "&" : "?"}${query}` : r.url;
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
  return { ...r, url, params: kv(r.params), headers: kv(r.headers), body, auth: { ...r.auth, token: keep(r.auth.token), pass: keep(r.auth.pass) } };
}

// An operation from an OpenAPI file as a request: {{variables}} where the file has placeholders.
export function fromOperation({ method, path, server, params = [], body = null, type = "application/json", name = "" }) {
  const base = (/^https?:\/\//i.test(server ?? "") ? server : `{{BASE_URL}}${server ?? ""}`).replace(/\/$/, "");
  const sample = (p) => p.example ?? p.schema?.example ?? p.schema?.default ?? p.default ?? `{{${p.name}}}`;
  const line = (p) => `${p.required ? "" : "# "}${p.name}: ${sample(p)}`;
  return newRequest({
    name: name || `${method.toUpperCase()} ${path}`, method: method.toUpperCase(),
    url: base + path.replace(/\{([^}]+)\}/g, "{{$1}}"),
    params: params.filter((p) => p.in === "query").map(line).join("\n"),
    headers: [...params.filter((p) => p.in === "header").map(line), ...(body != null ? [`Content-Type: ${type}`] : [])].join("\n"),
    body: body == null ? "" : typeof body === "string" ? body : JSON.stringify(body, null, 2),
  });
}
