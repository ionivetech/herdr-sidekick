// Safety checks behind staging, committing, review and discard. No Herdr or gpui imports, so Node tests them
// against a real repo (extras/git.test.mjs). `git(args)` and `sh(script, args)` run in the repo and resolve to
// { code, stdout, stderr }.

export const BIG_FILE = 5 * 1024 * 1024;

export const isConflict = (f) => f.x === "U" || f.y === "U" || (f.x === "A" && f.y === "A") || (f.x === "D" && f.y === "D");

// File names that hold secrets by convention. By name only, and narrow on purpose: tokenizer.ts or
// password-reset.ts are source code and must stay visible.
const SECRET_NAMES = [
  /^\.env(\.(?!(example|sample|template|dist)$).+)?$/, /^\.(envrc|dev\.vars|npmrc|netrc|pgpass|secrets)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)/, /\.(pem|key|p12|pfx|p8|jks|keystore|tfvars|tfvars\.json)$/, /^kubeconfig(\..+)?$/,
  /^(secrets?|credentials?|passwords?|client_secret[\w.-]*)(\.(json|ya?ml|toml|ini|env|txt|csv|properties|xml|conf|cfg))?$/, /service[-_]?account[\w.-]*\.json$/,
  /^token(\.(json|txt))?$/,
];
export const isSecretFile = (path) => { const n = path.slice(path.lastIndexOf("/") + 1).toLowerCase(); return SECRET_NAMES.some((re) => re.test(n)); };

// What a line of a diff may give away. Findings name the kind only, never the text that matched.
const SECRETS = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["GitHub token", /\bgh[pousr]_\w{30,}/],
  ["Slack token", /\bxox[abpr]-[\w-]{10,}/],
  ["API key", /\b(sk-[\w-]{20,}|AIza[\w-]{35})/],
  ["signed token (JWT)", /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/],
  ["password in a URL", /:\/\/[^/\s:@'"]+:(?![$<{*])[^/\s@'"]{4,}@/],
  ["hard-coded secret", /(passw(or)?d|secret|token|api[-_]?key|private[-_]?key)\w*["']?\s*[:=]\s*["'](?![$<{*]|your|xxx|change|example|test|dummy)[^"'\s]{8,}["']/i],
];

// Added lines of `git diff -U0` output: conflict markers and secrets, as { path, line, kind, marker }.
export function scanPatch(patch) {
  const out = [];
  let path = "?", line = 0, inHunk = false;
  for (const l of patch.split("\n")) {
    if (l.startsWith("diff --git ")) { inHunk = false; continue; }
    if (!inHunk && l.startsWith("+++ ")) { path = l.slice(4).replace(/\t$/, "").replace(/^"(.*)"$/, "$1").replace(/^b\//, ""); continue; }
    const m = /^@@ -\S+ \+(\d+)/.exec(l);
    if (m) { line = +m[1]; inHunk = true; continue; }
    if (!inHunk || l[0] !== "+") continue;
    const s = l.slice(1);
    if (/^(<{7}|>{7})(\s|$)/.test(s)) out.push({ path, line, kind: "conflict marker", marker: true });
    else { const hit = SECRETS.find(([, re]) => re.test(s)); if (hit) out.push({ path, line, kind: hit[0] }); }
    line++;
  }
  return out;
}

// What the next commit would contain that should not go in unnoticed. Throws when git cannot be asked.
export async function precheck(git, sh, big = BIG_FILE) {
  const must = (r) => { if (r.code !== 0) throw new Error(friendly(r)); return r.stdout; };
  const raw = must(await git(["diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames", "--diff-filter=AMT"])).split("\0");
  const files = [];
  for (let i = 0; i + 1 < raw.length; i += 2) files.push({ hash: raw[i].split(" ")[3], path: raw[i + 1] });
  const out = files.filter((f) => isSecretFile(f.path)).map((f) => ({ path: f.path, kind: "secret-looking file" }));
  const large = new Set();
  for (let i = 0; i < files.length; i += 1000) {
    const part = files.slice(i, i + 1000);
    // a submodule entry is a commit id that may not be here: size 0
    const sizes = must(await sh('for h; do git cat-file -s "$h" 2>/dev/null || echo 0; done', part.map((f) => f.hash))).split("\n");
    part.forEach((f, k) => { if (+sizes[k] > big) { large.add(f.path); out.push({ path: f.path, kind: `large file (${(+sizes[k] / 1048576).toFixed(1)} MB)` }); } });
  }
  const patch = must(await git(["-c", "core.quotepath=false", "diff", "--cached", "-U0", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", "--diff-filter=AMT", "--", ".", ...[...large].map((p) => `:(exclude,literal)${p}`)]));
  return [...scanPatch(patch), ...out];
}

// Which of these files still hold conflict markers.
export async function markerFiles(sh, paths) {
  if (!paths.length) return [];
  const r = await sh('for f; do [ -f "$f" ] && grep -q -E "^(<<<<<<<|>>>>>>>)([[:space:]]|$)" -- "$f" && printf "%s\\0" "$f"; done; true', paths);
  if (r.code !== 0) throw new Error("Could not check the conflicted files for markers, so nothing was staged.");
  return r.stdout.split("\0").filter(Boolean);
}

// `git add -A`, minus untracked files that look like secrets. { marked } instead when conflicts are not resolved.
export async function stageAllPlan(sh, files) {
  const marked = await markerFiles(sh, files.filter(isConflict).map((f) => f.path));
  if (marked.length) return { marked };
  const skipped = files.filter((f) => f.x === "?" && isSecretFile(f.path)).map((f) => f.path);
  return { skipped, args: ["add", "-A", "--", ".", ...skipped.map((p) => `:(exclude,literal)${p}`)] };
}

// ---- Undo after discard ----------------------------------------------------------
// The file as it was goes into <git dir>/herdr-undo/<id>/ first; `after` is its state once discarded, so
// Undo never writes over work done since. Copies older than 7 days are pruned.
const STATE = 'if [ -e "$1" ] || [ -L "$1" ]; then git hash-object --no-filters -- "$1" 2>/dev/null || echo other; else echo gone; fi';
export async function saveForUndo(sh, path, id) {
  const r = await sh('d="$(git rev-parse --absolute-git-dir)/herdr-undo" || exit 1; mkdir -p "$d" && chmod 700 "$d" || exit 1; find "$d" -mindepth 1 -maxdepth 1 -mtime +7 -exec rm -rf {} + ; mkdir "$d/$2" || exit 1; if [ -e "$1" ] || [ -L "$1" ]; then cp -PpR "$1" "$d/$2/f" || exit 1; fi', [path, id]);
  if (r.code !== 0) throw new Error("Could not keep a copy for Undo, so nothing was discarded.");
}
export const stateOf = async (sh, path) => (await sh(STATE, [path])).stdout.trim();
export async function undoDiscard(sh, { path, id, after }) {
  if ((await stateOf(sh, path)) !== after) return `${path} changed after the discard, so it was left as it is.`;
  const r = await sh('d="$(git rev-parse --absolute-git-dir)/herdr-undo/$2"; [ -d "$d" ] || exit 1; if [ -e "$d/f" ] || [ -L "$d/f" ]; then mkdir -p "$(dirname "$1")" && rm -f "$1" && cp -PpR "$d/f" "$1"; else rm -f "$1"; fi', [path, id]);
  return r.code === 0 ? null : "The saved copy could not be put back; it is in .git/herdr-undo.";
}

// ---- Git errors as one sentence that says what to do --------------------------------
const ERRORS = [
  [/not a valid branch name/i, "That is not a valid branch name: no spaces, “..” or ~ ^ : ? * [ characters."],
  [/branch named .* already exists/i, "A branch with that name already exists: pick it from the list instead."],
  [/would be overwritten by|local changes .* overwritten|commit your changes or stash them|you have unstaged changes|index contains uncommitted/i, "Your uncommitted changes are in the way: commit or stash them first."],
  [/is not fully merged/i, "That branch has commits that are not merged, so it was not deleted: merge it first."],
  [/already (checked out|used by worktree)|used by worktree/i, "That branch is checked out in another worktree: open it from Worktrees."],
  [/\[rejected\]|non-fast-forward|fetch first/i, "The remote has new commits: pull first, then push."],
  [/not possible to fast-forward|divergent branches/i, "Your branch and the remote have diverged: use Pull in the Git panel."],
  [/authentication failed|could not read (username|password)|permission denied \(publickey/i, "Git could not sign in to the remote: run the command once in a terminal to set up credentials."],
  [/could not resolve host|unable to access|could not read from remote/i, "The remote could not be reached: check your network and the remote address."],
  [/index\.lock/i, "Another git process is running in this repo: wait for it, then try again."],
  [/please tell me who you are|empty ident/i, "Git has no name and email yet: set user.name and user.email."],
  [/unmerged files|unresolved conflict|CONFLICT|automatic merge failed|could not apply/i, "There are conflicts: resolve the files marked !, stage them, then continue."],
  [/cherry-pick is now empty|nothing to commit/i, "There is nothing to commit: the change is already here."],
  [/is a merge but no -m/i, "This is a merge commit: revert or cherry-pick it in a terminal with -m."],
];
export function friendly(r) {
  const all = `${r.stderr ?? ""}\n${r.stdout ?? ""}`;
  const known = ERRORS.find(([re]) => re.test(all));
  if (known) return known[1];
  const lines = all.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /^(fatal|error):/.test(l)) ?? lines.at(-1) ?? `git exited ${r.code}`;
  return line.replace(/^(fatal|error):\s*/, "").replace(/:\/\/[^/@\s]+@/g, "://***@");
}

// ---- Review comments → one prompt for an agent -------------------------------------
// [{ path, from, to, code, text }] → markdown. toAgent() cuts at 4000 characters, so the quoted code goes first.
export function commentPrompt(list, limit = 3900) {
  const build = (withCode) => ["Please address these review comments:", ...list.map((c, i) =>
    `\n${i + 1}. ${c.path}:${c.from}${c.to > c.from ? `-${c.to}` : ""}\n${withCode && c.code ? `${c.code.split("\n").slice(0, 3).map((l) => `   > ${l.slice(0, 120)}`).join("\n")}\n` : ""}   ${c.text}`)].join("\n");
  const full = build(true);
  return full.length <= limit ? full : build(false);
}
