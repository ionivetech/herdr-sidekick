import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, focused, exec, hc, home, readTextFile, run, theme, window, notify, props, layout, settings, shared, setShared } from "herdr";
import { tilde, ui, palette, G, GT, TYPE, ROW, ICO, RADIUS, listKeys, shx, unix, shellKind, openExternal, fwd, maskSecrets, toAgent, localStore } from "./ui.js";
import { packageScripts, packageManager, makeTargets, justRecipes, taskfileTasks, jsonScripts, rakeTasks, envPairs, groupEnv, listeners, winListeners, cwds, parseProblems, CHECKERS, taskScript, RUN_POLL, parseRuns, duration, taskReport, problemReport } from "./parse.js";

// Dev panel for the folder of the terminal you are working in:
//   Tasks  scripts from package.json / Makefile / justfile, one click to run them in a new Herdr tab
//          + "Environment" (folded section under the tasks): the .env files of the folder: keys, empty values,
//            keys missing against .env.example
//   Ports  what is listening on this machine, with the folder it was started from, and a Stop button
//   Problems  runs the project's checker (go vet, golangci-lint, tsc, eslint, ruff) and lists what it found
// It only reads files and runs `lsof`/`kill` (`netstat`/`taskkill` on Windows), opens links and runs the commands you click. Env values stay
// masked until you click the eye. A copied value leaves the clipboard after 30 s if it is still there.

const ICON = (n) => `mods/devtools/icons/${n}.svg`;
const q = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
const FIND = 'd=$(pwd -P); i=0; found=; while [ $i -lt 6 ]; do for f in package.json Makefile makefile GNUmakefile justfile Justfile .justfile Taskfile.yml Taskfile.yaml taskfile.yml taskfile.yaml composer.json deno.json deno.jsonc Rakefile Cargo.toml go.mod; do [ -f "$d/$f" ] && found=1; done; [ -n "$found" ] && break; [ "$d" = / ] && break; d=$(dirname "$d"); i=$((i+1)); done; [ -n "$found" ] && { echo "$d"; ls -1A "$d"; }';
const TAB_TIP = { tasks: "Scripts and targets from package.json, Makefile, justfile, Taskfile, composer, deno, Rakefile, Cargo and Go: click to run. The folder's .env files are under Environment", ports: "Servers listening on this computer, and which folder started them", problems: "Run the project's checker (go vet, golangci-lint, tsc, eslint, ruff) and jump to each problem" };
// Prints the checker ids this folder has ("!id" = configured but not installed); see CHECKERS in parse.js.
const DETECT = `cd "$1" || exit 0; has() { command -v "$1" >/dev/null 2>&1; }; any() { for f; do [ -e "$f" ] && return 0; done; return 1; }
if [ -f go.mod ]; then has go && echo go || echo '!go'
  if any .golangci.yml .golangci.yaml .golangci.toml .golangci.json; then has golangci-lint && echo golangci || echo '!golangci'; fi; fi
if [ -f tsconfig.json ]; then [ -e node_modules/typescript ] && echo tsc || echo '!tsc'; fi
if any eslint.config.js eslint.config.mjs eslint.config.cjs eslint.config.ts .eslintrc .eslintrc.js .eslintrc.cjs .eslintrc.json .eslintrc.yml .eslintrc.yaml; then [ -e node_modules/eslint ] && echo eslint || echo '!eslint'; fi
if [ -f pyproject.toml ] || [ -f ruff.toml ] || [ -f .ruff.toml ] || [ -f setup.py ] || [ -f requirements.txt ]; then has ruff && echo ruff || echo '!ruff'; fi; true`;
// Runs one checker in the background and keeps its pid in a file, so Cancel can stop it (and its children).
// The pid file lives in a private folder: a shared /tmp file could be swapped to make Cancel kill something else.
const RUN = 'd="$HOME/.cache/herdr-problems"; (umask 077; mkdir -p "$d") || exit 1; pf="$d/$1.pid"; sh -c "$2" & p=$!; echo $p > "$pf"; wait $p; c=$?; rm -f "$pf"; exit $c';
// shortcut: kills the checker and its direct children only; deeper grandchildren finish on their own.
const STOP = 'd="$HOME/.cache/herdr-problems"; (umask 077; mkdir -p "$d") || exit 1; pf="$d/$1.pid"; [ -f "$pf" ] && { p=$(cat "$pf"); if [ -r "/proc/$p/winpid" ] && command -v taskkill >/dev/null 2>&1; then taskkill //T //F //PID "$(cat "/proc/$p/winpid")" >/dev/null 2>&1; else kill -TERM "$p" $(pgrep -P "$p" 2>/dev/null); fi; rm -f "$pf"; }; true'; // Git for Windows: the tree goes through taskkill
const TEMPLATE = /^\.env\.(example|sample|template|dist)$/;

// The focused terminal's folder; a mod pane keeps the last one seen in this space.
const lastBySpace = new Map(); // a file or diff tab has no terminal, so remember each space's folder
function location() {
  const space = spaces().find((s) => s.active), f = focused(), ps = panes(), sid = space?.id;
  const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  // Only trust a pane that really belongs to the shown space (right after a switch the focus can lag).
  const pane = f?.pane ? ps.find((p) => p.pane === f.pane && tabIds.has(p.tab)) : null;
  const cwd = fwd(pane?.cwd || (f?.pane === null ? f.cwd : null), on);
  if (cwd) { lastBySpace.set(sid, { cwd, on }); if (lastBySpace.size > 30) lastBySpace.delete(lastBySpace.keys().next().value); return { cwd, on }; }
  const kept = lastBySpace.get(sid);
  if (kept) return kept;
  const term = ps.find((p) => p.terminal && p.cwd && tabIds.has(p.tab));
  if (term) return { cwd: fwd(term.cwd, on), on };
  return { cwd: fwd(space?.folder, on), on };
}

// Whether this mod's panel is the one on screen (every panel of the layout stays alive, so each asks before it polls).
function panelShown(id) {
  const find = (n, k) => (n?.id === k ? n : (n?.children ?? []).reduce((f, c) => f ?? find(c, k), null));
  const L = layout(), panel = find(L, "panel"), body = find(L, "panel-body");
  return !panel?.hidden && (!body || body.active === id);
}
// Problems another Dev view found for this folder (the same numbers the top bar shows).
const probCount = (root) => { const r = root && shared("devtools.problems")?.[root]; return r ? r.errors + r.warnings : 0; };

export default class Dev extends View {
  // a JSON value kept in this mod's storage: read with one argument, write with two
  json(k, v) { if (v === undefined) { try { return JSON.parse(this.store.getItem(k) ?? "null"); } catch { return null; } } this.store.setItem(k, JSON.stringify(v)); }

  init(_props, cx) {
    this.store = localStore(cx);
    this.ctx = cx; const want = props()?.tab; this.tab = ["tasks", "ports", "problems"].includes(want) ? want : "tasks"; this.beat = 0; this.key = null; this.shell = null;
    this.groups = []; this.tasksDir = null; this.tasksReady = false;
    this.ports = []; this.portsReady = false; this.portsError = null; this.cwdOf = new Map(); this.stopping = null; this.onlyHere = true; this.portsOn = null; this.portsRoot = null; this.noCwd = false;
    this.env = []; this.envReady = false; this.shown = new Set(); this.shownAt = new Map();
    this.runs = new Map(); this.secret = null; this.error = null; // runs: task key -> {id, tab, code, secs, stopped, …}
    this.argsText = "";
    this.pins = new Set(this.json("dev.pins") ?? []); this.last = this.json("dev.last") ?? {}; // pinned task keys; {tasksDir: {kind, name}}
    this.probRoot = null; this.probTools = []; this.probMissing = []; this.probReady = false; this.results = new Map(); this.checking = null; this.folded = new Set(); this.sevOnly = null; // null: all, else "error" / "warning"
    // Keyboard: rows register in render (kr), ↑↓ Enter Esc move over them; the top bar asks via shared("panel.focus").
    this.kb = cx.focus_handle(); this.ks = { sel: null }; this.K = []; this.pfN = shared("panel.focus")?.n;
    cx.timer.every(120, () => { const pf = shared("panel.focus"); if (!this.big && pf?.id === "dev" && pf.n && pf.n !== this.pfN) { this.pfN = pf.n; this.kb.focus(); } }); // focus may only move from a task, never during render
    // Opened as a big Problems tab (openProblemsTab): only that view, for the given project folder.
    const big = props()?.problems; this.big = big?.root ? big : null;
    if (this.big) { this.tab = "problems"; if (big.res) this.results.set(big.root, big.res); }
    // The active .env file per folder, shared with the API Client; kept here too so it survives a restart.
    const savedEnv = this.json("env.selected");
    if (savedEnv) setShared("env.selected", { ...savedEnv, ...shared("env.selected") });
    this.argsIn = InputState.new({ placeholder: "Extra arguments, e.g. --watch" });
    // Env lives in Tasks as a folded section (fold remembered); an old `tab: "env"` opens it.
    this.envSec = want === "env" || !!this.json("dev.envSec");
    this.open = this.json("dev.open") ?? {}; // {card id: open} for the cards the user has folded or unfolded
    this.envQIn = InputState.new({ placeholder: "Filter keys · click one to show it (30 s)" }); this.envQ = ""; this.envOpen = null; this.envShut = new Set();
    this.envQIn.on("change", (_e, cx) => { this.envQ = this.envQIn.value().trim().toLowerCase(); cx.notify(); });
    this.argsIn.on("change", (_e, cx) => { this.argsText = this.argsIn.value().trim(); cx.notify(); });
    this.reload(true);
    cx.timer.every(1000, (cx) => {
      this.settle(); this.pollRuns(cx); this.clearSecret(cx); this.keepEnv();
      // Env values go back behind the dots after 30 s, or at once when the window is not in front.
      const now = Date.now(), away = window()?.active === false;
      for (const [id, at] of this.shownAt) if (away || now - at > 30000) { this.shown.delete(id); this.shownAt.delete(id); cx.notify(); }
      if (away || this.big) return; // the big Problems tab reloads only on its refresh button
      if (!panelShown("dev")) { this.hidden = true; return; } // hidden panel: no lsof / file scans
      if (this.hidden) { this.hidden = false; this.reload(false); cx.notify(); return; }
      this.beat++;
      const every = this.tab === "ports" ? 4 : 10;
      if (JSON.stringify(this.loc()) !== this.key || (every && this.beat % every === 0)) { this.reload(false); cx.notify(); }
    });
  }

  // ---- loading ----------------------------------------------------------
  loc() { return this.big ? { cwd: this.big.root, on: this.big.on ?? null } : location(); }

  reload(force = false) {
    const loc = this.loc(), key = JSON.stringify(loc);
    if (key !== this.key) { this.key = key; this.shown.clear(); this.shownAt.clear(); this.tasksReady = this.envReady = this.probReady = this.portsReady = false; this.ports = []; this.stopping = null; force = true; this.groups = []; this.env = []; this.error = null; }
    if (this.busy || !loc.cwd) return;
    this.busy = true;
    this.ctx.spawn(async (cx) => {
      try {
        if (this.tab === "tasks") { await this.loadEnv(loc).catch(() => { this.env = []; this.envReady = true; }); await this.loadTasks(loc); }
        else if (this.tab === "problems") await this.loadProblems(loc);
        else await this.loadPorts(loc);
        this.loadError = null;
      } catch (e) { this.loadError = String(e?.message ?? e); }
      this.busy = false; cx.notify();
    });
  }

  async loadTasks(loc) {
    const r = await shx(["-c", FIND], { cwd: loc.cwd, on: loc.on });
    const [dir0, ...names] = r.stdout.split("\n").filter(Boolean), dir = fwd(dir0, loc.on);
    this.tasksDir = dir ?? null; this.groups = [];
    if (dir) {
      const files = new Set(names), read = (n) => readTextFile(`${dir}/${n}`, { on: loc.on }).catch(() => null);
      if (files.has("package.json")) {
        const text = await read("package.json"), pm = packageManager(text ?? "", files), items = packageScripts(text ?? "");
        if (items.length) this.groups.push({ kind: "npm", label: "package.json", pill: pm, items: items.map((i) => ({ name: i.name, sub: i.cmd, cmd: (a) => `${pm} run ${q(i.name)}${a ? (pm === "npm" ? ` -- ${a}` : ` ${a}`) : ""}` })) });
      }
      const mk = ["Makefile", "makefile", "GNUmakefile"].find((n) => files.has(n));
      if (mk) {
        const items = makeTargets((await read(mk)) ?? "");
        if (items.length) this.groups.push({ kind: "make", label: mk, items: items.map((i) => ({ name: i.name, sub: i.doc, cmd: (a) => `make ${q(i.name)}${a ? ` ${a}` : ""}` })) });
      }
      const jf = ["justfile", "Justfile", ".justfile"].find((n) => files.has(n));
      if (jf) {
        const items = justRecipes((await read(jf)) ?? "");
        if (items.length) this.groups.push({ kind: "just", label: jf, items: items.map((i) => ({ name: i.name, sub: i.doc, hint: i.params, cmd: (a) => `just ${q(i.name)}${a ? ` ${a}` : ""}` })) });
      }
      const tf = ["Taskfile.yml", "Taskfile.yaml", "taskfile.yml", "taskfile.yaml"].find((n) => files.has(n));
      if (tf) {
        const items = taskfileTasks((await read(tf)) ?? "");
        if (items.length) this.groups.push({ kind: "task", label: tf, items: items.map((i) => ({ name: i.name, sub: i.doc, cmd: (a) => `task ${q(i.name)}${a ? ` -- ${a}` : ""}` })) });
      }
      if (files.has("composer.json")) {
        const items = jsonScripts((await read("composer.json")) ?? "", "scripts");
        if (items.length) this.groups.push({ kind: "composer", label: "composer.json", items: items.map((i) => ({ name: i.name, sub: i.cmd, cmd: (a) => `composer run-script ${q(i.name)}${a ? ` -- ${a}` : ""}` })) });
      }
      const dn = ["deno.json", "deno.jsonc"].find((n) => files.has(n));
      if (dn) {
        const items = jsonScripts((await read(dn)) ?? "", "tasks");
        if (items.length) this.groups.push({ kind: "deno", label: dn, items: items.map((i) => ({ name: i.name, sub: i.cmd, cmd: (a) => `deno task ${q(i.name)}${a ? ` ${a}` : ""}` })) });
      }
      if (files.has("Rakefile")) {
        const items = rakeTasks((await read("Rakefile")) ?? "");
        if (items.length) this.groups.push({ kind: "rake", label: "Rakefile", items: items.map((i) => ({ name: i.name, sub: i.doc, cmd: (a) => `rake ${q(i.name)}${a ? ` ${a}` : ""}` })) });
      }
      if (files.has("Cargo.toml")) this.groups.push({ kind: "cargo", label: "Cargo.toml", items: ["build", "run", "test", "check", "clippy", "fmt"].map((n) => ({ name: n, sub: `cargo ${n}`, cmd: (a) => `cargo ${n}${a ? ` ${a}` : ""}` })) });
      if (files.has("go.mod")) this.groups.push({ kind: "go", label: "go.mod", items: [["build", "go build ./..."], ["run", "go run ."], ["test", "go test ./..."], ["vet", "go vet ./..."]].map(([n, c]) => ({ name: n, sub: c, cmd: (a) => `${c}${a ? ` ${a}` : ""}` })) });
    }
    this.tasksReady = true;
  }

  async loadEnv(loc) {
    const ls = await unix("ls", ["-1A", loc.cwd], { cwd: loc.cwd, on: loc.on });
    const names = ls.stdout.split("\n").filter((n) => /^\.env(\..+)?$/.test(n)).sort((a, b) => (TEMPLATE.test(a) - TEMPLATE.test(b)) || a.localeCompare(b));
    const files = [];
    for (const name of names) {
      const text = await readTextFile(`${loc.cwd}/${name}`, { on: loc.on }).catch(() => null);
      if (text != null) files.push({ name, template: TEMPLATE.test(name), pairs: envPairs(text) });
    }
    const keys = new Set(files.filter((f) => f.template).flatMap((f) => f.pairs.map((p) => p.key)));
    for (const f of files) {
      const have = new Set(f.pairs.map((p) => p.key));
      f.missing = f.template ? [] : [...keys].filter((k) => !have.has(k));
      f.extra = f.template || !keys.size ? new Set() : new Set([...have].filter((k) => !keys.has(k))); // not in any example
    }
    // the API Client keys its choice by the repo top, so this does too; a file deeper down is named by its path from there
    const g = await unix("git", ["rev-parse", "--show-toplevel", "--show-prefix"], { cwd: loc.cwd, on: loc.on }).catch(() => null);
    const [top, prefix = ""] = g?.code === 0 ? g.stdout.split("\n") : [];
    this.envTop = fwd(top, loc.on) || loc.cwd; this.envPrefix = prefix;
    this.env = files; this.envDir = loc.cwd; this.envReady = true;
  }

  async loadProblems(loc) {
    const r = await shx(["-c", FIND], { cwd: loc.cwd, on: loc.on });
    const root = fwd(r.stdout.split("\n")[0], loc.on) || loc.cwd;
    const d = await shx(["-c", DETECT, "_", root], { cwd: root, on: loc.on, timeout: 8000 });
    const ids = d.stdout.split("\n").filter(Boolean);
    this.probRoot = root; this.probTools = ids.filter((i) => CHECKERS[i]); this.probMissing = ids.filter((i) => i[0] === "!").map((i) => i.slice(1)).filter((i) => CHECKERS[i]);
    this.probReady = true;
  }

  // Runs every detected checker one after another; results are kept per project folder.
  check(cx) {
    const root = this.probRoot, tools = this.probTools, on = this.loc().on, n = Date.now();
    if (!root || !tools.length || this.checking) return;
    // the checker runs the project's own tools and config (node_modules/.bin, eslint.config.js…): ask once per folder
    if (!this.store.getItem(`dev.trust:${root}`)) { this.trustAsk = root; cx.notify(); return; }
    this.checking = { root, n, on };
    cx.spawn(async (cx) => {
      const items = [], notes = [];
      for (const id of tools) {
        const c = CHECKERS[id];
        const r = await shx(["-c", RUN, "_", String(n), c.cmd], { cwd: root, on, timeout: 120000 }).catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) }));
        if (this.checking?.n !== n) return; // cancelled
        const found = parseProblems(`${r.stdout}\n${r.stderr}`, root, c.sev);
        items.push(...found.map((p) => ({ ...p, tool: c.label })));
        if (r.code !== 0 && !found.length) notes.push(`${c.label} failed: ${((r.stderr || r.stdout || "").trim().split("\n").find(Boolean) ?? `exit ${r.code}`).slice(0, 200)}`);
      }
      this.results.set(root, { at: Date.now(), items, notes, tools: tools.map((i) => CHECKERS[i].label) });
      // the top bar's Dev button shows these (per project folder)
      setShared("devtools.problems", { ...(shared("devtools.problems") ?? {}), [root]: { errors: items.filter((p) => p.sev === "error").length, warnings: items.filter((p) => p.sev !== "error").length } });
      if (this.results.size > 20) this.results.delete(this.results.keys().next().value);
      this.checking = null; cx.notify();
    });
    cx.notify();
  }

  cancelCheck(cx) {
    const c = this.checking;
    if (!c) return;
    this.checking = null;
    shx(["-c", STOP, "_", String(c.n)], { on: c.on }).catch(() => {});
    cx.notify();
  }

  // Opens the file in the code editor at the problem's line (reusing its tab), like quick-open does.
  openProblem(p) {
    const loc = this.loc(), space = spaces().find((s) => s.active), id = (shared("code-editor.open") ?? {})[p.file];
    const sel = p.col ? [p.col - 1, p.col - 1] : null; // cursor on the reported column
    setShared("code-editor.goto", { ...(shared("code-editor.goto") ?? {}), [p.file]: { line: p.line, sel, n: Date.now() } });
    if (id && panes().some((x) => x.tab === id && x.mod === "code-editor")) run("tab.select", { id });
    else run("tab.new", { name: p.file.split("/").pop(), mod: "code-editor", props: { file: p.file, root: this.probRoot, on: loc.on, line: p.line, sel }, ...(space ? { space: space.id } : {}) });
  }

  // The servers listening on that machine, or null when they cannot be listed.
  async listPorts(on) {
    if (await shellKind(on) === "git") { // Windows without WSL: no lsof, so netstat + tasklist (no working folders there)
      const [n, t] = await Promise.all([exec("netstat", ["-ano", "-p", "TCP"], { timeout: 8000 }).catch(() => null), exec("tasklist", ["/FO", "CSV", "/NH"], { timeout: 8000 }).catch(() => null)]);
      return n?.stdout ? winListeners(n.stdout, t?.stdout ?? "") : null;
    }
    const r = await shx(["-c", "PATH=$PATH:/usr/sbin:/sbin; lsof -nP -iTCP -sTCP:LISTEN -F pcn"], { on, timeout: 8000 });
    return !r.stdout && r.code !== 0 ? null : listeners(r.stdout);
  }

  async loadPorts(loc) {
    const native = await shellKind(loc.on) === "git", list = await this.listPorts(loc.on);
    this.portsOn = loc.on; this.noCwd = native;
    if (!list) { this.portsError = `Could not list ports (${native ? "netstat failed" : "is lsof installed?"})`; this.portsReady = true; return; }
    this.portsError = null; this.ports = list; this.cwdOf = new Map();
    const pids = native ? [] : [...new Set(list.map((p) => p.pid))];
    if (pids.length) {
      const c = await shx(["-c", `PATH=$PATH:/usr/sbin:/sbin; lsof -a -d cwd -F pn -p ${pids.join(",")}`], { on: loc.on, timeout: 8000 });
      this.cwdOf = cwds(c.stdout);
    }
    // "this project" = the folder the tasks come from (a project file in the home folder does not make all of home one)
    const f = native ? null : await shx(["-c", FIND], { cwd: loc.cwd, on: loc.on }).catch(() => null);
    const root = fwd(f?.stdout.split("\n")[0], loc.on);
    this.portsRoot = root && root !== fwd(home()) ? root : loc.cwd;
    this.portsReady = true;
  }

  inProject(p) { const c = this.cwdOf.get(p.pid), root = this.portsRoot; return !!c && !!root && (c === root || c.startsWith(`${root}/`)); }
  shownPorts() {
    const mine = this.ports.filter((p) => this.inProject(p));
    return this.onlyHere && !this.noCwd ? mine : [...mine, ...this.ports.filter((p) => !this.inProject(p))];
  }

  // ---- actions ----------------------------------------------------------
  async shellPath(loc) {
    if (!this.shell || this.shell.on !== loc.on) {
      const r = await shx(["-c", 'echo "$SHELL"'], { on: loc.on }).catch(() => null);
      this.shell = { on: loc.on, path: r?.stdout.trim() || "/bin/zsh" };
    }
    return this.shell.path;
  }

  runTask(group, item, cx, again = false) {
    const loc = this.loc(), key = `${this.tasksDir}|${group.kind}|${item.name}`, old = this.runs.get(key);
    if (!again && this.live(old?.tab)) { run("tab.select", { id: old.tab }); return; }
    this.last[this.tasksDir] = { kind: group.kind, name: item.name }; this.json("dev.last", this.last);
    const space = spaces().find((s) => s.active), dir = this.tasksDir;
    if (!space) return;
    cx.spawn(async (cx) => {
      const native = await shellKind(loc.on) === "git", sh = native ? null : await this.shellPath(loc), command = item.cmd(this.argsText);
      const name = `▶ ${item.name}`, before = new Set(spaces().flatMap((s) => s.tabs.map((t) => t.id)));
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      // Runs in your login shell so nvm/pyenv/PATH are there; the shell stays open afterwards.
      // Windows without WSL: cmd.exe runs it and stays open (npm, make… come from PATH).
      // shortcut: cmd.exe writes no exit code, so those tasks show as running until the tab closes.
      run("tab.new", { name, space: space.id, folder: dir, argv: native ? ["cmd.exe", "/k", command] : [sh, "-ic", taskScript(command, item.name, id, sh)], focus: true });
      this.runs.set(key, { id, tab: null, name, before, tries: 0, on: loc.on, code: null, secs: 0, stopped: false, group, item });
      cx.notify();
    });
  }

  live(tab) { return !!tab && spaces().some((s) => s.tabs.some((t) => t.id === tab)); }

  // Reads the exit codes the finished tasks left behind, and forgets runs whose tab was closed before they ended.
  pollRuns(cx) {
    const open = [...this.runs.values()].filter((r) => r.code == null);
    if (!open.length || this.polling) return;
    this.polling = true;
    cx.spawn(async (cx) => {
      for (const on of new Set(open.map((r) => r.on))) {
        const mine = open.filter((r) => r.on === on), gone = mine.filter((r) => r.tab && !this.live(r.tab)); // before the read: a result written late is still picked up
        const out = await shx(["-c", RUN_POLL, "_", ...mine.map((r) => r.id)], { on, timeout: 8000 }).catch(() => null);
        if (!out) continue;
        const done = parseRuns(out.stdout);
        for (const r of mine) if (done.has(r.id)) { Object.assign(r, done.get(r.id)); cx.notify(); }
        for (const [key, r] of this.runs) if (gone.includes(r) && r.code == null) { this.runs.delete(key); cx.notify(); }
      }
      this.polling = false;
    });
  }

  async stopTask(key, cx) {
    const r = this.runs.get(key), pane = panes().find((p) => p.tab === r?.tab && p.terminal);
    if (!pane) return;
    r.stopped = true; // a task you stopped is not a failed one
    const out = await hc(["keys", pane.terminal, "ctrl+c"]).catch((e) => ({ code: 1, stderr: String(e) }));
    if (out.code !== 0) { r.stopped = false; this.error = `Could not stop it: ${(out.stderr || "").trim()}`; cx.notify(); }
  }
  restartTask(group, item, cx) {
    const tab = this.runs.get(`${this.tasksDir}|${group.kind}|${item.name}`)?.tab;
    if (this.live(tab)) run("tab.close", { id: tab, confirmed: true });
    this.runTask(group, item, cx, true);
  }
  failedRuns() { return [...this.runs].filter(([key, r]) => key.startsWith(`${this.tasksDir}|`) && r.code > 0 && !r.stopped).map(([, r]) => r); }
  runFailed(cx) { for (const r of this.failedRuns()) this.restartTask(r.group, r.item, cx); }

  // The end of a failed task's terminal, into Notes, where you choose the agent.
  async sendTask(key, cx) {
    const r = this.runs.get(key), pane = panes().find((p) => p.tab === r?.tab && p.terminal);
    const fail = (why) => { this.error = why; cx.notify(); };
    if (!pane) return fail("Its terminal tab is closed, so there is no output to send.");
    const space = spaces().find((s) => s.active)?.id;
    const out = await hc(["read", pane.terminal, "--lines", "50"]).catch((e) => ({ code: 1, stderr: String(e), stdout: "" }));
    if (out.code !== 0) return fail(`Could not read its terminal: ${(out.stderr || "").trim()}`);
    toAgent(taskReport(r.item.name, r.code, maskSecrets(out.stdout)), space); // masked before it is cut, so no secret is split
  }

  sendProblem(p) { toAgent(problemReport(p), spaces().find((s) => s.active)?.id); }

  revokeTrust(cx) {
    if (this.checking?.root === this.probRoot) this.cancelCheck(cx);
    this.store.removeItem(`dev.trust:${this.probRoot}`);
    cx.notify();
  }

  // Opens the API Client tab on a call (a listening port here).
  tryRequest(req) {
    const root = this.tasksDir ?? this.loc().cwd;
    setShared("requests.open", { req, root, n: Date.now() });
    const tab = spaces().find((s) => s.active)?.tabs.find((t) => t.name === "API Client" && panes().some((p) => p.tab === t.id && p.mod === "requests"));
    if (tab) run("tab.select", { id: tab.id }); else run("tab.new", { name: "API Client", mod: "requests", props: { requests: { root, req } } });
  }

  // Finds the tab we just opened (tab.new returns nothing) so a second click selects it.
  settle() {
    for (const r of this.runs.values()) {
      if (r.tab || r.tries > 5) continue;
      const taken = new Set([...this.runs.values()].map((x) => x.tab));
      const tab = spaces().flatMap((s) => s.tabs).find((t) => !r.before.has(t.id) && !taken.has(t.id) && t.name === r.name);
      if (tab) r.tab = tab.id; else r.tries++;
    }
  }

  stop(p, signal, cx) {
    if (!Number.isInteger(p.pid) || p.pid < 2) return;
    this.stopping = null; this.error = null;
    const on = this.portsOn; // the machine the row was listed on, whatever has the focus now
    cx.spawn(async (cx) => {
      // a pid can be reused between the listing and the second click: only kill what still holds that port
      const now = await this.listPorts(on).catch(() => null);
      if (!now?.some((x) => x.pid === p.pid && x.port === p.port && x.name === p.name)) this.error = `Nothing was stopped: ${p.name} (${p.pid}) is no longer listening on :${p.port}.`;
      else {
        const r = await (await shellKind(on) === "git"
          ? exec("taskkill", ["/PID", String(p.pid), "/T", ...(signal === "KILL" ? ["/F"] : [])], { timeout: 10000 })
          : shx(["-c", `kill -${signal} ${p.pid}`], { on })).catch((e) => ({ code: 1, stderr: String(e) }));
        if (r.code !== 0) this.error = `Could not stop ${p.name} (${p.pid}): ${(r.stderr || "").trim()}`;
      }
      await this.loadPorts(this.loc()).catch(() => {});
      this.beat = 3; // the next tick reloads again, once the process has really gone
      cx.notify();
    });
    cx.notify();
  }

  togglePin(key, cx) { if (!this.pins.delete(key)) this.pins.add(key); this.json("dev.pins", [...this.pins]); cx.notify(); }
  lastTask() {
    const l = this.last[this.tasksDir], g = l && this.groups.find((x) => x.kind === l.kind), it = g?.items.find((x) => x.name === l.name);
    return it ? { g, it } : null;
  }

  copy(text, cx, what = null) { // `what` labels secrets so the value never shows
    cx.write_to_clipboard(String(text));
    if (what) this.secret = { text: String(text), at: Date.now() };
    notify({ title: "Copied", body: what ? `${what} · cleared in 30 s` : String(text), level: "info", timeout: what ? 2500 : 1200 });
  }
  // Takes a copied env value off the clipboard, but never anything you copied since.
  // shortcut: needs this panel to be alive; closing it within 30 s leaves the value there.
  clearSecret(cx) {
    if (!this.secret || Date.now() - this.secret.at < 30000) return;
    if (cx.read_from_clipboard() === this.secret.text) cx.write_to_clipboard("");
    this.secret = null;
  }

  useEnv(file, cx) {
    setShared("env.selected", { ...shared("env.selected"), [this.envTop]: this.envPrefix + file });
    this.keepEnv(); cx.notify();
  }
  // Saves the choice, whether it was made here or in the API Client.
  keepEnv() { const v = shared("env.selected"); if (v) this.json("env.selected", v); }

  // The Problems view as a big main-area tab (one per project folder), seeded with the results we have.
  openProblemsTab() {
    const root = this.probRoot, name = `Problems · ${root.split("/").pop()}`, space = spaces().find((s) => s.active);
    const tab = (space?.tabs ?? []).find((x) => x.name === name && panes().some((p) => p.tab === x.id && p.mod === "devtools"));
    if (tab) return run("tab.select", { id: tab.id });
    run("tab.new", { name, mod: "devtools", props: { problems: { root, on: this.loc().on, res: this.results.get(root) ?? null } }, ...(space ? { space: space.id } : {}) });
  }

  // Registers a keyboard row (Enter runs `enter`) and answers whether it is the selected one.
  kr(enter) { return this.K.push(enter) - 1 === this.ks.sel; }

  setTab(tab, cx) { this.tab = tab; this.stopping = null; this.ks.sel = null; this.shown.clear(); this.busy = false; this.reload(true); cx.notify(); }

  // ---- render -----------------------------------------------------------
  render() {
    const t = palette(theme()), u = ui(t, ICON), loc = this.loc();
    const ico = u.ico;
    // the top bar asked for this panel: put the keyboard on its list (only for a request newer than the last seen)
    this.K = [];
    const home = tilde((loc.cwd ?? ""));
    const loading = this.tab === "tasks" ? !this.tasksReady : this.tab === "ports" ? !this.portsReady : !this.probReady || !!this.checking;
    const refresh = u.iconButton("refresh", "refresh", (cx) => { this.reload(true); cx.notify(); }, { tip: this.tab === "problems" ? "Look for the checker again (Check runs it)" : "Reload tasks, env and ports (Problems only change when you press Check)", loading });
    const bigBtn = this.tab === "problems" && this.probRoot && !this.big ? u.openBig("prob-big", () => this.openProblemsTab(), "Open Problems in a tab") : null;
    const again = this.tab === "tasks" && this.tasksReady ? this.lastTask() : null;
    const extra = this.tab === "tasks" ? [u.iconButton("again", "play", (cx) => { const a = this.lastTask(); if (a) this.runTask(a.g, a.it, cx, true); }, { disabled: !again, tip: again ? `Run ${again.it.name} again in a new tab` : "Nothing run from this folder yet" }), u.iconButton("args-t", "terminal", (cx) => { this.argsOpen = !this.argsOpen; if (this.argsOpen) this.argsIn.focus?.(); cx.notify(); }, { tip: "Add arguments to the next run", active: !!this.argsOpen || !!this.argsText })]
      // the label says what is listed, the tooltip what a click does
      : this.tab === "ports" && !this.noCwd ? [u.button("only", this.onlyHere ? "This project" : "All", (cx) => { this.onlyHere = !this.onlyHere; this.stopping = null; this.ks.sel = null; cx.notify(); }, { size: "sm", variant: "ghost", tip: this.onlyHere ? "Showing servers started from this project · click to show all" : "Showing every server · click to show only this project's" })] : [];
    const header = this.big
      ? u.header({ title: "Problems", subtitle: home, tip: loc.cwd ?? "", id: "dev-root", actions: [refresh] })
      : u.header({ title: home.split("/").pop() || home || "No folder", subtitle: home || "Focus a terminal", tip: loc.cwd ?? "", id: "dev-root", actions: [...extra, bigBtn, refresh].filter(Boolean) }); // tab extras sit in the header so the tabs keep their width
    const tabs = div().flex_none().child(u.tabs([
      { id: "tasks", label: "Tasks", count: this.groups.reduce((n, g) => n + g.items.length, 0), tip: TAB_TIP.tasks },
      { id: "ports", label: "Ports", count: this.shownPorts().length, tip: TAB_TIP.ports },
      { id: "problems", label: "Problems", count: this.results.get(this.probRoot)?.items.length ?? probCount(this.probRoot ?? loc.cwd), tip: TAB_TIP.problems },
    ], this.tab, (id, cx) => this.setTab(id, cx), "t", this.big ? extra : [])).child(div().h(8));
    const errorBar = this.error && u.banner("danger", this.error, [u.button("err-x", "Dismiss", (cx) => { this.error = null; cx.notify(); }, { size: "sm" })], { id: "err" });
    const EMPTY_ICON = { tasks: "play", ports: "external", problems: "check" };
    const empty = (title, sub) => u.empty({ icon: EMPTY_ICON[this.tab], title, body: sub });
    const body = this.loadError ? u.state({ kind: "error", title: "Could not read this folder", body: this.loadError, retry: (cx) => { this.loadError = null; this.reload(true); cx.notify(); } })
      : this.tab === "tasks" ? this.renderTasks(t, ico, empty, u)
      : this.tab === "ports" ? this.renderPorts(t, empty, loc, u)
      : this.renderProblems(t, u);
    if (this.ks.sel != null && this.ks.sel >= this.K.length) this.ks.sel = this.K.length ? this.K.length - 1 : null; // the list shrank
    return v_flex().id("dev").size_full().bg(this.big ? t.background : t.surface).text_color(t.foreground).text_size(TYPE.body)
      .child(header).child(u.progress(loading).mb(6)).when(!this.big, (el) => el.child(tabs)).child(errorBar || div()).child(body);
  }

  // The scrolling list of the current view: takes the keyboard (↑↓ Home End, Enter = click, Esc = clear).
  // shortcut: the selected row is not scrolled into view (rows sit inside cards); add a ScrollHandle per list if lists get long.
  keyList(el) {
    return el.track_focus(this.kb).on_mouse_down("left", () => this.kb.focus())
      .on_key_down(listKeys(this.ks, () => this.K.length, { onEnter: (i, cx) => this.K[i]?.(cx), onEscape: (cx) => { this.ks.sel = null; this.stopping = null; cx.notify(); } }));
  }

  // A card heading that folds its rows; the choice is remembered, and the keyboard walks it like any row.
  foldHead(u, kf, id, title, { open, count, action }) {
    const flip = (cx) => { this.open[id] = !open; this.json("dev.open", this.open); cx.notify(); };
    return u.sel(u.section(title, { id, open, count, action, onClick: flip, strong: true }).px(G - 6).hover((x) => x.bg(u.rowSel)), this.kr(flip), kf);
  }

  cardIds() { return [...(this.pins.size ? ["g-pinned"] : []), ...this.groups.map((g) => `g-${g.kind}`), ...this.env.map((f) => `env-${f.name}`)]; }
  foldAll(open, cx) { for (const id of this.cardIds()) this.open[id] = open; this.json("dev.open", this.open); cx.notify(); }

  renderTasks(t, ico, empty, u) {
    if (!this.tasksReady) return u.state({ kind: "loading", title: "Looking for tasks…" });
    if (!this.groups.length && !this.env.length) return empty("No tasks found", "Looks for package.json scripts, a Makefile or a justfile in this folder or up to 5 levels above it.");
    const rows = [], keyOf = (g, it) => `${this.tasksDir}|${g.kind}|${it.name}`, kf = this.kb.is_focused?.();
    const row = (g, it) => {
        const key = keyOf(g, it), r = this.runs.get(key), open = this.live(r?.tab), live = open && r.code == null;
        const state = !r || r.code == null ? null : r.stopped ? "stopped" : r.code ? "failed" : "done";
        const word = state === "failed" ? `failed (${r.code})` : state;
        const hid = `task-${key}`, sel = this.kr((cx) => this.runTask(g, it, cx)), hot = this.hot === hid || sel, pinned = this.pins.has(key);
        // the run button is always there (a task list is a list of things to run); hover only brightens it
        return u.sel(h_flex().id(hid).h(ROW.list).px(G - 6).gap(9).items_center().cursor_pointer().hover((x) => x.bg(u.rowSel)), sel, kf)
          .on_hover((h, cx) => { if (h) this.hot = hid; else if (this.hot === hid) this.hot = null; cx.notify(); })
          .tooltip(`${live ? "Running. Click to go to its tab" : state ? `${word} after ${duration(r.secs)}. ${open ? "Click to go to its tab" : "Click to run again"}` : "Run in a new tab"}\n${it.cmd(this.argsText)}`).on_click((_e, cx) => this.runTask(g, it, cx))
          // running: a breathing green dot instead of the play glyph (the tooltip says "Running")
          .child(div().flex_none().w(ICO.ui).flex().justify_center().child(live ? u.dot(t.success, 7).loop("opacity", { from: 0.35, to: 1, period: 1200 })
            : state === "failed" ? ico("close", ICO.inline).text_color(t.danger) : state === "done" ? ico("check", ICO.inline).text_color(t.success) : ico("play", ICO.inline).text_color(hot ? t.success : t.dim)))
          .child(div().flex_shrink_0().max_w("55%").truncate().font_medium().child(it.name))
          .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(it.sub ?? ""))
          .when(live, (el) => el
            .child(u.button(`stop-${key}`, "Stop", (cx) => this.stopTask(key, cx), { size: "sm", variant: "ghost", tip: "Send Ctrl+C to its terminal" }))
            .child(u.button(`re-${key}`, "Restart", (cx) => this.restartTask(g, it, cx), { size: "sm", variant: "ghost", tip: "Close its tab and run it again" })))
          .when(!!state, (el) => el.child(u.pill(`${word} · ${duration(r.secs)}`, { color: state === "failed" ? t.danger : state === "done" ? t.success : undefined })))
          .when(!!state, (el) => el.child(u.iconButton(`rr-${key}`, "refresh", (cx) => this.restartTask(g, it, cx), { tip: "Run again" })))
          .when(state === "failed" && open, (el) => el.child(u.iconButton(`send-${key}`, "send", (cx) => this.sendTask(key, cx), { tip: "Send its last lines to an agent (through Notes)" })))
          .when(hot, (el) => el.child(u.iconButton(`pin-${key}`, pinned ? "star-fill" : "star", (cx) => this.togglePin(key, cx), { tip: pinned ? "Unpin" : "Pin to the top" }).when(pinned, (b) => b.text_color(t.warning))));
    };
    // rows are built only for an open card: building one registers it for the keyboard, after its heading
    const card = (id, title, list, make, action = null) => {
      const open = this.open[id] ?? true, head = this.foldHead(u, kf, id, title, { open, count: list.length, action });
      rows.push(u.card([head, ...(open ? list.map(make) : [])], { id: `card-${id}` }));
    };
    const pinned = this.groups.flatMap((g) => g.items.filter((it) => this.pins.has(keyOf(g, it))).map((it) => [g, it]));
    if (pinned.length) card("g-pinned", "Pinned", pinned, ([g, it]) => row(g, it));
    for (const g of this.groups) {
      const left = g.items.filter((it) => !this.pins.has(keyOf(g, it)));
      if (left.length) card(`g-${g.kind}`, g.label, left, (it) => row(g, it), g.pill ? u.pill(g.pill) : null);
    }
    if (!this.groups.length) rows.push(div().px(G).py(10).text_size(TYPE.meta).text_color(t.dim).child("No tasks found in this folder."));
    return v_flex().flex_1().min_h(0)
      .when(!!this.argsOpen, (el) => el.child(div().flex_none().px(G).pb(8).child(u.field(Input, this.argsIn, { icon: "terminal", h: 30 }))))
      .child(h_flex().flex_none().px(G).gap(12).justify_end().when(this.failedRuns().length > 0, (el) => el.child(u.link("run-failed", `Run failed again (${this.failedRuns().length})`, (cx) => this.runFailed(cx), { color: t.danger }))).child(u.link("fold-all", "Collapse all", (cx) => this.foldAll(false, cx), { color: t.muted })).child(u.link("open-all", "Expand all", (cx) => this.foldAll(true, cx), { color: t.muted })))
      .child(this.keyList(v_flex().id("task-list").flex_1().min_h(0).overflow_y_scrollbar().pt(2).pb(8).children(rows).children(this.renderEnv(t, u, kf))));
  }

  // shortcut: problem rows wrap their message (variable height), so this stays a plain list capped at 400 rows; use gpui-kit `list` if that cap bites.
  renderProblems(t, u) {
    const gut = this.big ? GT : G, rh = this.big ? ROW.big : ROW.list; // a big tab gets roomier rows
    if (!this.probReady) return u.state({ kind: "loading", title: "Looking for a checker…" });
    const tools = this.probTools.map((i) => CHECKERS[i].label), missing = this.probMissing.map((i) => CHECKERS[i].label);
    if (!tools.length && !missing.length) return u.empty({ icon: "check", title: "No checker found", body: "Looks for go.mod, tsconfig.json, an ESLint config or a Python project (ruff) in this project folder." });
    const res = this.results.get(this.probRoot), running = this.checking?.root === this.probRoot;
    const kind = (s) => (s === "error" ? "error" : "warning");
    const bar = h_flex().flex_none().px(gut).pb(8).gap(8).items_center()
      .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(running ? `Running ${tools.join(", ")}…` : res ? `${tools.join(", ")} · ${new Date(res.at).toLocaleTimeString()}` : tools.join(", ") || "Nothing to run"))
      .child(running ? u.button("check-x", "Cancel", (cx) => this.cancelCheck(cx), { size: "sm", loading: false, icon: "stop", tip: "Stop the checker" })
        : u.button("check", "Check", (cx) => this.check(cx), { size: "sm", variant: "primary", icon: "check", disabled: !tools.length || !!this.checking, tip: !tools.length ? "Install the checker first" : this.checking ? "Another folder is being checked" : `Run ${tools.join(", ")} (up to 2 min each)` }));
    if (this.store.getItem(`dev.trust:${this.probRoot}`)) bar.child(u.button("untrust", "Revoke trust", (cx) => this.revokeTrust(cx), { size: "sm", variant: "ghost", tip: "Ask again before running this project's tools" }));
    const notes = [...(missing.length ? [`${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} configured here but not installed.`] : []), ...(res?.notes ?? [])];
    const trust = this.trustAsk && this.trustAsk === this.probRoot ? u.banner("warning", `Check runs this project's own tools and config (${tools.join(", ")}). A project you don't trust can run code this way.`, [
      u.button("trust-yes", "Trust and check", (cx) => { this.store.setItem(`dev.trust:${this.trustAsk}`, "1"); this.trustAsk = null; this.check(cx); }, { size: "sm", variant: "primary" }),
      u.button("trust-no", "Cancel", (cx) => { this.trustAsk = null; cx.notify(); }, { size: "sm" })], { id: "trust" }) : null;
    const head = v_flex().flex_none().child(bar).when(!!trust, (el) => el.child(trust)).children(notes.map((n, i) => u.banner("warning", n, [], { id: `pn-${i}` })));
    if (!res) return v_flex().flex_1().min_h(0).child(head).child(running ? u.state({ kind: "loading", title: "Checking…" }) : u.empty({ icon: tools.length ? "play" : "check", title: tools.length ? "Not checked yet" : "Checker not installed", body: tools.length ? `Check runs ${tools.join(", ")} in ${tilde(this.probRoot)}.` : "Install it, then reload." }));
    if (!res.items.length) return v_flex().flex_1().min_h(0).child(head).child(u.empty({ icon: "check", title: res.notes.length ? "No problems read" : "No problems", body: `Checked with ${res.tools.join(", ")}.` }));
    const errs = res.items.filter((p) => p.sev === "error").length, warns = res.items.length - errs;
    const filter = u.tabs([{ id: "all", label: "All", count: res.items.length }, { id: "error", label: "Errors", count: errs }, { id: "warning", label: "Warnings", count: warns }],
      this.sevOnly ?? "all", (id, cx) => { this.sevOnly = id === "all" ? null : id; this.ks.sel = null; cx.notify(); }, "sev").px(gut);
    const shownItems = this.sevOnly ? res.items.filter((p) => (p.sev === "error") === (this.sevOnly === "error")) : res.items;
    const files = new Map();
    for (const p of shownItems) (files.get(p.file) ?? files.set(p.file, []).get(p.file)).push(p);
    const rows = [], kf = this.kb.is_focused?.(); let shown = 0;
    for (const [file, list] of files) {
      const open = !this.folded.has(file), rel = list[0].rel, base = rel.split("/").pop(), dir = rel.slice(0, -base.length);
      const fold = (cx) => { if (open) this.folded.add(file); else this.folded.delete(file); cx.notify(); }, fsel = this.kr(fold);
      rows.push(u.sel(h_flex().id(`pf-${file}`).h(rh).px(gut - 6).gap(7).items_center().cursor_pointer().hover((x) => x.bg(u.rowSel)), fsel, kf).tooltip(rel)
        .on_click((_e, cx) => fold(cx))
        .child(u.ico(open ? "chevron-down" : "chevron-right", ICO.inline).text_color(t.dim))
        .child(u.sev(kind(list.some((p) => p.sev === "error") ? "error" : "warning")))
        .child(div().flex_shrink_0().max_w("60%").truncate().font_medium().child(base))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(dir))
        .child(u.count(list.length)));
      if (!open) continue;
      for (const p of list) {
        if (shown++ >= 400) break;
        const psel = this.kr(() => this.openProblem(p)), pid = `pp-${file}:${p.line}:${p.col}:${shown}`, hot = this.hot === pid || psel;
        rows.push(u.sel(h_flex().id(pid).min_h(this.big ? ROW.list : ROW.dense).pl(gut + 13).pr(gut - 6).py(3).gap(8).items_start().cursor_pointer().hover((x) => x.bg(u.rowSel)), psel, kf)
          .tooltip(`${p.msg}\n${p.tool} · ${rel}:${p.line}:${p.col}`).on_click(() => this.openProblem(p))
          .on_hover((h, cx) => { if (h) this.hot = pid; else if (this.hot === pid) this.hot = null; cx.notify(); })
          // the glyph sits in a box as tall as the first text line, so it centres on it at any wrap
          .child(h_flex().flex_none().h(18).items_center().child(u.sev(kind(p.sev), ICO.inline)))
          .child(div().flex_1().min_w(0).whitespace_normal().text_color(t.muted).child(p.msg))
          .child(h_flex().flex_none().h(18).items_center().text_size(TYPE.meta).font_family(settings().font_family).text_color(t.dim).child(`${p.line}:${p.col}`))
          .when(hot, (el) => el.child(u.iconButton(`ps-${pid}`, "send", () => this.sendProblem(p), { tip: "Send to an agent (through Notes)" }))));
      }
    }
    if (shown > 400) rows.push(div().px(gut).py(8).text_size(TYPE.meta).text_color(t.dim).child(`${[...files].filter(([f]) => !this.folded.has(f)).reduce((n, [, l]) => n + l.length, 0) - 400} more not shown. Fix some and check again.`));
    return v_flex().flex_1().min_h(0).child(head).child(filter).child(this.keyList(v_flex().id("prob-list").flex_1().min_h(0).overflow_y_scrollbar().pb(8).child(u.card(rows, { id: "card-prob" }))));
  }

  renderPorts(t, empty, loc, u) {
    if (!this.portsReady) return u.state({ kind: "loading", title: "Reading open ports…" });
    if (this.portsError) return u.state({ kind: "error", title: "Ports unavailable", body: this.portsError, retry: (cx) => { this.portsReady = false; this.reload(true); cx.notify(); } });
    const here = (p) => this.inProject(p), list = this.shownPorts(), others = this.ports.length - list.length;
    const kf = this.kb.is_focused?.(), mono = settings().font_family;
    const browse = (p) => { if (!loc.on) openExternal(`http://localhost:${p.port}`); };
    const row = (p) => {
      const id = `p-${p.pid}-${p.port}`, c = tilde(this.cwdOf.get(p.pid)), armed = this.stopping === id;
      const sel = this.kr(() => browse(p)), hot = this.hot === id || armed || sel;
      return u.sel(h_flex().id(id).h(ROW.list).px(G - 6).gap(9).items_center().hover((x) => x.bg(u.rowSel)), sel, kf)
        .on_hover((h, cx) => { if (h) this.hot = id; else if (this.hot === id) this.hot = null; cx.notify(); })
        .tooltip(`${p.name} (pid ${p.pid})\n${p.addr}${c ? `\n${c}` : ""}`)
        .child(u.dot(here(p) ? t.success : t.dim, 7))
        // ports in a fixed monospace column, right-aligned, so 80 / 3000 / 54321 line up
        .child(div().flex_none().w(56).text_right().font_family(mono).text_size(TYPE.mono).font_medium().text_color(t.accent).child(`:${p.port}`))
        .child(div().flex_shrink_0().max_w("35%").truncate().text_color(t.muted).child(p.name))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(c ?? ""))
        .when(hot && !armed, (el) => el
          .child(u.iconButton(`o-${id}`, "external", () => browse(p), { disabled: !!loc.on, tip: `Open http://localhost:${p.port}` }))
          .child(u.button(`rq-${id}`, "Test", () => this.tryRequest({ name: `GET localhost:${p.port}`, method: "GET", url: `http://localhost:${p.port}/` }), { size: "sm", variant: "ghost", disabled: !!loc.on, tip: "Call it in the API Client" }))
          .child(u.iconButton(`c-${id}`, "copy", (cx) => this.copy(`localhost:${p.port}`, cx), { tip: "Copy address" })))
        // stopping a process can't be undone: the first click arms, the second sends SIGTERM; Force (SIGKILL) only once armed
        .when(armed, (el) => el.child(u.link(`k-${id}`, "Force", (cx) => this.stop(p, "KILL", cx), { color: t.danger, tip: "Kill it now (SIGKILL)" })))
        .when(hot, (el) => el.child(u.confirm(`s-${id}`, "Stop", armed, (v, cx) => { this.stopping = v ? id : null; cx.notify(); }, (cx) => this.stop(p, "TERM", cx), { icon: "stop", tip: "Ask it to quit (SIGTERM)" })));
    };
    return v_flex().flex_1().min_h(0)
      .child(this.keyList(v_flex().id("port-list").flex_1().min_h(0).overflow_y_scrollbar().pb(8)
        .when(list.length > 0, (el) => el.child(u.card(list.map(row), { id: "card-ports" }))).when(!list.length, (el) => el.child(empty("Nothing listening", others ? `No server was started from this project. ${others} other${others > 1 ? "s are" : " is"} listening: switch to All.` : "No TCP port is open.")))));
  }

  // Env as a vault, folded under the tasks: whole key names (a shared prefix dropped), values hidden until a row is opened.
  // Returns the section's elements (they sit in the task list, so the keyboard walks tasks and keys alike).
  renderEnv(t, u, kf) {
    if (!this.envReady || !this.env.length) return [];
    const q = this.envQ, mono = settings().font_family, out = [];
    const nKeys = this.env.reduce((n, f) => n + f.pairs.length, 0), warn = this.env.some((f) => f.missing.length || f.pairs.some((p) => p.value === ""));
    const flipSec = (cx) => { this.envSec = !this.envSec; this.json("dev.envSec", this.envSec); cx.notify(); };
    const ssel = this.kr(flipSec);
    out.push(u.sel(u.section("Environment", { strong: true, id: "env-sec", open: this.envSec, onClick: flipSec, count: `${this.env.length} file${this.env.length > 1 ? "s" : ""} · ${nKeys} keys`,
      action: warn && !this.envSec ? u.sev("warning", ICO.inline) : null }).px(G - 6).hover((x) => x.bg(u.rowSel)), ssel, kf).mt(4));
    if (!this.envSec) return out;
    // the filter's placeholder carries the hint the old footer strip had
    out.push(div().flex_none().px(G).pt(2).pb(6).child(u.field(Input, this.envQIn, { icon: "search", h: 28 })));
    // a revealed value hides again after 30 s (the 1 s timer clears `shown`); an open row closes with it
    if (this.envOpen && !this.shown.has(this.envOpen) && !this.envOpen.startsWith("tpl:")) this.envOpen = null;
    const toggle = (id, cx) => {
      if (this.envOpen === id) { this.envOpen = null; this.shown.delete(id); this.shownAt.delete(id); }
      else { this.envOpen = id; this.shown.add(id); this.shownAt.set(id, Date.now()); }
      cx.notify();
    };
    let any = false;
    for (const [n, f] of this.env.entries()) {
      const byKey = new Map(f.pairs.map((p) => [p.key, p]));
      const keys = [...f.pairs.map((p) => p.key), ...f.missing].filter((k) => !q || k.toLowerCase().includes(q));
      if (!keys.length) continue;
      any = true;
      // only the first file starts open; a filter opens every file that matches
      const fid = `env-${f.name}`, open = !!q || (this.open[fid] ?? n === 0), active = shared("env.selected")?.[this.envTop] === this.envPrefix + f.name;
      const { prefix, groups } = groupEnv(keys);
      // the shared prefix joins the heading (".ENV · VITE_ 71"); rows show the rest of the name
      // what is wrong with the file shows on its heading, so a folded file still says so
      const nEmpty = f.pairs.filter((p) => p.value === "").length;
      const badges = h_flex().gap(4)
        .when(active, (el) => el.child(u.pill("active", { color: t.success, tip: "The API Client uses this file" })))
        .when(f.missing.length > 0, (el) => el.child(u.pill(`${f.missing.length} missing`, { color: t.warning })))
        .when(!f.template && nEmpty > 0, (el) => el.child(u.pill(`${nEmpty} empty`, { color: t.warning })))
        .when(f.template, (el) => el.child(u.pill("template")));
      const items = [this.foldHead(u, kf, fid, prefix ? `${f.name} · ${prefix}` : f.name, { open, count: keys.length, action: badges })];
      if (open && !f.template && !active) {
        const use = (cx) => this.useEnv(f.name, cx), usel = this.kr(use);
        items.push(u.sel(h_flex().id(`use-${f.name}`).h(ROW.dense).px(G - 6).pl(G + ICO.inline).items_center().cursor_pointer().hover((x) => x.bg(u.rowSel)), usel, kf)
          .on_click((_e, cx) => use(cx)).tooltip(`Make ${f.name} the active environment, here and in the API Client`)
          .child(div().text_size(TYPE.meta).font_medium().text_color(t.accent).child("Use in API Client")));
      }
      for (const g of open ? groups : []) {
        const gid = `${f.name}/${g.name}`, shut = !!g.name && !q && this.envShut.has(gid);
        const flip = (cx) => { if (this.envShut.has(gid)) this.envShut.delete(gid); else this.envShut.add(gid); cx.notify(); };
        if (g.name) {
          const gsel = this.kr(flip);
          items.push(u.sel(h_flex().id(`eg-${gid}`).h(ROW.dense).px(G - 6).gap(6).items_center().cursor_pointer().hover((x) => x.bg(u.rowSel)), gsel, kf)
            .on_click((_e, cx) => flip(cx))
            .child(u.ico(shut ? "chevron-right" : "chevron-down", ICO.inline).text_color(t.dim))
            .child(div().text_size(TYPE.meta).font_family(mono).text_color(t.muted).child(g.name))
            .child(u.count(g.items.length)));
        }
        if (shut) continue;
        for (const it of g.items) {
          const p = byKey.get(it.key), missing = !p, id = `${f.name}:${it.key}`;
          const isOpen = this.envOpen === id || (f.template && this.envOpen === `tpl:${id}`), emptyV = p?.value === "";
          const tag = missing ? ["missing", t.warning] : emptyV ? ["empty", t.warning] : f.extra.has(it.key) ? ["only here", null] : null;
          const act = (cx) => { if (missing || emptyV) return; if (f.template) { this.envOpen = this.envOpen === `tpl:${id}` ? null : `tpl:${id}`; cx.notify(); } else toggle(id, cx); };
          const hid = `e-${id}`, sel = this.kr(act), hot = this.hot === hid || sel;
          // one compact line; the value only shows when the row is opened (vault), icons only on hover / selection
          items.push(u.sel(v_flex().id(hid).flex_none().px(G - 6).pl(G + ICO.inline + (g.name ? 14 : 0)).cursor_pointer().hover((x) => x.bg(u.rowSel)), sel, kf).when(isOpen, (el) => el.pb(8))
            .on_hover((h, cx) => { if (h) this.hot = hid; else if (this.hot === hid) this.hot = null; cx.notify(); })
            .tooltip(it.key).on_click((_e, cx) => act(cx))
            .child(h_flex().h(ROW.list).gap(8).items_center()
              .child(div().flex_1().min_w(0).truncate().text_color(missing ? t.dim : t.foreground).child(it.short))
              .when(!!tag && !hot, (el) => el.child(u.pill(tag[0], { color: tag[1] ?? undefined })))
              .when(hot && !missing && !emptyV, (el) => el
                .child(u.iconButton(`ev-${id}`, isOpen ? "eye-off" : "eye", (cx) => act(cx), { tip: isOpen ? "Hide" : "Show the value" }))
                .child(u.iconButton(`cp-${id}`, "copy", (cx) => this.copy(p.value, cx, `${p.key ?? "the"} value`), { tip: "Copy the value (stays hidden)" }))))
            // the revealed value: a code card (own fill + hairline) so it reads against a selected row, with a Copy chip
            .when(isOpen, (el) => el.child(h_flex().pl(8).pr(4).py(4).gap(6).items_start().rounded(RADIUS.control).bg(u.cardBg).border_1().border_color(u.line)
              .child(div().flex_1().min_w(0).py(2).text_size(TYPE.mono).font_family(mono).text_color(t.foreground).whitespace_normal().child(p.value.replace(/(\S{24})(?=\S)/g, "$1\u200b")))
              .child(u.button(`cpv-${id}`, "Copy", (cx) => this.copy(p.value, cx, `${p.key ?? "the"} value`), { size: "sm", variant: "ghost", icon: "copy", tip: "Copy the value" })))));
        }
      }
      out.push(u.card(items, { id: `card-env-${f.name}` }));
    }
    if (!any) out.push(div().px(G).py(8).text_size(TYPE.meta).text_color(t.dim).child("No key matches the filter."));
    return out;
  }
}
