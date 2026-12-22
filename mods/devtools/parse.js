// Pure parsers for the Tasks and Env tabs (no imports, so `node parse.test.mjs` can check them).

// package.json -> [{name, cmd}]; pre*/post* hooks hidden when their base script exists.
export function packageScripts(text) {
  let s;
  try { s = JSON.parse(text)?.scripts; } catch { return []; }
  if (!s || typeof s !== "object") return [];
  return Object.entries(s).filter(([n, c]) => typeof c === "string" && !(/^(pre|post)/.test(n) && s[n.replace(/^(pre|post)/, "")] !== undefined))
    .map(([name, cmd]) => ({ name, cmd }));
}

// "pnpm", "yarn", "bun" or "npm": the packageManager field wins, then the lockfile, else npm.
export function packageManager(text, files) {
  let f; try { f = JSON.parse(text)?.packageManager; } catch {}
  const named = /^(pnpm|yarn|bun|npm)@/.exec(f ?? "")?.[1];
  if (named) return named;
  return files.has("pnpm-lock.yaml") ? "pnpm" : files.has("yarn.lock") ? "yarn" : files.has("bun.lockb") || files.has("bun.lock") ? "bun" : "npm";
}

// Makefile -> [{name, doc}]: real targets only (no .PHONY, %-patterns or variable assignments).
// The doc is the comment line above the target, or a trailing "## text".
export function makeTargets(text) {
  const out = [], seen = new Set();
  let doc = "";
  for (const line of text.split("\n")) {
    if (/^#/.test(line)) { doc = line.replace(/^#+\s*/, "").trim(); continue; }
    const m = /^([A-Za-z0-9_][^\s:=#$%]*(?:\s+[A-Za-z0-9_][^\s:=#$%]*)*)\s*:(?![=:])(.*)$/.exec(line);
    if (m) {
      const trail = /##\s*(.*)$/.exec(m[2])?.[1]?.trim();
      for (const name of m[1].split(/\s+/)) if (!seen.has(name)) { seen.add(name); out.push({ name, doc: trail || doc }); }
    }
    doc = "";
  }
  return out;
}

// justfile -> [{name, doc, params}]: public recipes (no leading "_", no [private]).
export function justRecipes(text) {
  const out = [], seen = new Set();
  let doc = "", priv = false;
  for (const line of text.split("\n")) {
    if (/^#/.test(line)) { doc = line.replace(/^#+\s*/, "").trim(); continue; }
    if (/^\[.*private.*\]\s*$/.test(line)) { priv = true; continue; }
    if (/^\[.*\]\s*$/.test(line)) continue;
    const m = /^@?([A-Za-z_][A-Za-z0-9_-]*)((?:[ \t]+[^:\n]+?)?)[ \t]*:(?!=)/.exec(line);
    if (m && !priv && !m[1].startsWith("_") && !seen.has(m[1]) && !/^(set|alias|export|import|mod)$/.test(m[1])) {
      seen.add(m[1]); out.push({ name: m[1], doc, params: m[2].trim() });
    }
    doc = ""; priv = false;
  }
  return out;
}

// .env text -> [{key, value}] (quotes stripped). Values are only ever shown on demand.
export function envPairs(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1); else v = v.replace(/\s+#.*$/, "");
    out.push({ key: m[1], value: v });
  }
  return out;
}

// lsof -F output (p pid, c command, n address) -> [{pid, name, port, addr}] for listening TCP sockets.
export function listeners(text) {
  const out = [], seen = new Set();
  let pid = null, name = "";
  for (const line of text.split("\n")) {
    const k = line[0], v = line.slice(1);
    if (k === "p") pid = +v;
    else if (k === "c") name = v;
    else if (k === "n") {
      const m = /^(.*):(\d+)$/.exec(v);
      if (!m || pid == null) continue;
      const id = `${pid}:${m[2]}`;
      if (!seen.has(id)) { seen.add(id); out.push({ pid, name, port: +m[2], addr: m[1] === "*" ? "all interfaces" : m[1].replace(/^\[|\]$/g, "") }); }
    }
  }
  return out.sort((a, b) => a.port - b.port);
}

// Windows `netstat -ano -p TCP` + `tasklist /FO CSV /NH` -> the same [{pid, name, port, addr}] as listeners().
export function winListeners(netstat, tasklist = "") {
  const names = new Map();
  for (const line of tasklist.split(/\r?\n/)) { const m = /^"([^"]*)","(\d+)"/.exec(line.trim()); if (m) names.set(+m[2], m[1].replace(/\.exe$/i, "")); }
  const out = [], seen = new Set();
  for (const line of netstat.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (!m || +m[3] === 0) continue;
    const pid = +m[3], port = +m[2], id = `${pid}:${port}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const a = m[1].replace(/^\[|\]$/g, "");
    out.push({ pid, name: names.get(pid) ?? `pid ${pid}`, port, addr: a === "0.0.0.0" || a === "::" ? "all interfaces" : a });
  }
  return out.sort((x, y) => x.port - y.port);
}

// lsof -a -d cwd -F output -> Map(pid -> working directory).
export function cwds(text) {
  const out = new Map();
  let pid = null;
  for (const line of text.split("\n")) {
    if (line[0] === "p") pid = +line.slice(1);
    else if (line[0] === "n" && pid != null) out.set(pid, line.slice(1));
  }
  return out;
}

// Taskfile.yml -> [{name, doc}]: the keys under the top-level `tasks:` (2-space indent), `desc:` as the doc.
export function taskfileTasks(text) {
  const out = []; let inTasks = false, cur = null;
  for (const line of text.split("\n")) {
    if (/^tasks:\s*$/.test(line)) { inTasks = true; continue; }
    if (inTasks && /^\S/.test(line) && !/^#/.test(line)) break;
    if (!inTasks) continue;
    const k = /^ {2}["']?([A-Za-z0-9_][^:"'\s]*)["']?:\s*$/.exec(line);
    if (k) { cur = { name: k[1], doc: "" }; out.push(cur); continue; }
    const d = cur && /^ {4}desc:\s*["']?(.*?)["']?\s*$/.exec(line);
    if (d) cur.doc = d[1];
  }
  return out;
}

// composer.json "scripts" / deno.json "tasks" -> [{name, cmd}]; values may be a string or a list.
export function jsonScripts(text, key) {
  let s; try { s = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""))?.[key]; } catch { return []; }
  if (!s || typeof s !== "object") return [];
  return Object.entries(s).filter(([n]) => !n.startsWith("pre-") && !n.startsWith("post-"))
    .map(([name, v]) => ({ name, cmd: Array.isArray(v) ? v.filter((x) => typeof x === "string").join(" && ") : typeof v === "string" ? v : (v?.command ?? "") }));
}

// Rakefile -> [{name, doc}] from `task :name` / `task "ns:name"` with the `desc "..."` line before it.
export function rakeTasks(text) {
  const out = []; let doc = "";
  for (const line of text.split("\n")) {
    const d = /^\s*desc\s+["'](.*?)["']/.exec(line);
    if (d) { doc = d[1]; continue; }
    const m = /^\s*task\s+\(?\s*[:"']([A-Za-z0-9_:-]+)/.exec(line);
    if (m) { out.push({ name: m[1], doc }); doc = ""; }
  }
  return out;
}

// `git grep` / `rg -n` output -> [{p, line, kind, text}] for TODO, FIXME, HACK, XXX comments.
export function todoHits(out) {
  const hits = [];
  for (const line of out.split("\n")) {
    const m = /^(?:\.\/)?(.*?):(\d+):(.*)$/.exec(line), k = m && /\b(TODO|FIXME|HACK|XXX)\b[:(\s-]*(.*)$/.exec(m[3]);
    if (k) hits.push({ p: m[1], line: +m[2], kind: k[1], text: (k[2] || m[3]).trim().slice(0, 200) });
  }
  return hits;
}

// Problems tab: the checkers it knows, by the id the detect script prints. `sev` is the default severity.
export const CHECKERS = {
  go: { label: "go vet", cmd: "go vet ./...", sev: "error" },
  // v1 takes --out-format; v2 dropped it (its default text output is already file:line:col: msg)
  golangci: { label: "golangci-lint", cmd: "if golangci-lint version 2>&1 | grep -q 'version v\\{0,1\\}1\\.'; then golangci-lint run --out-format=line-number; else golangci-lint run --output.text.print-issued-lines=false --show-stats=false; fi", sev: "warning" },
  tsc: { label: "tsc", cmd: "npx --no-install tsc --noEmit --pretty false -p .", sev: "error" },
  // shortcut: stylish (default) formatter, because ESLint 9 dropped `-f unix`; the parser reads both.
  eslint: { label: "eslint", cmd: "npx --no-install eslint .", sev: "warning" },
  ruff: { label: "ruff", cmd: "ruff check --output-format=concise .", sev: "warning" },
};

// Joins a checker's relative path onto the project root and folds "." / ".."; absolute paths stay.
export function resolvePath(root, p) {
  const parts = [], full = /^([A-Za-z]:)?\//.test(p) ? p : `${root}/${p}`, drv = /^[A-Za-z]:/.exec(full)?.[0]?.toUpperCase() ?? "";
  for (const s of full.slice(drv.length).split("/")) {
    if (s === "..") parts.pop(); else if (s && s !== ".") parts.push(s);
  }
  return `${drv}/${parts.join("/")}`;
}

// Checker output -> [{file, rel, line, col, sev, msg}] (deduped). Reads `file:line:col: msg` (go vet,
// golangci, ruff, eslint unix), tsc's `file(line,col): error TSxxxx: msg` and eslint's stylish blocks.
// Windows paths (C:\\x\\a.ts) are read with forward slashes, like the root the mods use there.
export function parseProblems(text, root, defSev = "error") {
  const out = [], seen = new Set();
  let block = null; // eslint stylish: a path line, then indented "line:col  severity  message  rule" rows
  const add = (f, line, col, sev, msg) => {
    if (!f) return;
    f = f.replace(/\\/g, "/");
    const file = resolvePath(root, f), key = `${file}:${line}:${col}:${msg}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ file, rel: file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file, line: +line, col: +(col || 1), sev, msg: msg.trim().slice(0, 400) });
  };
  const sevOf = (s) => (/(^|\[)(error|fatal)\b/i.test(s) ? "error" : /(^|\[)warn(ing)?\b/i.test(s) ? "warning" : defSev);
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r$/, "");
    let m = /^(\S[^(]*?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+:\s*.*)$/.exec(line);
    if (m) { add(m[1], m[2], m[3], m[4], m[5]); continue; }
    m = /^((?:[A-Za-z]:[\\/])?[^\s:][^:]*):(\d+):(?:(\d+):)?\s*(.+)$/.exec(line);
    if (m) { block = null; add(m[1], m[2], m[3], sevOf(m[4]), m[4]); continue; }
    m = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)\s*$/.exec(line);
    if (m && block) { add(block, m[1], m[2], m[3], m[4].replace(/\s{2,}(\S+)$/, " ($1)")); continue; }
    if (/^(\/|[A-Za-z]:[\\/])\S/.test(line) && !/:\d+/.test(line)) block = line.trim();
    else if (!line.trim()) block = null;
  }
  return out;
}

// Env vault: groups keys for display. A first segment ("VITE_") shared by most keys becomes the file's prefix and is
// dropped from names; a second segment shared by 3+ keys ("DATADOG_") becomes a foldable sub-group.
// Returns { prefix, groups: [{ name: string | null, items: [{ key, short }] }] } in the keys' order.
export function groupEnv(keys) {
  const head = (k) => { const i = k.indexOf("_"); return i > 0 ? k.slice(0, i + 1) : null; };
  const count = new Map();
  for (const k of keys) { const h = head(k); if (h) count.set(h, (count.get(h) ?? 0) + 1); }
  const [top, n] = [...count.entries()].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
  const prefix = top && keys.length >= 5 && n / keys.length >= 0.6 ? top : null;
  const shortOf = (k) => (prefix && k.startsWith(prefix) && k.length > prefix.length ? k.slice(prefix.length) : k);
  const sub = new Map();
  for (const k of keys) { const h = head(shortOf(k)); if (h) sub.set(h, (sub.get(h) ?? 0) + 1); }
  const groups = [], byName = new Map();
  for (const key of keys) {
    const short = shortOf(key), h = head(short), name = h && sub.get(h) >= 3 ? h : null;
    // a sub-group sits where its first key is; keys without one stay in runs between them (file order kept)
    let g = name ? byName.get(name) : groups[groups.length - 1]?.name === null ? groups[groups.length - 1] : null;
    if (!g) { g = { name, items: [] }; if (name) byName.set(name, g); groups.push(g); }
    g.items.push({ key, short: name && short.length > name.length ? short.slice(name.length) : short });
  }
  return { prefix, groups };
}

// Runs a task and leaves "exit-code seconds" in a file named after the run, then stays in the shell.
export function taskScript(command, name, id, sh) {
  const q = (x) => `'${String(x).replaceAll("'", "'\\''")}'`;
  return `_t=$(date +%s); ${command}; c=$?; (umask 077; mkdir -p "$HOME/.cache/herdr-tasks" && echo "$c $(($(date +%s) - _t))" > "$HOME/.cache/herdr-tasks/${id}"); printf '\\n— %s exited with %s —\\n' ${q(name)} "$c"; exec ${q(sh)} -i`;
}
// Prints "id code seconds" for each finished run among the ids given, and removes its file.
export const RUN_POLL = 'cd "$HOME/.cache/herdr-tasks" 2>/dev/null || exit 0; for i; do [ -s "$i" ] && { echo "$i $(cat "$i")"; rm -f "$i"; }; done; true';
export const parseRuns = (out) => new Map([...out.matchAll(/^(\S+) (\d+) (\d+)/gm)].map((m) => [m[1], { code: +m[2], secs: +m[3] }]));
export const duration = (s) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);

// What goes to an agent about a failed task: the last 50 lines, cut from the front so the error at the end survives.
export function taskReport(name, code, screen) {
  let lines = screen.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").split("\n").map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  while (lines.length && !lines[0]) lines.shift();
  return `Task "${name}" failed with exit code ${code}. Last lines of its terminal:\n\n${lines.slice(-50).join("\n").slice(-3500)}`;
}
export const problemReport = (p) => `Fix this ${p.sev} from ${p.tool}:\n${p.rel}:${p.line}:${p.col}\n${p.msg}`;
