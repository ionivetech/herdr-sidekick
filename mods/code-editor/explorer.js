import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle, ScrollHandle } from "gpui-base";
import { exec, theme, window, openOverlay, shared, spaces, layout, watchFolder, run, nextCommand } from "herdr";
import { msg, baseName, location, icon, openFile, openTabs, dirtyFiles, askFile } from "./common.js";
import { Menu } from "./popups.js";
import { tilde, ui, palette, mix, listKeys, TYPE, ROW, ICO, shx, unix, keyLabel, keyOf, localStore } from "./ui.js";
import { FindPanel } from "./search.js";
import { ago } from "./history.js";

// Explorer panel: the folder of the terminal you are working in (and only that folder). Click a file
// to open it in its own Herdr tab. Right-click a row for the actions popup (rows of the virtual list cannot hold their own buttons);
// from the keyboard: ↑↓ select, → / ← open / close a folder, Enter opens, ⇧F10 or ⌘. opens the same popup.
// Names are coloured by git status (modified / untracked / deleted / conflict), like VS Code.

const ICON = (n) => `mods/code-editor/icons/${n}.svg`;

// ---- pure: `git status --porcelain=v1 -z --no-renames` → letters per absolute path (self-check loads this) ----
// M modified, A added, D deleted, U untracked, ! conflict. `dirty` holds every folder above a change, up to `root`.
export function parsePorcelain(out, top, root) {
  const status = new Map(), dirty = new Set(), untracked = new Set(), ignored = new Set();
  for (const e of out.split("\0").filter(Boolean)) {
    const x = e[0], y = e[1];
    if (x === "!") { ignored.add(`${top}/${e.slice(3)}`.replace(/\/$/, "")); continue; }
    let p = `${top}/${e.slice(3)}`, letter = x === "?" ? "U" : x !== " " ? x : y;
    if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) letter = "!";
    if (p.endsWith("/")) { p = p.slice(0, -1); if (letter === "U") untracked.add(p); }
    status.set(p, letter);
    for (let i = p.lastIndexOf("/"); i > 0; i = p.lastIndexOf("/")) { p = p.slice(0, i); dirty.add(p); if (p === root) break; }
  }
  return { status, dirty, untracked, ignored };
}
// ---- end pure ----

// Whether this mod's panel is the one on screen (every panel of the layout stays alive, so each asks before it polls).
function panelShown(id) {
  const find = (n, k) => (n?.id === k ? n : (n?.children ?? []).reduce((f, c) => f ?? find(c, k), null));
  const L = layout(), panel = find(L, "panel"), body = find(L, "panel-body");
  return !panel?.hidden && (!body || body.active === id);
}
export class Explorer {
  init(cx) {
    this.sessions = new Map(); this.curKey = null; this.beat = 0; this.tick0 = shared("code-editor.tick");
    this.error = null; this.hover = null; this.q = ""; this.results = []; this.pin = null; this.flash = null; this.scrollTo = null;
    this.revealN = shared("code-editor.reveal")?.n ?? 0; this.tree = VirtualListScrollHandle.new();
    this.kb = cx.focus_handle(); this.focusN = shared("panel.focus")?.n ?? 0; // keyboard for the tree / results
    cx.timer.every(120, () => this.checkFocus()); // focus may only move from a task, never during render
    this.selPath = null; this.hitH = { sel: null }; this.hitsScroll = ScrollHandle.new();
    this.searchIn = InputState.new({ placeholder: "Search files and folders" });
    this.searchIn.on("change", (_e, cx) => this.onQuery(this.searchIn.value(), cx));
    this.mode = "tree"; this.store = localStore(cx); this.findP = new FindPanel(this); this.findN = shared("code-editor.find")?.n ?? 0;
    this.ensure(cx);
    // keys.json can bind `"cmd-shift-f": "code-editor.search"`; file tabs ask through shared "code-editor.find"
    cx.spawn(async (cx) => { for (;;) { const c = await nextCommand(); if (c === "search") { this.openFind(null, cx); cx.notify(); } else if (c === "focus") { this.focusList(); cx.notify(); } else askFile(c); } });
    cx.timer.every(1000, (cx) => this.tick(cx));
  }

  get s() { return this.sessions.get(this.curKey); }

  // ---- folder + tree + git status -----------------------------------------
  // A Cmd-clicked path outside the folder you work in pins the tree to its repo until you move to another terminal.
  where() {
    const loc = location();
    if (this.pin && loc.cwd === this.pin.from) return this.pin;
    this.pin = null; return loc;
  }

  ensure(cx) {
    const loc = this.where();
    if (!loc.cwd) return;
    const key = JSON.stringify([loc.cwd, loc.on]);
    if (key !== this.curKey) { const left = this.sessions.get(this.curKey); if (left) { left.index = null; left.indexAt = 0; } this.curKey = key; if (this.q) { this.q = ""; this.results = []; this.searchIn.set_value(""); } }
    if (this.sessions.has(key)) return;
    const s = { root: loc.cwd, on: loc.on, dirs: new Map(), open: new Set(), ready: false, top: undefined, status: new Map(), dirty: new Set(), untracked: new Set(), ignored: new Set() };
    this.sessions.set(key, s);
    if (this.sessions.size > 6) { const [k, old] = this.sessions.entries().next().value; old.watcher?.cancel?.(); this.sessions.delete(k); }
    s.boot = this.loadDir(s, s.root);
    cx.spawn(async (cx) => { await s.boot; s.ready = true; cx.notify(); await this.loadStatus(s); cx.notify(); });
    if (!s.on) this.watch(s, cx);
  }

  // Local folders: reload when something under the root changes (no polling). Remote ones keep the timer.
  watch(s, cx) {
    const live = () => [...this.sessions.values()].includes(s);
    const parent = (p) => p.slice(0, p.lastIndexOf("/"));
    cx.spawn(async (cx) => {
      while (live()) {
        if (this.s !== s) { await new Promise((r) => cx.timer.after(3000, r)); continue; }
        let changed;
        try { s.watcher = watchFolder(s.root); changed = await s.watcher; } catch { s.watchFailed = true; return; }
        // Only what the tree shows (a loaded folder) or what git status reads; a busy home folder stays quiet.
        if (!changed?.some((p) => p === s.root || s.dirs.has(parent(p)) || /\/\.git\/(index|HEAD)$/.test(p))) continue;
        await new Promise((r) => cx.timer.after(300, r)); // let a burst of writes settle
        if (!panelShown("editor") || window()?.active === false) { s.stale = true; continue; }
        if (await this.reloadAll(s)) cx.notify();
        await new Promise((r) => cx.timer.after(700, r));
      }
    });
  }

  async loadDir(s, dir) {
    let entries = [];
    try {
      const r = await unix("ls", ["-1ApL", dir], { cwd: s.root, on: s.on });
      if (r.code === 0) entries = r.stdout.split("\n").filter((n) => n && n !== ".git/" && n !== ".DS_Store")
        .map((n) => n.endsWith("/") ? { name: n.slice(0, -1), dir: true } : { name: n, dir: false })
        .sort((a, b) => b.dir - a.dir || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    } catch (e) { this.error = msg(e); }
    const changed = JSON.stringify(s.dirs.get(dir)) !== JSON.stringify(entries);
    s.dirs.set(dir, entries);
    return changed;
  }

  async loadStatus(s) {
    try {
      if (s.top === undefined) {
        const g = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], { cwd: s.root, on: s.on });
        s.top = g.code === 0 ? g.stdout.trim() : null;
      }
      if (!s.top) return false;
      const r = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "--no-renames", "--ignored"], { cwd: s.root, on: s.on });
      if (r.code !== 0) return false;
      const { status, dirty, untracked, ignored } = parsePorcelain(r.stdout, s.top, s.root);
      const changed = JSON.stringify([...status, ...ignored]) !== JSON.stringify([...s.status, ...s.ignored]);
      s.status = status; s.dirty = dirty; s.untracked = untracked; s.ignored = ignored;
      return changed;
    } catch { return false; }
  }

  // Search mode (⌘⇧F): `text` fills the query (a selection in a file tab).
  openFind(text, cx) { this.mode = "find"; this.findP.focus(text); this.findP.schedule(cx, 0); }

  checkFind(cx) {
    const r = shared("code-editor.find");
    if (!r || r.n === this.findN) return;
    this.findN = r.n; this.openFind(r.text, cx);
  }

  statusOf(s, path) {
    const own = s.status.get(path);
    if (own) return own;
    for (let p = path, i = p.lastIndexOf("/"); i > 0; i = p.lastIndexOf("/")) { p = p.slice(0, i); if (s.untracked.has(p)) return "U"; }
    return null;
  }

  // .gitignore'd itself or inside an ignored folder: drawn faded, like VS Code.
  ignored(s, path) {
    for (let p = path, i = p.length; i > 0; i = p.lastIndexOf("/")) { p = p.slice(0, i); if (s.ignored.has(p)) return true; }
    return false;
  }

  async reloadAll(s) {
    let c = false;
    for (const d of [s.root, ...s.open]) c = (await this.loadDir(s, d)) || c;
    return (await this.loadStatus(s)) || c;
  }

  tick(cx) {
    this.checkReveal(cx);
    if (!panelShown("editor")) { this.away = true; return; } // hidden panel: no ls / git processes
    if (this.away) { this.away = false; this.beat = 3; } // reload right after it comes back
    const before = this.curKey;
    this.ensure(cx);
    if (this.curKey !== before) cx.notify();
    const s = this.s, bumped = shared("code-editor.tick") !== this.tick0;
    this.tick0 = shared("code-editor.tick");
    if (!s || window()?.active === false) return;
    const watched = !s.on && !s.watchFailed;
    if (watched && !bumped && !s.stale && this.beat !== 3) { this.beat = 0; return; } // the watcher does the work
    s.stale = false;
    if (!bumped && !watched && ++this.beat % 4) return;
    this.beat = 0;
    cx.spawn(async (cx) => { if (await this.reloadAll(s)) cx.notify(); });
  }

  // ---- search: every file and folder under the root (git ls-files in a repo, find elsewhere) ----
  async loadIndex(s) {
    if (s.indexing || (s.index && Date.now() - s.indexAt < 30000)) return;
    s.indexing = true;
    try {
      if (s.top === undefined) await this.loadStatus(s);
      let paths = null;
      if (s.top) {
        const r = await exec("git", ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "ls-files", "-co", "--exclude-standard", "-z"], { cwd: s.root, on: s.on, timeout: 20000 });
        if (r.code === 0) paths = r.stdout.split("\0").filter(Boolean);
      }
      if (!paths) {
        const r = await shx(["-c", "find . -maxdepth 6 \\( -name .git -o -name node_modules -o -name .DS_Store \\) -prune -o -type f -print | head -n 50000"], { cwd: s.root, on: s.on, timeout: 20000 });
        paths = r.stdout.split("\n").filter(Boolean).map((p) => p.replace(/^\.\//, ""));
      }
      paths = paths.slice(0, 50000); // shortcut: 50k entries, beyond that the tree is the way to find a file
      const dirs = new Set();
      for (const p of paths) for (let i = p.indexOf("/"); i > 0; i = p.indexOf("/", i + 1)) dirs.add(p.slice(0, i));
      const mk = (p, dir) => { const l = p.toLowerCase(); return { p, dir, lower: l, nameLower: l.slice(l.lastIndexOf("/") + 1) }; };
      s.index = [...[...dirs].map((d) => mk(d, true)), ...paths.map((p) => mk(p, false))];
      s.indexAt = Date.now();
    } catch {} finally { s.indexing = false; }
  }

  // All words must appear in the path; a hit in the file name ranks above one in a folder name.
  rank(s) {
    const words = this.q.split(/\s+/).filter(Boolean), out = [];
    for (const e of s.index ?? []) {
      let score = 0;
      for (const w of words) {
        if (e.lower.indexOf(w) < 0) { score = -1; break; }
        const i = e.nameLower.indexOf(w);
        score += i === 0 ? 0 : i > 0 ? 1 : 3;
      }
      if (score >= 0) out.push([score * 10000 + e.p.length, e]);
    }
    out.sort((a, b) => a[0] - b[0]);
    this.total = out.length; this.results = out.slice(0, 100).map((x) => x[1]);
  }

  onQuery(v, cx) {
    this.q = v.trim().toLowerCase();
    const s = this.s;
    if (!this.q || !s) { this.results = []; cx.notify(); return; }
    this.hitH.sel = null;
    if (s.index) { this.rank(s); cx.notify(); }
    cx.spawn(async (cx) => { await this.loadIndex(s); if (this.q) { this.rank(s); cx.notify(); } });
  }

  clearQuery(cx) { this.q = ""; this.results = []; this.hitH.sel = null; this.searchIn.set_value(""); cx.notify(); }

  // Keyboard onto the view that shows: the search box in search mode, else the tree / file results.
  focusList() { if (this.mode === "find") this.findP.focus(); else this.kb.focus(); }

  // The top bar's "focus the panel" shortcut posts shared("panel.focus") = { id, n }.
  checkFocus() {
    const f = shared("panel.focus");
    if (!f || f.n === this.focusN) return;
    this.focusN = f.n;
    if (f.id === "editor") this.focusList();
  }

  // Opens every folder on the way to `rel` in the tree (the last part too when it is a folder),
  // highlights it, scrolls to it and drops the search.
  reveal(rel, cx, isDir = true) {
    const s = this.s, parts = rel.split("/").filter(Boolean);
    cx.spawn(async (cx) => {
      await s.boot;
      for (let i = 1; i <= parts.length - (isDir ? 0 : 1); i++) {
        const abs = `${s.root}/${parts.slice(0, i).join("/")}`;
        s.open.add(abs);
        if (!s.dirs.has(abs)) await this.loadDir(s, abs);
      }
      this.flash = this.scrollTo = parts.length ? `${s.root}/${parts.join("/")}` : null;
      this.clearQuery(cx);
    });
  }

  // A Cmd-click (or anything else) asked to show a path: see revealInExplorer in common.js.
  checkReveal(cx) {
    const r = shared("code-editor.reveal");
    if (!r || r.n === this.revealN) return;
    this.revealN = r.n;
    cx.spawn(async (cx) => {
      const isDir = (await unix("test", ["-d", r.path], { on: r.on }).catch(() => null))?.code === 0;
      const inside = (s) => s && (r.path === s.root || r.path.startsWith(s.root + "/"));
      if (!inside(this.s)) {
        const dir = isDir ? r.path : r.path.slice(0, r.path.lastIndexOf("/")) || "/";
        const g = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], { cwd: dir, on: r.on }).catch(() => null);
        this.pin = { cwd: g?.code === 0 ? g.stdout.trim() : dir, on: r.on ?? null, from: location().cwd };
        this.ensure(cx);
      }
      if (inside(this.s)) this.reveal(this.rel(r.path) === r.path ? "" : this.rel(r.path), cx, isDir);
      cx.notify();
    });
  }

  toggleDir(path, cx) {
    const s = this.s;
    if (s.open.has(path)) { s.open.delete(path); cx.notify(); return; }
    s.open.add(path);
    // always re-read: a folder collapsed for a while may have changed (only open folders are watched)
    cx.spawn(async (cx) => { await this.loadDir(s, path); cx.notify(); });
  }

  menu(r) {
    const s = this.s, p = { role: "menu", path: r.path, dir: r.dir, root: s.root, on: s.on };
    openOverlay({ mod: "code-editor", kind: "popup", width: 220, height: Menu.height(p), props: p });
  }

  prompt(kind) {
    const s = this.s;
    openOverlay({ mod: "code-editor", kind: "dialog", width: 460, props: { role: "prompt", kind, path: s.root, root: s.root, on: s.on } });
  }

  rel(p) { const s = this.s; return p.startsWith(s.root + "/") ? p.slice(s.root.length + 1) : p; }

  // The file whose Herdr tab is the one showing now.
  activePath() {
    const tab = spaces().find((x) => x.active)?.tabs?.find((x) => x.active);
    return tab && Object.entries(openTabs()).find(([, id]) => id === tab.id)?.[0];
  }

  // ---- render --------------------------------------------------------------
  render(cx) {
    this.checkReveal(cx); this.checkFind(cx);
    const t = palette(theme()), s = this.s;
    // track_focus: the panel's own keys (tree / results) arrive here; the search boxes' keys bubble up here too
    const root = v_flex().id("explorer").track_focus(this.kb).size_full().relative().bg(t.surface).text_color(t.foreground).text_size(TYPE.body)
      .on_key_down((e, cx) => {
        if (e.keystroke === "cmd-shift-f" || e.keystroke === "ctrl-shift-f") { if (this.mode === "find") this.findP.focus(); else this.openFind(null, cx); cx.notify(); cx.stop_propagation(); }
        else if (e.keystroke === "escape" && this.mode === "find") { this.mode = "tree"; this.kb.focus(); cx.notify(); cx.stop_propagation(); }
        // keys run before the focused box's own editing: from a search box only ↑↓ Enter Esc steer the list
        else if (!this.kb.is_focused() && !["up", "down", "enter", "escape"].includes(e.keystroke)) return;
        else if (this.mode === "find") this.findP.onKey(e, cx);
        else this.keys?.(e, cx);
      });
    if (!s) return root.child(u0(t).empty({ icon: "code", title: "No folder", body: "Focus a terminal to show its folder here." }));

    const rows = [];
    const walk = (dir, depth) => {
      const list = s.dirs.get(dir) ?? [];
      for (const e of list.slice(0, 500)) {
        const path = `${dir}/${e.name}`;
        rows.push({ ...e, path, depth });
        if (e.dir && s.open.has(path)) walk(path, depth + 1);
      }
      if (list.length > 500) rows.push({ name: `… ${list.length - 500} more not shown`, path: `${dir}/…`, depth, more: true });
    };
    walk(s.root, 0);

    const u = ui(t, ICON), G = u.G, short = tilde((s.root ?? ""));
    const opened = openTabs(), dirty = dirtyFiles(), active = this.activePath();
    const stColor = (l) => l === "A" || l === "U" ? t.success : l === "D" || l === "!" ? t.danger : t.warning;
    const focused = this.kb.is_focused();
    // The guides of one folder light up: the selected (or active) row's parent, or the row itself when it is an open folder.
    const cur = this.selPath ?? active, curRow = cur && rows.find((r) => r.path === cur);
    const hotDir = !curRow ? null : curRow.dir && s.open.has(cur) ? cur : cur.slice(0, cur.lastIndexOf("/"));
    // Rows of a virtual list can't carry handlers: clicks go through on_item_click / on_item_secondary_click below.
    // A git change shows as name colour + letter; the dot is only for unsaved edits; a folder with changes gets a small dot.
    const row = (r) => {
      const isOpen = r.dir && s.open.has(r.path), inTab = !!opened[r.path], on = r.path === active;
      const st = r.more ? null : this.statusOf(s, r.path);
      const nameColor = st && !r.dir ? stColor(st) : on || inTab ? t.foreground : t.muted;
      const lit = on || this.flash === r.path, picked = r.path === this.selPath;
      const faded = !r.more && !st && this.ignored(s, r.path);
      const parts = r.depth ? this.rel(r.path).split("/") : [];
      const guides = Array.from({ length: r.depth }, (_, i) => div().w(11).h(ROW.list).flex_none().border_l(1)
        .border_color(`${s.root}/${parts.slice(0, i + 1).join("/")}` === hotDir ? guideHot : guide).ml(i === 0 ? 5 : 0));
      return u.sel(h_flex().id(`n-${r.path}`).h(ROW.list).pl(G - 12).pr(G - 6).gap(5).items_center(), picked || lit, picked && focused)
        .when(!r.more && !(picked || lit), (el) => el.cursor_pointer().hover((x) => x.bg(t.hover)))
        .when(!r.more && (picked || lit), (el) => el.cursor_pointer())
        .children(guides)
        .child(div().w(ICO.ui).flex_none().flex().items_center().justify_center().text_color(picked || lit ? t.muted : t.dim)
          .child(r.dir ? svg(ICON(isOpen ? "chevron-down" : "chevron-right")).size(ICO.inline) : ""))
        .child(r.more ? div().w(ICO.file) : image(icon(this.rel(r.path), r.dir, isOpen)).size(ICO.file).flex_none().when(faded, (el) => el.opacity(0.45)))
        .child(div().flex_1().min_w(0).truncate().text_color(r.more ? t.dim : nameColor).when(faded, (el) => el.opacity(0.45)).child(r.name))
        .when(!!dirty[r.path], (el) => el.child(u.dot(t.warning)))
        .when(!r.more && !!st && !r.dir, (el) => el.child(div().flex_none().w(ICO.ui).text_size(TYPE.meta).font_semibold().text_color(stColor(st)).flex().justify_center().child(st)))
        .when(!r.more && r.dir && s.dirty.has(r.path), (el) => el.child(u.dot(t.warning, 5).mr(4).opacity(isOpen ? 0.5 : 0.9)));
    };
    const guide = mix(t.surface, t.foreground, 0.04), guideHot = mix(t.surface, t.foreground, 0.12), byPath = new Map(rows.map((r) => [r.path, r]));
    if (this.scrollTo) { const i = rows.findIndex((r) => r.path === this.scrollTo); if (i >= 0) this.tree.scroll_to_item(i, "center"); this.selPath = this.scrollTo; this.scrollTo = null; }

    const addItems = [
      { id: "f", label: "New file", icon: "new-file", onClick: () => this.prompt("file") },
      { id: "d", label: "New folder", icon: "new-folder", onClick: () => this.prompt("dir") },
      { sep: true },
      { id: "r", label: "Refresh", icon: "refresh", onClick: (cx) => { this.reloadAll(s).then(() => cx.notify()); } },
    ];
    const header = u.header({ title: baseName(s.root) || "/", subtitle: this.pin ? `Pinned · ${short}` : short, tip: `${s.root}\nKeys in the tree: ↑↓ select · → ← open / close · Enter open · ⇧F10 or ${keyLabel("cmd-.")} actions`, id: "ex-root", actions: [
      u.iconButton("h-find", "search", (cx) => { if (this.mode === "find") { this.mode = "tree"; this.kb.focus(); } else this.openFind(null, cx); cx.notify(); }, { tip: this.mode === "find" ? "Back to the file tree (Esc)" : `Search in files (${keyLabel("cmd-shift-f")})`, active: this.mode === "find" }),
      ...(this.mode === "find" ? [u.openBig("h-big", () => this.findP.openBig(), "Open this search in a tab")] : []),
      ...(this.pin ? [u.iconButton("h-unpin", "close", (cx) => { this.pin = null; this.ensure(cx); cx.notify(); }, { tip: "Unpin: follow the focused terminal's folder again" })] : []),
      u.dropdown("h-new", "plus", addItems, !!this.addOpen, (v, cx) => { this.addOpen = v; cx.notify(); }, { tip: "New file or folder", w: 190 }),
      u.iconButton("h-collapse", "collapse", (cx) => { s.open.clear(); cx.notify(); }, { tip: "Collapse all folders" }),
    ] });

    const searchBox = div().flex_none().px(G).pt(2).pb(8).child(u.field(Input, this.searchIn, { h: 30, trailing: this.q
      ? [u.iconButton("clear-search", "close", (cx) => this.clearQuery(cx), { tip: "Clear (Esc)" })]
      : [div().id("qo-hint").cursor_pointer().tooltip("Quick open: files and text in the whole project").on_click(() => run("mod.open", { name: "quick-open" })).when(!!keyOf("mod.open:quick-open"), (el) => el.child(u.kbd(keyOf("mod.open:quick-open"))))] }));

    if (this.mode === "find") { this.keys = null; return this.findP.render(t, u, root, header); }

    if (this.q) {
      const open = (e, cx) => (e.dir ? this.reveal(e.p, cx) : openFile(s.root, s.on, `${s.root}/${e.p}`));
      this.keys = listKeys(this.hitH, this.results.length,
        { onEnter: (i, cx) => this.results[i] && open(this.results[i], cx), onEscape: (cx) => this.clearQuery(cx), onMove: (i) => i != null && this.hitsScroll.scroll_to_item(i) });
      const hits = this.results.map((e, i) => {
        const slash = e.p.lastIndexOf("/"), name = e.p.slice(slash + 1), dir = slash >= 0 ? e.p.slice(0, slash) : "";
        const abs = `${s.root}/${e.p}`;
        return u.sel(h_flex().id(`hit-${e.p}`).h(ROW.list).px(G - 6).gap(8).items_center().cursor_pointer(), i === this.hitH.sel, focused).when(i !== this.hitH.sel, (el) => el.hover((x) => x.bg(t.hover)))
          .tooltip(e.dir ? `${e.p} — click to show this folder in the tree` : `${e.p} — click to open`)
          .on_click((_e, cx) => { this.hitH.sel = i; open(e, cx); })
          .on_mouse_down("right", () => this.menu({ path: abs, dir: e.dir }))
          .child(image(icon(e.p, e.dir, false)).size(ICO.file).flex_none())
          .child(div().flex_none().max_w("60%").truncate().font_medium().child(name))
          .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(dir));
      });
      return root.child(header).child(u.progress(!!s.indexing).mb(6)).child(searchBox)
        .when(!!s.indexing && !s.index, (el) => el.child(u.state({ kind: "loading", title: "Indexing…" })))
        .when(!hits.length && !!s.index, (el) => el.child(u.empty({ icon: "search", title: "No file or folder matches", body: "Every word must appear in the path." })))
        .when(hits.length > 0, (el) => el.child(v_flex().id("hits").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.hitsScroll).py(4)
          .children(hits)
          .when(this.total > 100, (el) => el.child(div().px(G).py(8).text_size(TYPE.meta).text_color(t.dim).child(`Showing 100 of ${this.total}. Type more to narrow it down.`)))));
    }

    // Tree keys: ↑↓ select, → opens a folder (or steps into it), ← closes it (or goes to its parent),
    // Enter opens, ⇧F10 / ⌘. opens the actions popup for the selected row.
    const at = rows.findIndex((r) => r.path === this.selPath), sel = { sel: at >= 0 ? at : null };
    const pick = (i) => { sel.sel = i; this.selPath = rows[i]?.path ?? null; if (i != null) this.tree.scroll_to_item(i); };
    const list = listKeys(sel, rows.length, { onEnter: (i, cx) => { const r = rows[i]; if (!r || r.more) return; if (r.dir) this.toggleDir(r.path, cx); else openFile(s.root, s.on, r.path); }, onEscape: this.q ? (cx) => this.clearQuery(cx) : null, onMove: pick });
    this.keys = (e, cx) => {
      const k = e.keystroke, r = sel.sel != null ? rows[sel.sel] : null;
      if (r && !r.more && (k === "shift-f10" || k === "cmd-." || k === "ctrl-.")) { this.menu(r); cx.stop_propagation(); return true; }
      if (r && (k === "right" || k === "left")) {
        const parent = r.path.slice(0, r.path.lastIndexOf("/"));
        if (k === "right" && r.dir && !s.open.has(r.path)) this.toggleDir(r.path, cx);
        else if (k === "right" && r.dir && rows[sel.sel + 1]?.depth > r.depth) pick(sel.sel + 1);
        else if (k === "left" && r.dir && s.open.has(r.path)) this.toggleDir(r.path, cx);
        else if (k === "left" && byPath.has(parent)) pick(rows.indexOf(byPath.get(parent)));
        cx.stop_propagation(); cx.notify(); return true;
      }
      return list(e, cx);
    };

    return root.child(header).child(u.progress(!s.ready).mb(6)).child(searchBox)
      .when(!!this.error, (el) => el.child(u.banner("danger", this.error, [
        u.button("err-retry", "Retry", (cx) => { this.error = null; this.reloadAll(s).then(() => cx.notify()); }, { size: "sm", icon: "refresh" }),
        u.iconButton("err-x", "close", (cx) => { this.error = null; cx.notify(); }, { tip: "Dismiss" }),
      ], { id: "err" })))
      .when(!s.ready, (el) => el.child(u.state({ kind: "loading", title: "Reading folder…" })))
      .when(s.ready && !rows.length, (el) => el.child(u.empty({ icon: "new-file", title: "Empty folder", body: "Nothing here yet.", cta: u.button("ex-new", "New file", () => this.prompt("file"), { variant: "primary", icon: "plus" }) })))
      .when(rows.length > 0, (el) => el.child(div().flex_1().min_h(0).relative().mt(4)
        .child(v_virtual_list("tree-rows", rows.length, ROW.list, (i) => rows[i]?.path ?? String(i), (range) => { try { return rows.slice(range.start, range.end).map(row); } catch (e) { return [div().text_color(palette(theme()).danger).child(`Tree error: ${msg(e)}`)]; } })
          .on_item_click((key, cx) => { const r = byPath.get(key); if (!r || r.more) return; this.flash = null; this.selPath = r.path; this.kb.focus(); if (r.dir) this.toggleDir(r.path, cx); else { openFile(s.root, s.on, r.path); cx.notify(); } })
          .on_item_secondary_click((key, _e, cx) => { const r = byPath.get(key); if (r && !r.more) { this.selPath = r.path; this.menu(r); cx?.notify(); } })
          .track_scroll(this.tree).absolute().inset_0())
        .child(Scrollbar.vertical("tree-rows").absolute().inset_0())));
  }
}

const u0 = (t) => ui(t, ICON);
