import { div, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { exec, readTextFile, writeTextFile, notify, settings, theme, run } from "herdr";
import { msg, baseName, openFile, dirtyFiles, icon } from "./common.js";
import { tilde, ui, palette, mix, listKeys, GT, TYPE, ROW, ICO, shx, localStore } from "./ui.js";

// ---- pure: project search (extras/self-check.mjs loads this slice) ----------------------------
export const LIMIT = { matches: 2000, files: 300, lines: 6000 };
const esc = (q) => q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The JS twin of what rg / git grep / grep look for: it counts, highlights and replaces. Throws on a bad pattern.
export function buildRegex(q, o) {
  const body = o.re ? q : esc(q);
  return new RegExp(o.word ? `(?<!\\w)(?:${body})(?!\\w)` : body, o.cs ? "gm" : "gim");
}

// tool: "rg" | "git" | "grep". Paths come back relative to the folder searched.
export function searchCmd(tool, q, o, glob) {
  const opt = (c, a) => (c ? [a] : []);
  if (tool === "rg") return ["rg", ["--json", "--no-config", o.cs ? "-s" : "-i", ...opt(o.word, "-w"), ...opt(!o.re, "-F"), "--max-filesize", "1M", ...(glob ? ["-g", glob] : []), "-e", q, "--", "."]];
  if (tool === "git") return ["git", ["-c", "core.quotepath=false", "grep", "-n", "-z", "-I", "--no-color", "--untracked", ...opt(!o.cs, "-i"), ...opt(o.word, "-w"), o.re ? "-E" : "-F", "-e", q, "--", glob || "."]];
  return ["grep", ["-rn", "--null", "-I", "--exclude-dir=.git", "--exclude-dir=node_modules", ...opt(!o.cs, "-i"), ...opt(o.word, "-w"), o.re ? "-E" : "-F", ...(glob ? [`--include=${glob}`] : []), "-e", q, "."]];
}

// Every non-empty match of `rx` in one line, as [start, end].
export function rangesIn(text, rx) {
  const out = [];
  rx.lastIndex = 0;
  for (let m = rx.exec(text); m && out.length < 200; m = rx.exec(text)) { if (!m[0].length) { rx.lastIndex++; continue; } out.push([m.index, m.index + m[0].length]); }
  return out;
}

// Tool output → [{ path, lines: [{ n, text, ranges }], count }], capped at LIMIT. Lines the JS pattern
// doesn't match (a regex dialect difference) are dropped, so counts equal what Replace all changes.
export function parseHits(tool, stdout, rx) {
  const files = new Map(); let matches = 0, capped = false;
  const raw = stdout.split("\n");
  if (raw.length >= LIMIT.lines) capped = true;
  for (const l of raw) {
    if (!l) continue;
    let path, n, text;
    if (tool === "rg") {
      if (!l.startsWith('{"type":"match"')) continue;
      try { const d = JSON.parse(l).data; path = d.path.text; n = d.line_number; text = d.lines.text; } catch { continue; }
      if (path == null || text == null) continue; // non-UTF-8 path or line
    } else {
      const z = l.indexOf("\0"), m = z > 0 ? /^(\d+)[\0:]([\s\S]*)$/.exec(l.slice(z + 1)) : null;
      if (!m) continue;
      path = l.slice(0, z); n = +m[1]; text = m[2];
    }
    path = path.replace(/^\.\//, ""); text = text.replace(/\r?\n$/, "");
    const ranges = rangesIn(text, rx);
    if (!ranges.length) continue;
    let f = files.get(path);
    if (!f) { if (files.size >= LIMIT.files) { capped = true; break; } f = { path, lines: [], count: 0 }; files.set(path, f); }
    f.lines.push({ n, text, ranges }); f.count += ranges.length; matches += ranges.length;
    if (matches >= LIMIT.matches) { capped = true; break; }
  }
  return { files: [...files.values()], matches, capped };
}

// Replaces every match in a whole file. With regex on, $1 / $& / $$ work like in the editor.
export function replaceIn(text, rx, rep, reMode) {
  const n = [...text.matchAll(rx)].length;
  return { n, out: n ? text.replace(rx, reMode ? rep : () => rep) : text };
}
// ---- end pure ----

// The Explorer's search mode: query + Aa / word / .* + include glob, results grouped per file,
// and Replace all with a confirm. Owned by the Explorer (`ex`), drawn in its panel.
export class FindPanel {
  constructor(ex) {
    this.ex = ex; this.o = { cs: false, word: false, re: false }; this.gen = 0;
    this.files = []; this.matches = 0; this.capped = false; this.error = null; this.busy = false; this.shut = new Set();
    this.confirm = false; this.report = null; this.replacing = false; this.tools = new Map();
    this.sel = null; this.list = VirtualListScrollHandle.new(); // keyboard selection in the results
    this.more = ex.store.getItem("ce.find.more") === "1"; // include glob + replace shown (VS Code's ▸ toggle)
    this.q = InputState.new({ placeholder: "Search in files" });
    this.glob = InputState.new({ placeholder: "Files to include, e.g. *.ts" });
    this.rep = InputState.new({ placeholder: "Replace with" });
    this.q.on("change", (_e, cx) => this.schedule(cx));
    this.q.on("submit", (_e, cx) => this.schedule(cx, 0));
    this.glob.on("change", (_e, cx) => this.schedule(cx));
  }

  focus(text) { if (text && !text.includes("\n")) this.q.set_value(text); this.q.focus(); }

  release() { this.q.release(); this.glob.release(); this.rep.release(); }

  // Debounced; a newer search makes older results stale (they are dropped when they land).
  schedule(cx, ms = 250) {
    const g = ++this.gen; this.report = null;
    cx.spawn(async (cx) => { if (ms) await new Promise((r) => cx.timer.after(ms, r)); if (g === this.gen) await this.search(g, cx); });
  }

  async toolFor(s) {
    const key = `${s.on}|${s.root}`;
    if (!this.tools.has(key)) {
      const rg = await shx(["-c", "command -v rg"], { on: s.on }).catch(() => null);
      if (s.top === undefined) await this.ex.loadStatus(s);
      this.tools.set(key, rg?.code === 0 && rg.stdout.trim() ? "rg" : s.top ? "git" : "grep");
    }
    return this.tools.get(key);
  }

  async search(g, cx) {
    const s = this.ex.s, q = this.q.value();
    this.error = null;
    if (!s || !q) { this.files = []; this.matches = 0; this.capped = false; this.busy = false; cx.notify(); return; }
    let rx;
    try { rx = buildRegex(q, this.o); } catch (e) { this.error = `Invalid regular expression: ${msg(e)}`; this.files = []; this.matches = 0; this.busy = false; cx.notify(); return; }
    this.busy = true; cx.notify();
    const tool = await this.toolFor(s), [cmd, args] = searchCmd(tool, q, this.o, this.glob.value().trim());
    // head stops the tool early on a huge result; its pipe closing ends rg/grep too
    const r = await shx(["-c", `"$@" | head -n ${LIMIT.lines}`, "_", cmd, ...args], { cwd: s.root, on: s.on, timeout: 30000 }).catch((e) => ({ code: 1, stdout: "", stderr: msg(e) }));
    if (g !== this.gen) return;
    const res = parseHits(tool, r.stdout, rx);
    this.files = res.files; this.matches = res.matches; this.capped = res.capped; this.busy = false; this.root = s.root; this.sel = null;
    if (!res.files.length && r.stderr.trim()) this.error = r.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300);
    cx.notify();
  }

  // Replace all, file by file: skips files with unsaved edits in a tab, binary or over 1 MiB, and files
  // that changed since they were read (writeTextFile compares and swaps).
  replaceAll(cx) {
    const s = this.ex.s, q = this.q.value(), rep = this.rep.value(), o = { ...this.o }, files = this.files.map((f) => `${this.root}/${f.path}`);
    if (!s || s.on || !q || !files.length || this.replacing) return;
    let rx; try { rx = buildRegex(q, o); } catch { return; }
    this.replacing = true; this.confirm = false; cx.notify();
    cx.spawn(async (cx) => {
      const rep0 = { files: 0, n: 0, unsaved: [], changed: [], unreadable: [] }, dirty = dirtyFiles();
      for (const abs of files) {
        if (dirty[abs]) { rep0.unsaved.push(abs); continue; }
        const text = await readTextFile(abs).catch(() => null);
        if (text == null || text.includes("\0")) { rep0.unreadable.push(abs); continue; }
        const { n, out } = replaceIn(text, rx, rep, o.re);
        if (!n || out === text) continue;
        try { await writeTextFile(abs, out, text); rep0.files++; rep0.n += n; } catch { rep0.changed.push(abs); }
      }
      this.replacing = false; this.report = rep0;
      notify({ title: `Replaced ${rep0.n} match${rep0.n === 1 ? "" : "es"} in ${rep0.files} file${rep0.files === 1 ? "" : "s"}`, body: this.skipped(rep0) || "Files open in tabs reload from disk.", level: rep0.unsaved.length + rep0.changed.length + rep0.unreadable.length ? "warning" : "info", timeout: 5000 });
      this.ex.reloadAll(s).catch(() => {});
      await this.search(++this.gen, cx);
      cx.notify();
    });
  }

  skipped(r) {
    const part = (list, why) => (list.length ? `${list.length} ${why}: ${list.slice(0, 3).map(baseName).join(", ")}${list.length > 3 ? "…" : ""}` : "");
    return [part(r.unsaved, "skipped (unsaved edits in a tab)"), part(r.changed, "skipped (changed meanwhile)"), part(r.unreadable, "skipped (binary, over 1 MiB or unreadable)")].filter(Boolean).join(" · ");
  }

  // A big main-area tab with this same search (query, switches, include glob).
  openBig() {
    const s = this.ex.s, q = this.q.value();
    if (!s) return;
    run("tab.new", { name: q ? `Search: ${q}` : "Search", mod: "code-editor", props: { search: { root: s.root, on: s.on ?? null, text: q, glob: this.glob.value(), o: { ...this.o } } } });
  }

  // The host (Explorer panel or SearchTab) sends its keys here while this view shows.
  onKey(e, cx) { return this.keys?.(e, cx) ?? false; }
  // from the query box (not the list) only ↑↓ Enter Esc steer the list; Home/End/←→ stay with the text
  onKeyFrom(e, cx, listFocused) { return listFocused || ["up", "down", "enter", "escape"].includes(e.keystroke) ? this.onKey(e, cx) : false; }

  render(t, u, root, header) {
    const s = this.ex.s, G = this.ex.big ? GT : u.G, mono = settings().font_family;
    // Aa / ab / .* switches: ghost buttons, raised while on
    const opt = (id, label, on, tip, key) => u.button(id, label, (cx) => { this.o[key] = !this.o[key]; this.schedule(cx, 0); }, { variant: "ghost", size: "sm", active: on, tip }).px(5).font_family(mono);
    const canReplace = !!this.matches && !this.busy && !this.error;
    const repTip = `Replace ${this.matches} match${this.matches === 1 ? "" : "es"} in ${this.files.length} file${this.files.length === 1 ? "" : "s"}. ${this.capped ? "Only the files listed are changed; every match in them is replaced. " : ""}Files with unsaved edits are skipped. Not undoable from here.`;
    // only the query shows; the chevron folds out the include glob and Replace (remembered)
    const glob = this.glob.value().trim();
    const more = u.iconButton("o-more", this.more ? "chevron-down" : "chevron-right", (cx) => { this.more = !this.more; this.ex.store.setItem("ce.find.more", this.more ? "1" : "0"); cx.notify(); },
      { tip: this.more ? "Hide include filter and replace" : glob ? `Include filter and replace (filtering: ${glob})` : "Include filter and replace", active: !this.more && !!glob });
    const fields = v_flex().flex_none().pl(G - 6).pr(G).pt(2).pb(8).gap(6)
      .child(h_flex().gap(2).items_center().child(more).child(div().flex_1().min_w(0).child(u.field(Input, this.q, { h: 30, trailing: [opt("o-cs", "Aa", this.o.cs, "Match case", "cs"), opt("o-w", "ab", this.o.word, "Whole word", "word"), opt("o-re", ".*", this.o.re, "Regular expression ($1 works in Replace)", "re")] }))))
      .when(!this.more && !!glob, (el) => el.child(h_flex().pl(26).gap(6).items_center().child(u.pill(`in ${glob}`, { id: "glob-pill", tip: "Include filter is on: open ▸ to change it" }))))
      .when(this.more, (el) => el.child(div().pl(26).child(u.field(Input, this.glob, { h: 28, icon: "filter" }))))
      .when(this.more && !s?.on, (el) => el.child(h_flex().pl(26).gap(6).items_center()
        .child(div().flex_1().min_w(0).child(u.field(Input, this.rep, { h: 28, icon: "replace" })))
        // writes files on disk and can't be undone here: one click arms, the second replaces
        .child(this.replacing || !canReplace
          ? u.button("rep-all", this.replacing ? "Replacing…" : "Replace all", () => {}, { size: "sm", loading: this.replacing, disabled: true })
          : u.confirm("rep-all", "Replace all", this.confirm, (v, cx) => { this.confirm = v; cx.notify(); }, (cx) => this.replaceAll(cx), { icon: "replace", tip: repTip }))));

    const q = this.q.value();
    const note = this.error ? null : this.busy ? "Searching…" : !q ? null
      : !this.files.length ? "No results." : `${this.matches} match${this.matches === 1 ? "" : "es"} in ${this.files.length} file${this.files.length === 1 ? "" : "s"}${this.capped ? ` · showing the first ${this.matches}; narrow the search` : ""}`;

    const rows = [];
    for (const f of this.files) {
      rows.push({ key: `f\0${f.path}`, f });
      if (!this.shut.has(f.path)) for (const l of f.lines) rows.push({ key: `l\0${f.path}\0${l.n}`, f, l });
    }
    if (this.sel != null && this.sel >= rows.length) this.sel = rows.length ? rows.length - 1 : null;
    const selKey = this.sel != null ? rows[this.sel]?.key : null;
    const byKey = new Map(rows.map((r) => [r.key, r])), mark = mix(t.surface, t.accent, 0.28);
    const line = (l) => {
      // keep the first match in view: cut long lines around it, drop leading indentation
      const lead = l.text.length - l.text.trimStart().length, from = Math.max(lead, (l.ranges[0]?.[0] ?? 0) - 40), text = l.text.slice(from, from + 220);
      const segs = []; let at = 0;
      for (const [a0, b0] of l.ranges) {
        const a = a0 - from, b = Math.min(b0 - from, text.length);
        if (a < at || a >= text.length) continue;
        if (a > at) segs.push(div().flex_none().child(text.slice(at, a)));
        segs.push(div().flex_none().rounded(3).bg(mark).text_color(t.foreground).font_medium().child(text.slice(a, b))); at = b;
      }
      // the tail after the last match shrinks first and ends in "…" instead of being cut mid-letter
      if (at < text.length) segs.push(div().flex_1().min_w(0).truncate().child(text.slice(at)));
      return h_flex().flex_1().min_w(0).overflow_hidden().whitespace_nowrap().text_color(t.muted).when(from > lead, (el) => el.child(div().flex_none().text_color(t.dim).child("…"))).children(segs);
    };
    const focused = !!this.ex.kb?.is_focused();
    const row = (r) => {
      const on = r.key === selKey;
      if (!r.l) {
        const open = !this.shut.has(r.f.path), slash = r.f.path.lastIndexOf("/");
        return u.sel(h_flex().id(r.key).h(ROW.dense).pl(G - 12).pr(G - 6).gap(6).items_center().cursor_pointer(), on, focused).when(!on, (el) => el.hover((x) => x.bg(t.hover)))
          .child(u.ico(open ? "chevron-down" : "chevron-right", ICO.inline).text_color(t.dim))
          .child(image(icon(r.f.path, false, false)).size(ICO.file).flex_none())
          .child(div().flex_none().max_w(this.ex.big ? 360 : 200).truncate().font_medium().child(r.f.path.slice(slash + 1)))
          .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(slash > 0 ? r.f.path.slice(0, slash) : ""))
          .child(u.count(r.f.count));
      }
      return u.sel(h_flex().id(r.key).h(ROW.dense).pl(G + 14).pr(G - 6).gap(8).items_center().cursor_pointer(), on, focused).when(!on, (el) => el.hover((x) => x.bg(t.hover))).text_size(TYPE.mono)
        .child(div().flex_none().w(30).text_right().text_size(TYPE.meta).text_color(t.dim).child(String(r.l.n)))
        .child(line(r.l));
    };
    // a file row folds / unfolds, a line row opens the file at the hit
    const act = (r, cx) => {
      if (!r.l) { if (this.shut.has(r.f.path)) this.shut.delete(r.f.path); else this.shut.add(r.f.path); cx.notify(); return; }
      openFile(s.root, s.on, `${this.root}/${r.f.path}`, r.l.n, undefined, r.l.ranges[0] ?? null);
    };
    this.keys = listKeys(this, rows.length, { onEnter: (i, cx) => rows[i] && act(rows[i], cx), onMove: (i) => i != null && this.list.scroll_to_item(i) });

    return root.child(header).child(u.progress(this.busy || this.replacing).mb(6)).child(fields)
      .when(!!this.error, (el) => el.child(u.banner("danger", this.error, [], { id: "find-err" })))
      .when(!!this.report, (el) => el.child(u.banner(this.skipped(this.report) ? "warning" : "success", `Replaced ${this.report.n} in ${this.report.files} file${this.report.files === 1 ? "" : "s"}. ${this.skipped(this.report)}`, [u.iconButton("rep-x", "close", (cx) => { this.report = null; cx.notify(); }, { tip: "Dismiss" })], { id: "find-rep" })))
      .when(!!note, (el) => el.child(div().flex_none().px(G).pb(6).text_size(TYPE.meta).text_color(t.dim).child(note)))
      .when(!q && !this.error, (el) => el.child(u.empty({ icon: "search", title: "Search the project", body: `Text or a regular expression, in every file of ${baseName(s?.root ?? "") || "this folder"}. .gitignore is respected. ↑↓ pick a result, Enter opens it.` })))
      .when(rows.length > 0, (el) => el.child(div().flex_1().min_h(0).relative()
        .child(v_virtual_list("find-rows", rows.length, ROW.dense, (i) => rows[i]?.key ?? String(i), (range) => rows.slice(range.start, range.end).map(row))
          .on_item_click((key, cx) => { const r = byKey.get(key); if (!r) return; this.sel = rows.indexOf(r); this.ex.kb?.focus(); act(r, cx); cx.notify(); })
          .track_scroll(this.list).absolute().inset_0())
        .child(Scrollbar.vertical("find-rows").absolute().inset_0())));
  }
}

// The same search as a big main-area tab ({ search: { root, on, text, glob, o } } in props; see FindPanel.openBig).
// It stands in for the Explorer FindPanel talks to: `s` (the folder), loadStatus, reloadAll.
export class SearchTab {
  init(cx, p) {
    const q = p.search ?? {};
    this.big = true; this.s = { root: q.root, on: q.on ?? null, top: undefined };
    this.kb = cx.focus_handle(); this.store = localStore(cx);
    this.findP = new FindPanel(this);
    Object.assign(this.findP.o, q.o ?? {});
    if (q.glob) this.findP.glob.set_value(q.glob);
    this.findP.focus(q.text); this.findP.schedule(cx, 0);
  }

  async loadStatus(s) {
    if (s.top !== undefined) return false;
    const g = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], { cwd: s.root, on: s.on }).catch(() => null);
    s.top = g?.code === 0 ? g.stdout.trim() : null;
    return false;
  }

  async reloadAll() { return false; } // no tree here; the Explorer's watcher picks the change up

  render(cx) {
    const t = palette(theme()), u = ui(t, (n) => `mods/code-editor/icons/${n}.svg`), short = tilde((this.s.root ?? ""));
    const root = v_flex().id("search-tab").track_focus(this.kb).size_full().relative().bg(t.background).text_color(t.foreground).text_size(TYPE.body)
      .on_key_down((e, cx) => this.findP.onKeyFrom(e, cx, this.kb.is_focused()));
    const header = u.header({ title: `Search in ${baseName(this.s.root ?? "") || "/"}`, subtitle: short, tip: this.s.root, id: "st-hdr" });
    return this.findP.render(t, u, root, header);
  }

  close() { this.findP.release(); this.kb.release(); }
}
