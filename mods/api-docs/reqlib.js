// Request logic with no Herdr calls, so self-check can run it. api-docs/reqlib.js is a copy (sync-from-live.sh).
// A request: { id, name, method, url, params, path, headers, vars, body, docs, auth, desc, settings, history };
// params, path, headers and vars are "key: value" lines, "#" switches a line off. :name in the URL is a path value.
// Optional: folder, env (.env file for this request), tests (assertion lines), noBody (never write the body to disk).

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
export const newRequest = (over = {}) => ({ name: "", method: "GET", url: "", params: "", path: "", headers: "", vars: "", body: "", docs: "", desc: {}, history: [], folder: "", env: "", tests: "", noBody: false, ...over,
  id: over.id || `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
  auth: { type: "none", token: "", user: "", pass: "", ...over.auth }, settings: { timeout: 30, follow: false, ...over.settings } });

const VAR = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;
// Names whose value is never written to disk. Deliberately wide: a value dropped from disk is still in memory.
const SECRET = /auth|token|secret|passw|passphrase|pwd|cookie|session|signature|credential|api[-_]?key|private[-_]?key|key$|(^|[-_.\[\]\s#])(pass|sig|sid|key|pin|otp|jwt|cvv)($|[-_.\[\]\s])/i;
const isSecret = (name) => SECRET.test(String(name).replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
// Values that are secrets whatever they are called.
const LOOKS = /\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*|\b[sr]k[-_](?:live[-_]|test[-_]|proj-|ant-)?[\w-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bxox[abprs]-[\w-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[\w-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const BEARER = /\b(Bearer|Basic)\s+(?=[A-Za-z._~+\/=-]*[0-9])[\w.~+\/=-]{8,}/gi;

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
  const r = { ...req, url, path, tests: fill(req.tests), params: fill(req.params), headers: fill(req.headers), body: fill(req.body), auth: { ...req.auth, token: fill(req.auth.token), user: fill(req.auth.user), pass: fill(req.auth.pass) } };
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
// `sub(name)` is what takes its place: nothing on disk, {{NAME}} in an exported collection.
const keep = (v) => /^((Bearer|Basic|Token)\s+)?\{\{[^{}]+\}\}$/i.test(v.trim());
const drop = () => "";
const asVar = (name) => `{{${String(name).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(?=\d)/, "_") || "SECRET"}}}`;
const decode = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
const scrubValues = (text, sub) => text.replace(LOOKS, () => sub("secret")).replace(BEARER, (_m, kind) => `${kind} ${sub("token")}`);

// Where the value that starts at `i` ends: a quoted string, a {…} or […] block, else up to `stop`.
// Anything unterminated runs to the end of the text, so a half-typed secret is still dropped.
function valueEnd(s, i, stop) {
  const quoted = (j) => { const q = s[j]; for (j++; j < s.length; j++) { if (s[j] === "\\") j++; else if (s[j] === q) return j + 1; } return s.length; };
  if (s[i] === '"' || s[i] === "'") return quoted(i);
  if (s[i] === "[" || (s[i] === "{" && s[i + 1] !== "{")) {
    for (let j = i, depth = 0; j < s.length; j++) {
      if (s[j] === '"') j = quoted(j) - 1; else if (s[j] === "[" || s[j] === "{") depth++; else if ((s[j] === "]" || s[j] === "}") && !--depth) return j + 1;
    }
    return s.length;
  }
  let j = i;
  while (j < s.length) { const v = s.startsWith("{{", j) ? s.indexOf("}}", j) : -1; if (v > 0) j = v + 2; else if (stop.test(s[j])) break; else j++; }
  return j;
}

// Free text (a body, docs, a line): JSON, form, header, YAML and XML shaped "name → value" pairs.
function scrub(value, sub = drop) {
  const text = String(value ?? "").replace(/<([\w:.-]+)((?:\s[^<>]*)?)>([^<]+)<\/\1\s*>/g, (all, tag, attrs, v) => (isSecret(tag) && !keep(v) ? `<${tag}${attrs}>${sub(tag)}</${tag}>` : all));
  const pair = /"((?:[^"\\\n]|\\.)*)"\s*:\s*|'([^'\n]*)'\s*:\s*|([A-Za-z0-9_.%\[\]-]+)[ \t]*(=>|=|:)[ \t]*/g;
  let out = "", done = 0, m;
  while ((m = pair.exec(text))) {
    const json = m[3] === undefined, name = decode(m[1] ?? m[2] ?? m[3]);
    if (!isSecret(name)) continue;
    const at = pair.lastIndex, end = valueEnd(text, at, json ? /[,}\]\n]/ : m[4] === ":" ? /\n/ : /[&\n]/), raw = text.slice(at, end);
    const q = /^["']/.test(raw) ? raw[0] : "", inner = q ? raw.slice(1, raw.length > 1 && raw.endsWith(q) ? -1 : undefined) : raw;
    if ((!inner.trim() && sub === drop) || keep(inner)) continue; // an export also names the ones already emptied
    // JSON stays JSON: a dropped number, list or object becomes a string
    out += text.slice(done, at) + (q ? `${q}${sub(name)}${q}` : json ? `"${sub(name)}"` : sub(name));
    done = pair.lastIndex = end;
  }
  return scrubValues(out + text.slice(done), sub);
}

// "key: value" lines.
const scrubLines = (text, sub) => String(text ?? "").split("\n").map((l) => {
  const i = l.indexOf(":");
  if (i < 0 || !isSecret(l.slice(0, i).trim())) return scrub(l, sub);
  const v = l.slice(i + 1).trim(), name = l.slice(0, i).replace(/^\s*#\s*/, "").trim();
  return keep(v) || (!v && sub === drop) ? l : `${l.slice(0, i)}: ${sub(name)}`;
}).join("\n");

export function redactUrl(value, sub = drop) {
  // on disk the user:password@ goes; an export keeps the shape with variables
  const url = String(value ?? "").replace(/:\/\/[^/?#\s]*@/, sub === drop ? "://" : "://{{URL_USER}}:{{URL_PASSWORD}}@")
    .replace(/([?&#;])([^=&#?;]+)=([^&#]*)/g, (all, s, k, v) => ((v || sub !== drop) && isSecret(decode(k)) && !keep(v) ? `${s}${k}=${sub(decode(k))}` : all));
  return scrubValues(url, sub);
}

export function redact(r, sub = drop) {
  const auth = r.auth ?? {}, hidden = (v, name, used) => (keep(String(v ?? "")) ? v : v || used ? sub(name) : "");
  return { ...r,
    name: scrubValues(String(r.name ?? ""), sub), url: redactUrl(r.url, sub),
    params: scrubLines(r.params, sub), path: scrubLines(r.path, sub), headers: scrubLines(r.headers, sub), vars: scrubLines(r.vars, sub),
    body: r.noBody ? "" : scrub(r.body, sub), docs: scrub(r.docs, sub), tests: scrub(r.tests, sub),
    desc: Object.fromEntries(Object.entries(r.desc ?? {}).map(([k, v]) => [k, scrub(v, sub)])),
    history: (r.history ?? []).map((h) => ({ ...h, url: redactUrl(h.url, sub) })),
    auth: { ...auth, user: scrubValues(String(auth.user ?? ""), sub), token: hidden(auth.token, "token", auth.type === "bearer"), pass: hidden(auth.pass, "password", auth.type === "basic") } };
}

// Where requests are saved: one shared() value. localStorage can't be used: Herdr keeps it per mod AND per tab
// props ("Try it" would open an empty collection), and after an await it may point at another mod's.
export function sharedStore(shared, setShared) {
  const all = () => shared("requests.store") ?? {};
  return {
    get length() { return Object.keys(all()).length; }, key: (i) => Object.keys(all())[i] ?? null, getItem: (k) => all()[k] ?? null,
    setItem: (k, v) => { if (all()[k] !== v) setShared("requests.store", { ...all(), [k]: v }); },
    removeItem: (k) => { const { [k]: _gone, ...rest } = all(); setShared("requests.store", rest); },
  };
}

// What older versions left in this view's localStorage moves into the store, redacted, and is removed there.
export function migrate(old, store) {
  const keys = Array.from({ length: old.length }, (_, i) => old.key(i)).filter((k) => k?.startsWith("requests.v1:"));
  const parse = (v) => { try { const l = JSON.parse(v ?? "[]"); return Array.isArray(l) ? l.filter(Boolean) : []; } catch { return []; } };
  for (const k of keys) {
    if (/:(open|env)$/.test(k)) { if (store.getItem(k) === null) store.setItem(k, old.getItem(k)); }
    else {
      const have = parse(store.getItem(k)), ids = new Set(have.map((r) => r.id));
      const add = parse(old.getItem(k)).map((r) => redact(newRequest(r))).filter((r) => !ids.has(r.id));
      if (add.length) store.setItem(k, JSON.stringify([...have, ...add].slice(0, 200)));
    }
    old.removeItem(k);
  }
}

// Older versions could also write into ANOTHER mod's store (see ui.js localStore): STRAY_SH prints every store file
// that holds requests, recover() copies them over. The files themselves belong to other mods and are left alone.
export const STRAY_SH = `for f in "\${HERDR_APP_HOME:-\${HERDR_HOME:-$HOME/.config/herdr-app}}"/data/*/store*.json; do grep -q '"requests\\.v1:' "$f" 2>/dev/null && { cat "$f"; printf '\\036'; }; done; true`;
export function recover(out, store) {
  for (const part of out.split("\x1e")) {
    let data;
    try { data = JSON.parse(part); } catch { continue; }
    const keys = Object.keys(data);
    migrate({ length: keys.length, key: (i) => keys[i], getItem: (k) => data[k], removeItem: () => {} }, store);
  }
}

// Data saved by an older version goes through today's rules once it is read.
export function resanitize(store) {
  const keys = Array.from({ length: store.length }, (_, i) => store.key(i)).filter((k) => k?.startsWith("requests.v1:") && !/:(open|env)$/.test(k));
  for (const k of keys) {
    let list;
    try { list = JSON.parse(store.getItem(k)); } catch { continue; }
    if (!Array.isArray(list)) continue;
    const clean = JSON.stringify(list.filter(Boolean).map((r) => redact(newRequest(r))));
    if (clean !== store.getItem(k)) store.setItem(k, clean);
  }
}

// A request nobody has touched is not worth saving.
export const isBlank = (r) => (!r.name || r.name === "Untitled") && r.method === "GET" && r.auth.type === "none" && !r.history.length
  && ![r.url, r.params, r.path, r.headers, r.vars, r.body, r.docs, r.tests, r.folder].some((v) => String(v ?? "").trim());

// ---- collection file (in the repo): everything but the history, every secret as {{NAME}} ----------
const TEXT = ["id", "name", "method", "url", "params", "path", "headers", "vars", "body", "docs", "folder", "env", "tests"];
function portable(r) {
  const c = redact(r, asVar);
  return { ...Object.fromEntries(TEXT.map((k) => [k, c[k]])), desc: c.desc, noBody: !!c.noBody,
    auth: { type: c.auth.type, token: c.auth.token, user: c.auth.user, pass: c.auth.pass }, settings: { timeout: c.settings.timeout, follow: c.settings.follow } };
}
export const exportCollection = (list) => JSON.stringify({ sidekick: "api-collection", version: 1, requests: list.map((r) => portable(newRequest(r))) }, null, 2) + "\n";

// A secret dropped on this computer exports as {{NAME}} like a typed one, so it is still the same request.
// Only user:password@ leaves no trace on disk.
const sameRequest = (a, b) => { const [x, y] = [a, b].map((r) => JSON.stringify(portable(r)).replace("{{URL_USER}}:{{URL_PASSWORD}}@", "")); return x === y; };

// The file is somebody else's input: known fields of the right type only. Nothing here replaces a saved request.
export function importCollection(text, existing) {
  const data = JSON.parse(text);
  if (!Array.isArray(data?.requests)) throw new Error("Not a collection file (no “requests” list).");
  const str = (v) => (typeof v === "string" ? v : ""), mine = new Map(existing.map((r) => [r.id, r])), add = [];
  let same = 0, bad = 0;
  for (const x of data.requests.slice(0, 200)) {
    if (!x || typeof x !== "object" || !METHODS.includes(x.method)) { bad++; continue; }
    const r = newRequest({ ...Object.fromEntries(TEXT.map((k) => [k, str(x[k])])), method: x.method, noBody: x.noBody === true,
      desc: Object.fromEntries(Object.entries(x.desc && typeof x.desc === "object" ? x.desc : {}).filter(([, v]) => typeof v === "string")),
      auth: { type: ["bearer", "basic"].includes(x.auth?.type) ? x.auth.type : "none", token: str(x.auth?.token), user: str(x.auth?.user), pass: str(x.auth?.pass) },
      settings: { timeout: +x.settings?.timeout || 30, follow: x.settings?.follow === true } });
    if (!/^[\w-]+$/.test(x.id ?? "")) r.id = newRequest().id;
    const had = mine.get(r.id);
    if (had) {
      if (sameRequest(had, r)) { same++; continue; }
      r.id = newRequest().id; r.name = `${r.name || "Untitled"} (imported)`;
    }
    mine.set(r.id, r); add.push(r);
  }
  return { add, same, bad };
}

// ---- assertions: one per line, "#" switches a line off; compared, never evaluated ------------------
export function assertions(text, res) {
  const json = () => { try { return { v: JSON.parse(res.body) }; } catch { return null; } };
  const cut = res.size > 200000 ? " (only the first 200 KB were read)" : "";
  const check = (line) => {
    let m;
    if ((m = /^status\s*(?:==?|is\s|equals\s)?\s*(\d{3})$/i.exec(line))) return [res.code === +m[1], `got ${res.code}`];
    if ((m = /^time\s*<\s*(\d+)\s*(?:ms)?$/i.exec(line))) return [res.ms < +m[1], `took ${res.ms} ms`];
    if ((m = /^body\s+contains\s+(.+)$/i.exec(line))) return [res.body.includes(m[1]), `not in the body${cut}`];
    if ((m = /^json\s+(\S+?)\s*(?:==?|\sequals\s)\s*(.+)$/i.exec(line))) {
      const doc = json();
      if (!doc) return [false, `the body is not JSON${cut}`];
      let v = doc.v;
      for (const k of m[1].replace(/^\$\.?/, "").split(/[.[\]]+/).filter(Boolean)) {
        if (v === null || typeof v !== "object" || !Object.hasOwn(v, k)) return [false, `no ${m[1]} in the response`];
        v = v[k];
      }
      let want = m[2];
      try { want = JSON.parse(want); } catch {}
      const got = JSON.stringify(v);
      return [got === JSON.stringify(want) || v === m[2], `got ${got.slice(0, 80)}`];
    }
    return [false, "not understood: status = 200 · time < 500 · body contains text · json a.b = value"];
  };
  return String(text ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((line) => { const [ok, why] = check(line); return { line, ok, why: ok ? "" : why }; });
}

export const isLocal = (url) => /^https?:\/\/(?:[^/?#@]*@)?(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\])(?=[:/?#]|$)/i.test(String(url).trim());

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
// Anything it can't carry over is named in `warnings`; a local file is never read.
const ANSI = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"' };
function shellWords(cmd) {
  const words = [];
  let word = null, quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote === "$'") {
      if (c === "'") quote = null;
      else if (c !== "\\") word += c;
      else {
        const hex = /^(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4})/.exec(cmd.slice(i + 1, i + 6));
        if (hex) { word += String.fromCharCode(parseInt(hex[1].slice(1), 16)); i += hex[1].length; }
        else { const e = cmd[++i] ?? ""; word += ANSI[e] ?? `\\${e}`; }
      }
    } else if (quote) { if (c === quote) quote = null; else if (c === "\\" && quote === '"' && '"\\$`'.includes(cmd[i + 1])) word += cmd[++i]; else word += c; }
    else if (c === "$" && cmd[i + 1] === "'") { quote = "$'"; word ??= ""; i++; }
    else if (c === "'" || c === '"') { quote = c; word ??= ""; }
    else if (c === "\\" && /\s/.test(cmd[i + 1] ?? "")) i++; // line continuation (the URL box may have eaten the newline)
    else if (/\s/.test(c)) { if (word !== null) words.push(word); word = null; }
    else word = (word ?? "") + (c === "\\" ? cmd[++i] ?? "" : c);
  }
  if (word !== null) words.push(word);
  return words;
}

const SHORT = { X: "request", H: "header", d: "data", u: "user", F: "form", G: "get", I: "head", A: "user-agent", e: "referer", b: "cookie", o: "output", m: "max-time", L: "location", s: "silent", S: "show-error", v: "verbose", i: "include", f: "fail", N: "no-buffer", k: "insecure", x: "proxy", E: "cert", T: "upload-file", w: "write-out", c: "cookie-jar", K: "config" };
const TAKES = new Set(["request", "header", "data", "data-raw", "data-binary", "data-ascii", "data-urlencode", "json", "user", "form", "form-string", "url", "user-agent", "referer", "cookie", "output", "max-time", "connect-timeout",
  "proxy", "cert", "key", "cacert", "upload-file", "write-out", "cookie-jar", "config", "retry", "resolve", "oauth2-bearer"]);
const IGNORED = new Set(["silent", "show-error", "verbose", "include", "fail", "no-buffer", "compressed", "output", "connect-timeout", "globoff", "write-out"]);

export function parseCurl(cmd) {
  if (!/^\s*curl\s/.test(cmd)) return null;
  const words = shellWords(cmd);
  const headers = [], data = [], form = [], rest = [], auth = {}, warnings = [];
  const has = (n) => headers.some((h) => h.toLowerCase().startsWith(`${n.toLowerCase()}:`));
  let method = null, url = "", get = false, json = false, follow = false, timeout = 0;
  const local = (what) => warnings.push(`${what} reads a local file: not imported`);
  const option = (name, value, flag) => {
    if (name === "request") method = value.toUpperCase();
    else if (name === "header") { const k = value.indexOf(":"); if (value.startsWith("@")) local(`${flag} @file`); else if (k > 0) headers.push(`${value.slice(0, k).trim()}: ${value.slice(k + 1).trim()}`); else if (value.endsWith(";")) headers.push(`${value.slice(0, -1)}: `); else warnings.push(`${flag}: a header without “:” was skipped`); }
    else if (name === "data-raw") data.push(value);
    else if (["data", "data-ascii", "data-binary", "json"].includes(name)) { json ||= name === "json"; if (value.startsWith("@")) { local(`${flag} @file`); method ??= "POST"; } else data.push(value); }
    else if (name === "data-urlencode") {
      const eq = value.indexOf("="), at = value.indexOf("@");
      if (at >= 0 && (eq < 0 || at < eq)) local(`${flag} @file`);
      else data.push(eq < 0 ? encodeURIComponent(value) : `${eq ? `${value.slice(0, eq)}=` : ""}${encodeURIComponent(value.slice(eq + 1))}`);
    } else if (name === "form" || name === "form-string") form.push(value.split("=")[0]);
    else if (name === "user") { const [u, ...p] = value.split(":"); Object.assign(auth, { type: "basic", user: u, pass: p.join(":") }); }
    else if (name === "oauth2-bearer") Object.assign(auth, { type: "bearer", token: value });
    else if (name === "head") method = "HEAD";
    else if (name === "get") get = true;
    else if (name === "url") url = value;
    else if (name === "user-agent") headers.push(`User-Agent: ${value}`);
    else if (name === "referer") headers.push(`Referer: ${value}`);
    else if (name === "cookie") { if (value.includes("=")) headers.push(`Cookie: ${value}`); else local(`${flag} <file>`); }
    else if (name === "location") follow = true;
    else if (name === "max-time") timeout = Math.round(+value) || 0;
    else if (name === "insecure") warnings.push(`${flag}: certificates are still checked`);
    else if (!IGNORED.has(name)) warnings.push(`${flag} is not supported and was skipped`);
  };
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith("--") && w.length > 2) {
      const eq = w.indexOf("="), name = w.slice(2, eq < 0 ? undefined : eq), flag = `--${name}`;
      option(name, eq >= 0 ? w.slice(eq + 1) : TAKES.has(name) ? words[++i] ?? "" : "", flag);
    } else if (w.startsWith("-") && w.length > 1) {
      for (let k = 1; k < w.length; k++) { // -sSL, -XPOST
        const name = SHORT[w[k]] ?? w[k], flag = `-${w[k]}`;
        if (!TAKES.has(name)) { option(name, "", flag); continue; }
        option(name, w.slice(k + 1) || words[++i] || "", flag);
        break;
      }
    } else rest.push(w);
  }
  if (!url) { const at = Math.max(0, rest.findIndex((w) => /:\/\/|^localhost|^\{\{/.test(w))); url = rest.splice(at, 1)[0] ?? ""; }
  if (rest.length) warnings.push(`${rest.length} extra argument(s) were skipped (an unsupported option’s value, or a second URL)`);
  if (form.length) warnings.push(`-F (multipart form) is not supported: the field(s) ${form.join(", ")} were not imported`);
  if (json) { if (!has("Content-Type")) headers.push("Content-Type: application/json"); if (!has("Accept")) headers.push("Accept: application/json"); }
  const hash = url.indexOf("?"), dec = (v) => decode(v.replace(/\+/g, " "));
  const query = [hash < 0 ? "" : url.slice(hash + 1), ...(get ? data : [])].join("&").split("&").filter(Boolean);
  return { method: method ?? (get ? "GET" : data.length || form.length ? "POST" : "GET"), url: hash < 0 ? url : url.slice(0, hash), headers: headers.join("\n"), body: get ? "" : data.join("&"),
    params: query.map((p) => { const k = p.indexOf("="); return `${dec(k < 0 ? p : p.slice(0, k))}: ${k < 0 ? "" : dec(p.slice(k + 1))}`; }).join("\n"),
    ...(auth.type ? { auth } : {}), ...(follow || timeout ? { settings: { follow, timeout: timeout || 30 } } : {}), warnings };
}
