// Quick open (VS Code's Cmd+P / Cmd+Shift+F in one box). Type to find a file by name; Tab switches to
// searching text inside files (ripgrep, plain text). Enter opens it in an Explorer tab, at that line for text hits.
// Local folders only. Nothing is cached after the overlay closes.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, home, spaces, panes, run, theme, props, closeOverlay, shared, setShared, settings } from "herdr";
import { icon } from "./resolve.js";
import { tilde, palette, ui, mix, TYPE, RADIUS, shx, fwd, localStore } from "./ui.js";

const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);
const MAX = 80;
// File lists per folder, kept between openings so ⌘O shows results at once; refreshed in the background.
const CACHE = new Map(); // root key -> { root, files, at }

// fzf-style subsequence score (lower is better), or -1. Consecutive letters and hits at word starts win.
export function fuzzy(q, s) {
  let qi = 0, score = 0, last = -2;
  for (let i = 0; i < s.length && qi < q.length; i++) {
    if (s[i] !== q[qi]) continue;
    const start = i === 0 || "/._- ".includes(s[i - 1]);
    score += i === last + 1 ? 0 : start ? 1 : 3;
    last = i; qi++;
  }
  return qi === q.length ? score : -1;
}

// The folder you are working in: the focused terminal's, else any terminal of this space.
function where() {
  const s = spaces().find((x) => x.active);
  if (!s) return { cwd: null, remote: false };
  const ids = new Set((s.tabs ?? []).map((t) => t.id)), mine = panes().filter((p) => p.terminal && p.cwd && ids.has(p.tab));
  const p = mine.find((x) => x.focused) ?? mine.find((x) => x.tab === s.tabs?.find((t) => t.active)?.id) ?? mine[0];
  return { cwd: fwd(p?.cwd ?? s.folder ?? null, s.machine), remote: !!s.machine, space: s.id };
}

export default class QuickOpen extends View {
  init(_p, cx) {
    this.store = localStore(cx);
    this.mode = "files"; this.q = ""; this.at = 0; this.hits = []; this.busy = false; this.note = null;
    this.files = null; this.root = null; this.gen = 0; this.rg = undefined;
    const w = where(); this.w = w;
    // one input per mode (an InputState's placeholder is fixed); the typed text moves across on Tab
    this.inputs = { files: InputState.new({ placeholder: "Go to file…" }), text: InputState.new({ placeholder: "Search text in files…" }) };
    for (const m of ["files", "text"]) {
      this.inputs[m].on("change", (_e, cx) => { if (this.mode !== m) return; this.q = this.input.value(); this.at = 0; this.search(cx); cx.notify(); });
      this.inputs[m].on("submit", (_e, cx) => this.open(cx));
    }
    if (props()?.mode === "text") this.mode = "text"; // e.g. openOverlay({ mod: "quick-open", props: { mode: "text" } })
    this.input = this.inputs[this.mode];
    this.input.focus(); cx.timer.after(600, () => this.input.focus());
    if (!w.cwd || w.remote) { this.note = w.remote ? "Quick open works on local folders only." : "Open a terminal in a project folder first."; return; }
    const hit = CACHE.get(w.cwd);
    if (hit) { this.root = hit.root; this.files = hit.files; }
    if (!hit || Date.now() - hit.at > 15000) cx.spawn(async (cx) => { await this.loadFiles(); CACHE.set(w.cwd, { root: this.root, files: this.files, at: Date.now() }); if (CACHE.size > 6) CACHE.delete(CACHE.keys().next().value); cx.notify(); });
  }

  close() { closeOverlay(props().overlay); }

  async loadFiles() {
    const top = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], { cwd: this.w.cwd }).catch(() => null);
    this.root = top?.code === 0 ? top.stdout.trim() : this.w.cwd;
    let paths = null;
    if (top?.code === 0) {
      const r = await exec("git", ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "ls-files", "-co", "--exclude-standard", "-z"], { cwd: this.root, timeout: 20000 }).catch(() => null);
      // -c also lists tracked files already deleted from disk; drop those (-d) so nothing opens as "missing"
      const gone = await exec("git", ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "ls-files", "-d", "-z"], { cwd: this.root, timeout: 20000 }).catch(() => null);
      const dead = new Set(gone?.code === 0 ? gone.stdout.split("\0").filter(Boolean) : []);
      if (r?.code === 0) paths = [...new Set(r.stdout.split("\0").filter((p) => p && !dead.has(p)))];
    }
    if (!paths && (this.root === fwd(home()) || this.root === "/")) { this.files = []; this.note = "This is not a project folder (no git repo). Open a terminal inside a project."; return; }
    if (!paths) {
      const r = await shx(["-c", "find . -maxdepth 6 \\( -name .git -o -name node_modules -o -name .DS_Store \\) -prune -o -type f -print | head -n 50000"], { cwd: this.root, timeout: 20000 }).catch(() => null);
      paths = (r?.stdout ?? "").split("\n").filter(Boolean).map((p) => p.replace(/^\.\//, ""));
    }
    this.files = paths.slice(0, 50000).map((p) => { const l = p.toLowerCase(); return { p, lower: l, name: l.slice(l.lastIndexOf("/") + 1) }; });
  }

  // File name: every word must be in the path; a hit in the file name ranks first, then shorter paths.
  // "src/app.ts:42" → query "src/app.ts", line 42.
  query() { const m = /^(.*?):(\d+)(?::\d+)?$/.exec(this.q.trim()); return m ? { q: m[1], line: +m[2] } : { q: this.q.trim(), line: null }; }

  // Empty box: files open in tabs and recently opened ones first. Otherwise words in the path rank first,
  // then fuzzy (letters in order: "qomj" finds quick-open/main.js).
  rankFiles() {
    if (!this.files) return [];
    const { q } = this.query(), words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) {
      const pre = this.root + "/", recent = [...Object.keys(shared("code-editor.open") ?? {}).reverse(), ...JSON.parse(this.store.getItem("recent") ?? "[]")]
        .filter((p) => p.startsWith(pre)).map((p) => p.slice(pre.length)).filter((p) => this.known().has(p)); // skip deleted/moved files
      const seen = new Set(), top = [];
      for (const p of recent) if (!seen.has(p)) { seen.add(p); top.push({ p, lower: p.toLowerCase(), name: baseName(p).toLowerCase(), recent: true }); }
      return [...top.slice(0, 12), ...this.files.filter((f) => !seen.has(f.p))].slice(0, MAX);
    }
    const out = [], joined = words.join("");
    for (const f of this.files) {
      if (words.every((w) => f.lower.includes(w))) {
        const inName = words.every((w) => f.name.includes(w)), starts = f.name.startsWith(words[0]);
        out.push({ f, score: (starts ? 0 : inName ? 1 : 2) * 1000 + f.p.length });
      } else {
        const z = fuzzy(joined, f.lower);
        if (z >= 0) out.push({ f, score: 3000 + z * 40 + f.p.length });
      }
    }
    return out.sort((a, b) => a.score - b.score).slice(0, MAX).map((x) => x.f);
  }

  known() { if (this.knownFor !== this.files) { this.knownFor = this.files; this.knownSet = new Set((this.files ?? []).map((f) => f.p)); } return this.knownSet; }

  async findRg() {
    if (this.rg !== undefined) return this.rg;
    const r = await shx(["-c", "for p in rg /opt/homebrew/bin/rg /usr/local/bin/rg; do command -v \"$p\" && exit 0; done; exit 1"]).catch(() => null);
    return (this.rg = r?.code === 0 ? r.stdout.trim() : null);
  }

  // Text mode: ripgrep, debounced, newest query wins.
  search(cx) {
    if (this.mode !== "text") return;
    const gen = ++this.gen; // a newer query makes older answers (and waits) drop out
    if (this.q.trim().length < 2) { this.hits = []; this.busy = false; return; }
    this.busy = true;
    cx.timer.after(250, async () => {
      if (gen !== this.gen) return;
      let hits = [], note = null;
      try {
        const rg = await this.findRg();
        const r = rg
          ? await exec(rg, ["--line-number", "--no-heading", "--with-filename", "--color", "never", "--smart-case", "--fixed-strings", "--max-count", "3", "--max-columns", "240", "--max-filesize", "1M", "--glob", "!*.lock", "--glob", "!*.min.*", "--", this.q, "."], { cwd: this.root, timeout: 15000 })
          : await exec("git", ["-c", "core.fsmonitor=false", "grep", "-n", "-I", "-i", "--untracked", "--max-count=3", "-F", "-e", this.q], { cwd: this.root, timeout: 15000 });
        if (!rg) note = "ripgrep (rg) not found, using git grep.";
        if (r.code > 1) note = (r.stderr || "Search failed").split("\n")[0];
        for (const line of r.stdout.split("\n")) {
          const m = /^(?:\.\/)?(.*?):(\d+):(.*)$/.exec(line);
          if (m) hits.push({ p: m[1], line: +m[2], text: m[3].trim() });
          if (hits.length >= 200) break;
        }
      } catch (e) { note = String(e?.message ?? e); }
      if (gen !== this.gen) return; // a newer query started
      this.hits = hits; this.busy = false; this.note = note; this.at = 0; cx.notify();
    });
  }

  rows() { const line = this.query().line; return this.mode === "files" ? this.rankFiles().map((f) => ({ p: f.p, line, recent: f.recent })) : this.hits; }

  setMode(m, cx) {
    // keep "not a project" style notes; drop search errors from the other mode
    this.mode = m; this.at = 0; this.hits = []; this.note = this.note && (!this.w.cwd || this.files?.length === 0) ? this.note : null;
    const q = this.input.value(); this.input = this.inputs[m]; if (this.input.value() !== q) this.input.set_value(q);
    if (m === "text") this.search(cx);
    this.input.focus(); cx.notify();
  }

  open(cx) {
    const r = this.rows()[this.at];
    if (!r || !this.root) return;
    const path = `${this.root}/${r.p}`, ids = shared("code-editor.open") ?? {};
    this.close();
    this.store.setItem("recent", JSON.stringify([path, ...JSON.parse(this.store.getItem("recent") ?? "[]").filter((x) => x !== path)].slice(0, 50)));
    if (r.line) setShared("code-editor.goto", { ...(shared("code-editor.goto") ?? {}), [path]: { line: r.line, n: Date.now() } });
    const id = ids[path];
    if (id && panes().some((p) => p.tab === id && p.mod === "code-editor")) run("tab.select", { id });
    else run("tab.new", { name: baseName(path), mod: "code-editor", props: { file: path, root: this.root, on: null, line: r.line ?? null }, ...(this.w.space ? { space: this.w.space } : {}) });
  }

  // Palette look (shared with Scratch): a large borderless input, a hairline, results, a hint footer.
  render(cx) {
    const t = palette(theme()), u = ui(t, (n) => `mods/quick-open/icons/${n}.svg`), rows = this.rows();
    this.at = Math.max(0, Math.min(this.at, rows.length - 1));
    const sel = u.rowSel, line = u.line; // neutral highlight, no tinted blue
    // selected row: neutral fill + a 2 px accent bar on the left
    const bar = () => div().absolute().left(0).top(10).w(2).h(16).rounded(1).bg(t.accent);
    const modeLink = (m, label, tip) => div().id(`qo-${m}`).flex_none().px(8).h(24).flex().items_center().rounded(RADIUS.control).cursor_pointer().text_size(TYPE.mono).font_medium().tooltip(tip)
      .bg(this.mode === m ? u.rowSel : t.surface).text_color(this.mode === m ? t.foreground : t.dim).hover((x) => x.text_color(t.foreground))
      .on_click((_e, cx) => this.setMode(m, cx)).child(label);
    const list = v_flex().id("qo-list").flex_1().min_h(0).overflow_y_scrollbar().px(6).py(6);
    rows.forEach((r, i) => {
      const on = i === this.at, dir = r.p.includes("/") ? r.p.slice(0, r.p.lastIndexOf("/")) : "";
      list.child(h_flex().id(`qo-${i}`).relative().flex_none().when(!r.text, (el) => el.h(36)).when(!!r.text, (el) => el.min_h(36).py(5)).px(10).gap(10).items_center().rounded(RADIUS.control).cursor_pointer().when(on, (el) => el.bg(sel)).hover((x) => x.bg(on ? sel : t.hover))
        .on_click((_e, cx) => { this.at = i; this.open(cx); })
        .when(on, (el) => el.child(bar()))
        .child(image(icon(r.p, false, false)).size(16).flex_none())
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(h_flex().min_w(0).gap(8).items_center()
            .child(div().flex_shrink_0().max_w("60%").truncate().font_medium().child(baseName(r.p)))
            .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(dir))
            .when(!!r.line, (el) => el.child(div().flex_none().text_size(TYPE.meta).text_color(t.dim).child(`:${r.line}`))))
          .when(!!r.text, (el) => el.child(div().truncate().text_size(TYPE.mono).font_family(settings().font_family).text_color(t.muted).child(r.text))))
        .when(on, (el) => el.child(u.kbd("↵"))));
    });
    const empty = this.note ? u.state({ title: this.note })
      : this.mode === "text" ? (this.q.trim().length < 2 ? u.state({ icon: "search", title: "Search inside files", body: "Type 2 or more characters." }) : this.busy ? u.state({ kind: "loading", title: "Searching…" }) : u.state({ title: "No matches" }))
      : !this.files ? u.state({ kind: "loading", title: "Indexing files…" }) : u.state({ title: "No file matches" });
    const hint = (k, label) => h_flex().gap(6).items_center().child(u.kbd(k)).child(label);
    const recent = !this.q.trim() && this.mode === "files" && rows.some((r) => r.recent);
    return v_flex().id("qo").size_full().bg(t.surface).text_color(t.foreground).text_size(TYPE.title).rounded(RADIUS.card + 2).overflow_hidden()
      .on_key_down((e, cx) => {
        const k = e.keystroke;
        if (k === "escape") return this.close();
        if (k === "tab") return this.setMode(this.mode === "files" ? "text" : "files", cx);
        if (!rows.length) return;
        if (k === "down") this.at = (this.at + 1) % rows.length; else if (k === "up") this.at = (this.at + rows.length - 1) % rows.length; else return;
        cx.notify();
      })
      .child(h_flex().flex_none().h(52).pl(16).pr(10).gap(10).items_center()
        .child(svg("mods/quick-open/icons/search.svg").size(16).flex_none().text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_size(TYPE.tab).text_color(t.foreground))
        .child(modeLink("files", "Files", "Find a file by name")).child(modeLink("text", "Text", "Search inside files")))
      .child(div().flex_none().h(1).bg(line))
      .when(recent, (el) => el.child(u.section("Recent", { id: "qo-recent" }).px(16).mt(4)))
      .child(rows.length ? list : empty)
      .child(h_flex().flex_none().h(32).px(16).gap(16).items_center().bg(mix(t.surface, t.foreground, 0.03)).text_size(TYPE.meta).text_color(t.dim)
        .child(hint("↵", "open")).child(hint("↑↓", "move")).child(hint("⇥", this.mode === "files" ? "search text" : "find files")).child(hint("name:42", "go to line"))
        .child(div().flex_1()).child(div().max_w(220).truncate().child(tilde((this.root ?? this.w.cwd ?? "")))));
  }
}
