import { exec, home, run, shared, panes, readTextFile } from "herdr";
import { shx } from "./ui.js";

// File history for the editor: git commits that touched the file + your own saved versions
// ("local history", kept per file under ~/.local/share/herdr-code-editor, newest 100).
// Secret-looking files (by name: .env, keys…; or by content) are never copied there.
// Opening an entry shows a read-only diff in the git-panel mod's diff tab.

const SECRET = /(^|[\\/])(\.env(\..*)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|ed25519|ecdsa)[^\\/]*|[^\\/]*\.(pem|key|p12|pfx|jks|keystore)|[^\\/]*(secret|credential|password|token)[^\\/]*|\.envrc|\.dev\.vars|[^\\/]*\.tfvars(\.json)?|kubeconfig[^\\/]*|[^\\/]*\.p8|service-account[^\\/]*\.json)$/i;
export const isSecret = (p) => SECRET.test(p);
// shortcut: known token shapes and `password: value` pairs; an unquoted word-only value slips through. A real scanner if that matters.
const SECRET_TEXT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_\w{40,}|\bxox[abprs]-[\w-]{10,}|\bsk-[\w-]{20,}|\bAIza[\w-]{35}/,
  /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'`]*:[^\s/@"'`$<{]{3,}@/i, // user:password@host
  // key = "literal with a digit or symbol"  |  key: unquoted_value_with_a_digit (to the end of the line)
  /(password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[\w-]*["']?[ \t]*(:=|[:=])[ \t]*(["'`](?![$<{])(?=[^\s"'`]*[0-9!@#%^&*+=])[^\s"'`]{6,}["'`]|(?![$<{])(?=[\w\/+=!@#%^&*-]*\d)[\w\/+=!@#%^&*-]{8,}[ \t\r]*$)/im,
];
export const looksSecret = (text) => SECRET_TEXT.some((rx) => rx.test(text));
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"; // git's empty tree (SHA-1 repos)
const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);
const dirName = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const hash = (s) => { let h = 5381; for (const c of s) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0; return h.toString(16); };
const histDir = (path) => `${home()}/.local/share/herdr-code-editor/history/${hash(path)}-${baseName(path).replace(/[^\w.-]/g, "_")}`;

export function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)} d ago`;
  return new Date(t).toISOString().slice(0, 10);
}
export const clock = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

// Keeps a copy of the file as it is now, unless it equals the newest copy. Never throws.
export async function snapshot(path) {
  if (isSecret(path)) return;
  const now = await readTextFile(path).catch(() => null); // null: missing, binary or too big to check
  if (now === null || looksSecret(now)) return;
  const script = 'umask 077; d="$1"; f="$2"; mkdir -p "$d" || exit 0; l=$(ls -1 "$d" | sort | tail -n 1); [ -n "$l" ] && cmp -s "$f" "$d/$l" && exit 0; n=$(date +%s); while [ -e "$d/$n.snap" ]; do n=$((n+1)); done; cp "$f" "$d/$n.snap"; ls -1 "$d" | sort -r | tail -n +101 | while IFS= read -r x; do rm -- "$d/$x"; done';
  await shx(["-c", script, "sh", histDir(path), path]).catch(() => {});
}

// Keeps unsaved editor text as a local-history version (a closed tab can't be stopped, so its edits land here).
// Returns false for secret-looking files, which are never copied.
export async function keepText(path, text, write) {
  if (isSecret(path) || looksSecret(text)) return false;
  const d = histDir(path);
  await shx(["-c", 'umask 077; mkdir -p "$1"', "sh", d]).catch(() => {});
  // a name already taken (a save in the same second) must not lose the edits: take the next second
  for (let n = Math.floor(Date.now() / 1000), i = 0; ; i++) {
    try { await write(`${d}/${n + i}.snap`, text, null); return true; } catch (e) { if (i > 4) throw e; }
  }
}

// Newest first; `prev` is the next older copy (for "what did this save change").
export async function listLocal(path) {
  if (isSecret(path)) return [];
  const d = histDir(path);
  const r = await shx(["-c", 'ls -1 "$1" 2>/dev/null | sort -r', "sh", d]).catch(() => null);
  const names = (r?.stdout ?? "").split("\n").filter((n) => /^\d+\.snap$/.test(n));
  return names.map((n, i) => ({ src: "local", t: parseInt(n, 10) * 1000, file: `${d}/${n}`, prev: names[i + 1] ? `${d}/${names[i + 1]}` : null, oldest: i === names.length - 1 }));
}

export async function listGit(path, on) {
  const dir = dirName(path);
  const top = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel", "--show-prefix"], { cwd: dir, on }).catch(() => null);
  if (!top || top.code !== 0) return [];
  const [root, prefix = ""] = top.stdout.split("\n");
  const rel = `${prefix}${baseName(path)}`;
  const r = await exec("git", ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "log", "-n", "80", "--format=%H%x1f%h%x1f%an%x1f%at%x1f%P%x1f%s", "--", baseName(path)], { cwd: dir, on }).catch(() => null);
  if (!r || r.code !== 0) return [];
  return r.stdout.split("\n").filter(Boolean).map((l) => {
    const [h, short, author, at, parents, subject] = l.split("\x1f");
    return { src: "git", t: +at * 1000, hash: h, short, author, parent: parents.split(" ")[0] || EMPTY_TREE, subject, root, rel };
  });
}

// The text of an entry, for "restore".
export async function versionText(e, path, on, readTextFile) {
  if (e.src === "local") return readTextFile(e.file);
  const r = await exec("git", ["-c", "core.fsmonitor=false", "show", `${e.hash}:${e.rel}`], { cwd: dirName(path), on });
  return r.code === 0 ? r.stdout : null;
}

function openSpec(spec) {
  const id = shared("git-panel.diffs")?.[`${spec.kind}|${spec.ref ?? ""}|${spec.path}`];
  if (id && panes().some((p) => p.tab === id && p.mod === "git-panel")) run("tab.select", { id });
  else run("tab.new", { name: spec.title, mod: "git-panel", props: { diff: spec } });
}

// mode "change": what this entry changed. mode "current": this entry against the file as it is now.
export function openHistoryDiff(e, path, on, mode) {
  const name = baseName(path);
  if (e.src === "git") {
    openSpec(mode === "current"
      ? { root: e.root, on, kind: "worktree", ref: e.hash, path: e.rel, status: "M", label: `${e.short} → working file`, title: `${name} · ${e.short} ↔ now` }
      : { root: e.root, on, kind: "commit", ref: e.hash, base: e.parent, path: e.rel, status: "M", label: e.short, title: `${name} · ${e.short}` });
    return;
  }
  const when = clock(e.t), against = mode === "change" && e.prev;
  openSpec({
    root: dirName(path), on: null, kind: "files", a: against ? e.prev : e.file, b: against ? e.file : path,
    ref: `${baseName(against ? e.prev : e.file)}>${against ? baseName(e.file) : "now"}`, path: name, status: "M",
    label: against ? `saved ${when}` : `saved ${when} → working file`, title: `${name} · saved ${when}`,
  });
}

// git blame for the whole file -> {lines: [commit|null per line], root, rel}; a commit is
// {hash, author, t, summary, parent}. One `git blame --porcelain` per call, so call it rarely.
export async function loadBlame(path, on) {
  const dir = dirName(path);
  const top = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel", "--show-prefix"], { cwd: dir, on }).catch(() => null);
  if (!top || top.code !== 0) return null;
  const [root, prefix = ""] = top.stdout.split("\n");
  const r = await exec("git", ["-c", "core.fsmonitor=false", "blame", "--porcelain", "--", baseName(path)], { cwd: dir, on, timeout: 30000 }).catch(() => null);
  if (!r || r.code !== 0) return null;
  const commits = new Map(), lines = [];
  let cur = null;
  for (const l of r.stdout.split("\n")) {
    const m = /^([0-9a-f]{40}) \d+ (\d+)/.exec(l);
    if (m) {
      cur = commits.get(m[1]);
      if (!cur) commits.set(m[1], (cur = { hash: m[1], author: "", t: 0, summary: "", parent: null, fresh: /^0+$/.test(m[1]) }));
      lines[+m[2] - 1] = cur;
    } else if (cur) {
      if (l.startsWith("author ")) cur.author = l.slice(7);
      else if (l.startsWith("author-time ")) cur.t = +l.slice(12) * 1000;
      else if (l.startsWith("summary ")) cur.summary = l.slice(8);
      else if (l.startsWith("previous ")) cur.parent = l.slice(9, 49);
    }
  }
  return { lines, root, rel: `${prefix}${baseName(path)}` };
}

// A blamed commit as a history entry, so the diff opener can show what it changed.
export const blameEntry = (c, b) => ({ src: "git", t: c.t, hash: c.hash, short: c.hash.slice(0, 7), author: c.author, subject: c.summary, parent: c.parent || EMPTY_TREE, root: b.root, rel: b.rel });
