import { canTest, runTestsFor } from "./tests.js";
import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView, InputState, Input, Scrollbar, v_virtual_list, ScrollHandle, VirtualListScrollHandle } from "gpui-base";
import { readTextFile, writeTextFile, theme, settings, window, notify, shared, setShared, run, spaces, exec, appHome, watchFolder, nextCommand } from "herdr";
import { jsonRows } from "./json.js";
import { keepText, snapshot, listLocal, listGit, versionText, openHistoryDiff, ago, clock, isSecret, looksSecret, loadBlame, blameEntry } from "./history.js";
import { msg, baseName, icon, langOf, langName, indentOf, setOpen, setDirty, findOwnTab, openTabs, IMAGE, extOf, LABELS, revealInExplorer, searchInExplorer, askFile } from "./common.js";
import { symbolsOf, routeAt } from "./symbols.js";
import { buildRegex } from "./search.js";
import { tokens, langOf as syntaxOf } from "./syntax.js";
import { palette, codeColors, ui, mix, vivid, listKeys, splitState, GT, TYPE, ROW, RADIUS, ICO, shx, unix, isMac, openExternal as openExt, keyLabel, localStore } from "./ui.js";
const REPLACE_KEY = () => (isMac() ? keyLabel("cmd-alt-f") : keyLabel("ctrl-h")); // Ctrl+Alt is AltGr on Windows

// Read-only previews: office/rich documents as text (macOS textutil), PDFs as a page picture (Quick Look).
const DOC = new Set(["docx", "doc", "rtf", "rtfd", "odt", "wordml", "webarchive"]);
const PDF = new Set(["pdf"]);
const TABLE = { csv: ",", tsv: "\t" };
const BAR = 40; // toolbar / history header height: sm controls with breathing room
const PRUNE = 'find "$1" -mindepth 1 -maxdepth 1 -mmin +60 -exec rm -rf {} + 2>/dev/null; true'; // old preview pictures
const BIG = 256 * 1024; // above this: no soft wrap by default (wrapping long files is what makes them slow)

// Minimal RFC 4180 reader: quotes, doubled quotes, newlines inside quotes. First `max` rows only.
export function parseTable(text, sep, max = 20000) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length && rows.length < max; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"' && cell === "") q = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if ((cell || row.length) && rows.length < max) { row.push(cell); rows.push(row); }
  return rows;
}

// ---- pure: a line's syntax tokens cut at the matches (self-check loads this) ----------------
// toks: [[text, role]], hits: [[matchIndex, from, to]] in line columns, skip: columns left out in front.
export function markLine(toks, hits, skip = 0, max = 300) {
  const out = []; let pos = 0;
  for (const [text, role] of toks) {
    const end = pos + text.length;
    let at = Math.max(pos, skip);
    while (at < Math.min(end, skip + max)) {
      const hit = hits.find(([, a, b]) => at >= a && at < b), next = hit ? hit[2] : Math.min(end, ...hits.map(([, a]) => a).filter((a) => a > at));
      const to = Math.min(end, next, skip + max);
      out.push({ text: text.slice(at - pos, to - pos), role, hit: hit ? hit[0] : null }); at = to;
    }
    pos = end;
  }
  return out;
}
// ---- end pure ----

// One file in one Herdr tab: breadcrumb, editor with syntax highlighting, status bar. Markdown and SVG
// have a preview toggle, images open as pictures. Saving is compare-and-swap (writeTextFile gets the
// text we last read), so a file changed on disk meanwhile is never overwritten silently.
// Remote files open read-only. Nothing here renames or reorders the Herdr tab.
const ICON = (n) => `mods/code-editor/icons/${n}.svg`;

export class FileTab {
  init(cx, p) {
    this.store = localStore(cx); // before any await (see ui.js)
    this.path = p.file; this.root = p.root; this.on = p.on ?? null; this.name = baseName(p.file);
    this.paneId = p.pane; this.id = null; this.tries = 0; this.resolveTab();
    this.ext = extOf(this.name); this.lang = langOf(this.name);
    this.picture = IMAGE.has(this.ext) && this.ext !== "svg"; // opens as an image, never as text
    this.doc = DOC.has(this.ext); this.pdf = PDF.has(this.ext); this.sep = TABLE[this.ext] ?? null;
    this.json = this.ext === "json"; this.html = this.ext === "html" || this.ext === "htm";
    this.jOpen = new Set(); this.jShut = new Set(); this.jCache = null; this.htmlShot = null; this.imgShot = null;
    this.previewable = this.lang === "markdown" || this.ext === "svg" || !!this.sep || this.json || this.html;
    // Documents open rendered (HTML only on request: it is rendered by Quick Look); a link or search hit that names a line opens the source at that line.
    this.preview = (this.lang === "markdown" || !!this.sep || this.json) && !p.line && !/\/herdr-notes\/scratch\//.test(p.file);
    this.readonly = !!this.on || this.doc; this.partial = false; this.binary = false; this.table = null; this.find = null;
    this.state = null; this.saved = ""; this.dirty = false; this.wrap = !this.sep; this.lines = 1; this.indent = null;
    this.missing = false; this.diskChanged = false; this.conflict = false; this.error = null; this.loading = true;
    this.width = 900;
    this.auto = /\/herdr-notes\/scratch\//.test(this.path); // a Notes scratch pad: autosaved, no history or blame
    this.rawMode = false; this.gotoN = shared("code-editor.goto")?.[this.path]?.n ?? 0; this.conflicts = []; this.blameOn = this.store.getItem("ce.blame") === "1"; this.blame = null; this.blameLine = -1; this.cursor = -1;
    this.line0 = p.line ?? null; this.sel0 = p.sel ?? null; // a link or a search hit asked for this line
    // Explorer's "File history" / "Blame" (shared "code-editor.act"): a fresh one is for this new tab too
    const act = shared("code-editor.act"); this.actN = act?.n ?? 0;
    if (act?.path === this.path && Date.now() - act.n < 10000) this.actN = -1;
    this.outlineOpen = false; this.symbols = null;
    this.outIn = InputState.new({ placeholder: "Filter symbols" });
    this.outIn.on("change", (_e, cx) => cx.notify());
    this.outIn.on("submit", (_e, cx) => { const s = this.outlineList()[0]; if (s) this.jumpTo(s.line, cx); });
    this.histOn = false; this.hGit = this.store.getItem("ce.hist.git") !== "0"; this.hLocal = this.store.getItem("ce.hist.local") !== "0"; this.entries = []; this.histLoading = false; this.hot = null;
    this.hkb = cx.focus_handle(); this.hsel = { sel: null }; this.hsplit = splitState(this.store, "file-history", 300); this.hScroll = ScrollHandle.new(); // history list: keys, width, scroll
    this.kb = cx.focus_handle(); this.focusN = 0;
    this.boot(cx);
    this.keyN = shared("code-editor.key")?.n ?? 0;
    cx.timer.every(200, (cx) => { this.checkFocus(); this.checkKey(cx); });
    cx.spawn(async () => { for (;;) askFile(await nextCommand()); });
    cx.timer.every(2500, (cx) => this.poll(cx));
    // Local files: re-read only when the watcher says this file changed, instead of every 2.5 s.
    if (!this.on) cx.spawn(async (cx) => {
      const dir = this.path.slice(0, this.path.lastIndexOf("/")) || "/";
      for (let n = 0; n < 1e9 && !this.closed; n++) {
        try { this.watcher = watchFolder(dir); const changed = await this.watcher; if (changed?.some((p) => p === this.path || p === dir)) this.changedOnDisk = true; }
        catch { this.watchFailed = true; return; }
      }
    });
    cx.timer.every(1000, (cx) => { // one light beat: blame chip follows the cursor line, scratch pads save themselves
      this.tickBlame(cx);
      if (this.auto && this.dirty && !this.saving && !this.conflict) this.save(cx);
    });
  }

  // A keys.json command lands in any copy of this mod; only the file tab on screen acts on it.
  checkKey(cx) {
    const r = shared("code-editor.key");
    if (!r || r.n === this.keyN) return;
    this.keyN = r.n;
    const shown = spaces().find((s) => s.active)?.tabs?.find((t) => t.active)?.id;
    if (!this.state || (this.id && shown !== this.id)) return;
    if (r.command === "preview") { if (this.previewable) this.togglePreview(cx); return; }
    if (this.preview && !this.sep) this.preview = false;
    if (r.command === "outline") this.openOutline(cx); else this.openFind(cx, r.command === "replace-in-file");
  }

  // openFile asked for this tab: take the keyboard, so ⌘G and friends work without a click first.
  checkFocus() {
    const r = shared("code-editor.focus");
    if (!r || r.path !== this.path || r.n === this.focusN || this.loading) return;
    this.focusN = r.n;
    if (this.find || Date.now() - r.n > 10000) return;
    if (this.state && !this.preview && !(this.conflicts.length && !this.rawMode)) this.state.focus(); else this.kb.focus();
  }

  // Reads the file (or makes its preview); also the Retry of the "Can't open" state.
  boot(cx) {
    this.loading = true; this.error = null;
    cx.spawn(async (cx) => { if (this.pdf) await this.loadPdf(); else if (this.picture) await this.snapImage(); else await this.load(); if (this.html && !this.on && this.preview) await this.snapHtml(); this.loading = false; cx.notify(); if (this.line0) { this.goto(this.line0, this.sel0, cx); this.line0 = null; } if (this.histOn) { await this.loadHist(); cx.notify(); } });
  }

  async load() {
    let text = null;
    if (this.doc && !isMac()) this.error = "Reading this document needs macOS (textutil). Use “Open in app”.";
    else if (this.doc) {
      const r = await exec("textutil", ["-convert", "txt", "-stdout", this.path], { timeout: 20000 }).catch((e) => ({ code: 1, stderr: msg(e) }));
      if (r.code === 0) text = r.stdout; else this.error = `Can't read this document: ${(r.stderr || "textutil failed").trim()}`;
    } else {
      let err = null;
      try { text = await readTextFile(this.path, { on: this.on }); } catch (e) { err = msg(e); }
      if (text === null) { // over 1 MiB: show the first MiB read-only, unless it is binary
        const r = await unix("head", ["-c", "1048576", this.path], { on: this.on, timeout: 15000 }).catch(() => null);
        if (r?.code === 0 && r.stdout && !r.stdout.includes("\u0000")) { text = r.stdout.slice(0, r.stdout.lastIndexOf("\n") + 1) || r.stdout; this.partial = true; this.readonly = true; }
        else if (err && !/1 MiB|binary|UTF/i.test(err)) this.error = err;
      }
    }
    if (text === null) { this.error ??= "Can't open: missing or binary. Try “Open in app”."; return; }
    if (text.includes("\u0000")) { this.binary = true; this.readonly = true; } // saving binary as text could damage it
    if (text.length > BIG) this.wrap = false;
    if (this.sep) this.table = parseTable(text, this.sep);
    // tsconfig/.vscode JSON allow comments, and a cut-off big file won't parse: open those as source
    if (this.json && this.preview) try { JSON.parse(text); } catch { this.preview = false; }
    if (this.html && this.on) this.preview = false; // remote: no Quick Look snapshot
    const ind = indentOf(text); this.indent = ind;
    const lang = text.length > 4 * BIG ? "text" : this.lang; // highlighting a huge file costs more than it helps
    const o = { language: lang, value: text, readonly: this.readonly, font_family: settings().font_family, font_size: 14, tab_size: ind.size, hard_tabs: ind.tabs };
    // the same colours as every diff (codeColors); light themes get the palette's roles
    const cc = codeColors(palette(theme()));
    o.syntax = Object.fromEntries(Object.entries({ keyword: cc.kw, string: cc.str, comment: cc.com, function: cc.fn, type: cc.type, number: cc.num, constant: cc.num, boolean: cc.num, variable: cc.var, operator: cc.op, punctuation: cc.punct, "string.escape": cc.op }).filter(([, v]) => v));
    this.saved = text; this.lines = (text.match(/\n/g)?.length ?? 0) + 1; this.state = EditorState.new(o); this.state.set_soft_wrap(this.wrap);
    this.scan(text);
    this.state.on("change", (_e, cx) => {
      const v = this.state.value(), d = v !== this.saved;
      this.lines = (v.match(/\n/g)?.length ?? 0) + 1;
      const moved = this.scan(v);
      if (this.find) { this.scanFind(v); cx.notify(); }
      if (this.sep && this.preview) this.table = parseTable(v, this.sep);
      if (d !== this.dirty) { this.dirty = d; this.mark(); cx.notify(); } else if (moved || this.preview) cx.notify();
    });
  }

  // The editor does not report set_value as a change, so everything derived from the text is redone here.
  adopt(text) {
    this.lines = (text.match(/\n/g)?.length ?? 0) + 1; this.scan(text);
    if (this.sep) this.table = parseTable(text, this.sep);
  }

  // A PDF shows its first page as a picture made by Quick Look; the whole file opens in the default app.
  async loadPdf() {
    if (!isMac()) { this.error = "PDF preview needs macOS (Quick Look). Use “Open in app”."; return; }
    // image() only loads from the app's folder; a fresh folder each time, so an older same-named page never shows
    const rel = `cache/code-editor/ql/${Date.now()}`, dir = `${appHome()}/${rel}`;
    shx(["-c", PRUNE, "_", `${appHome()}/cache/code-editor/ql`]).catch(() => {});
    const r = await shx(["-c", 'mkdir -p "$1" && qlmanage -t -s 1400 -o "$1" "$2" >/dev/null 2>&1; [ -f "$1/$(basename "$2").png" ]', "_", dir, this.path], { timeout: 20000 }).catch(() => null);
    this.thumb = r?.code === 0 ? `${rel}/${this.name}.png` : null;
    if (!this.thumb) this.error = "No preview for this PDF. Use “Open in app”.";
  }

  openExternal() { openExt(this.path); }

  // HTML: Quick Look renders the saved file with WebKit (no scripts run). Re-rendered after each save.
  // shortcut: shows the file on disk, not unsaved edits, and only the first screen; "Open in browser" for the rest.
  // HTML is rendered (Quick Look) only once the user asks for the preview
  togglePreview(cx) {
    this.preview = !this.preview; cx.notify();
    if (this.preview && this.ext === "svg") cx.spawn(async (cx) => { await this.snapImage(); cx.notify(); });
    if (this.preview && this.html && !this.on) cx.spawn(async (cx) => { await this.snapHtml(); cx.notify(); });
  }

  // image() only loads from the app's folder, so a picture is copied there first (SVG: the saved version).
  async snapImage() {
    if (this.on) { this.imgShot = ""; return; }
    const rel = `cache/code-editor/img/${Date.now()}`, dir = `${appHome()}/${rel}`;
    shx(["-c", PRUNE, "_", `${appHome()}/cache/code-editor/img`]).catch(() => {});
    const r = await shx(["-c", 'mkdir -p "$1" && cp "$2" "$1/"', "_", dir, this.path], { timeout: 20000 }).catch(() => null);
    this.imgShot = r?.code === 0 ? `${rel}/${this.name}` : "";
  }

  async snapHtml() {
    if (!isMac()) { this.htmlShot = ""; return; } // shortcut: Quick Look is macOS only; elsewhere "Open in browser" shows it
    // image() only loads from the app's folder, so snapshots live there; a fresh folder each time avoids a stale cached image
    const rel = `cache/code-editor/html/${Date.now()}`, dir = `${appHome()}/${rel}`;
    shx(["-c", PRUNE, "_", `${appHome()}/cache/code-editor/html`]).catch(() => {});
    const r = await shx(["-c", 'mkdir -p "$1" && qlmanage -t -s 1600 -o "$1" "$2" >/dev/null 2>&1; [ -f "$1/$(basename "$2").png" ]', "_", dir, this.path], { timeout: 20000 }).catch(() => null);
    this.htmlShot = r?.code === 0 ? `${rel}/${this.name}.png` : "";
  }

  jsonView(t, ghost) {
    const text = this.state.value();
    if (this.jCache?.text !== text) { try { this.jCache = { text, v: JSON.parse(text) }; } catch (e) { this.jCache = { text, err: msg(e) }; } }
    const c = this.jCache;
    if (c.err) return v_flex().flex_1().min_h(0).p(24).gap(8).child(h_flex().gap(6).items_center().font_semibold().text_color(t.danger).child(ui(t, ICON).sev("error")).child("Not valid JSON")).child(div().text_size(TYPE.mono).text_color(t.muted).child(c.err))
      .child(div().text_size(TYPE.meta).text_color(t.dim).child(`Switch to Source (${keyLabel("cmd-shift-v")}) to fix it.`));
    const { rows, cut } = jsonRows(c.v, this.jOpen, this.jShut), mono = settings().font_family;
    const val = (v) => typeof v === "string" ? [t.success, JSON.stringify(v)] : typeof v === "number" ? [t.info, String(v)] : v === null ? [t.dim, "null"] : [t.ai, String(v)];
    const row = (r) => {
      const [color, text] = r.box ? [t.dim, r.open ? (r.arr ? "[" : "{") : `${r.arr ? "[" : "{"} ${r.n} ${r.arr ? (r.n === 1 ? "item" : "items") : (r.n === 1 ? "key" : "keys")} ${r.arr ? "]" : "}"}`] : val(r.v);
      return h_flex().id(`j-${r.path}`).h(ROW.dense).pl(GT + r.depth * 16).pr(GT).gap(6).items_center().when(r.box, (el) => el.cursor_pointer().hover((x) => x.bg(t.hover)))
        .child(div().w(ICO.inline).flex_none().text_color(t.dim).child(r.box ? svg(ICON(r.open ? "chevron-down" : "chevron-right")).size(ICO.inline) : ""))
        .when(r.key !== null, (el) => el.child(div().flex_none().max_w("40%").truncate().text_color(typeof r.key === "number" ? t.dim : t.foreground).child(typeof r.key === "number" ? String(r.key) : r.key)).child(div().flex_none().text_color(t.dim).child(":")))
        .child(div().flex_1().min_w(0).truncate().text_color(color).child(text));
    };
    const byPath = new Map(rows.map((r) => [r.path, r]));
    const flip = (r) => { if (r.open) { this.jOpen.delete(r.path); this.jShut.add(r.path); } else { this.jShut.delete(r.path); this.jOpen.add(r.path); } };
    return v_flex().flex_1().min_h(0)
      .child(h_flex().flex_none().h(ROW.big).px(GT).gap(12).items_center().text_size(TYPE.meta).text_color(t.dim)
        .child(div().flex_1().child(cut ? "Showing the first 4000 rows" : `${rows.length} rows shown`))
        .child(ghost("j-shut", "Collapse all", "collapse", (cx) => { this.jOpen.clear(); this.jShut = new Set(["$"]); cx.notify(); }, { tip: "Collapse everything" })))
      .child(div().flex_1().min_h(0).relative().font_family(mono).text_size(TYPE.mono)
        .child(v_virtual_list(`json-${this.path}`, rows.length, ROW.dense, (i) => rows[i]?.path ?? String(i), (range) => rows.slice(range.start, range.end).map(row))
          .on_item_click((key, cx) => { const r = byPath.get(key); if (r?.box) { flip(r); cx.notify(); } }).absolute().inset_0())
        .child(Scrollbar.vertical(`json-${this.path}`).absolute().inset_0()));
  }

  // ---- find & replace in file (⌘G / ⌥⌘F): Enter next, ⇧Enter previous, Esc closes ------------
  // Aa: match case, .*: regular expression. Replace all is one undo step (⌘Z brings it back).
  openFind(cx, replace = false) {
    if (!this.state) return;
    if (!this.find) {
      const input = InputState.new({ placeholder: "Find in file" }), rep = InputState.new({ placeholder: "Replace with" });
      input.on("change", (_e, cx) => this.findNext(0, cx));
      input.on("submit", (e, cx) => this.findNext(e?.shift ? -1 : 1, cx));
      rep.on("submit", (e, cx) => (e?.secondary ? this.replaceAll(cx) : this.replaceOne(cx)));
      const sel = this.state.selected_range(), picked = this.state.value().slice(sel.start, sel.end);
      this.find = { input, rep, hit: 0, ms: [], lines: [], at: sel.start, list: VirtualListScrollHandle.new(), replace: false, cs: false, word: false, re: false, bad: false };
      if (picked && !picked.includes("\n")) { input.set_value(picked); this.findNext(0, cx); }
    }
    if (replace && !this.readonly) this.find.replace = true;
    (replace && this.find.replace ? this.find.rep : this.find.input).focus(); cx.notify();
  }

  closeFind(cx) {
    const f = this.find, m = f?.ms[f.hit - 1], line = f?.lines[f.hit - 1];
    f?.input.release(); f?.rep.release(); this.find = null;
    // back in the editor at the match that was on screen
    if (m) this.goto(line, [m[0] - f.starts[line - 1], m[1] - f.starts[line - 1]], cx); else this.state?.focus();
    cx.notify();
  }

  // The find box as a global regex (same rules as project search), or null when empty or bad.
  findRx() {
    const f = this.find, q = f.input.value();
    f.bad = false;
    if (!q) return null;
    try { return buildRegex(q, f); } catch { f.bad = true; return null; }
  }

  // Every match as [start, end] in f.ms, and the line number of each in f.lines.
  scanFind(text) {
    const f = this.find, rx = this.findRx(), ms = [], lines = [];
    let line = 1, nl = text.indexOf("\n");
    for (let m = rx?.exec(text); m && ms.length < 9999; m = rx.exec(text)) {
      if (!m[0].length) { rx.lastIndex++; continue; } // an empty match (e.g. ^) would loop forever
      while (nl >= 0 && nl < m.index) { line++; nl = text.indexOf("\n", nl + 1); }
      ms.push([m.index, m.index + m[0].length]); lines.push(line);
    }
    f.ms = ms; f.lines = lines; f.hit = Math.min(f.hit, ms.length);
    f.rows = text.split("\n"); f.starts = [0];
    for (const r of f.rows) f.starts.push(f.starts[f.starts.length - 1] + r.length + 1);
    f.byLine = new Map();
    lines.forEach((n, k) => { if (!f.byLine.has(n)) f.byLine.set(n, []); f.byLine.get(n).push(k); });
  }

  findNext(dir, cx) {
    const f = this.find;
    if (!f) return;
    this.scanFind(this.state.value());
    const ms = f.ms, cursor = this.state.selected_range().start;
    if (!ms.length) { f.hit = 0; cx.notify(); return; }
    // still on the current match: step past it; the cursor was moved: start from there
    const moved = cursor !== f.at, from = cursor;
    let k = dir < 0 ? ms.findLastIndex(([a]) => a < from) : ms.findIndex(([a]) => (dir === 0 || moved ? a >= from : a > from));
    if (k < 0) k = dir < 0 ? ms.length - 1 : 0; // wrap around
    this.showMatch(k, cx);
  }

  // Selects match `k` and centres its line in the find view.
  showMatch(k, cx) {
    const f = this.find, [a, b] = f.ms[k];
    f.hit = k + 1; f.at = a;
    f.list.scroll_to_item(f.lines[k] - 1, "center");
    this.state.set_selected_range({ start: a, end: b });
    cx.notify();
  }

  // While searching, the file is drawn here with every match marked (the editor can't paint highlights).
  // Click a line, or close find, to go back to editing there.
  // shortcut: long lines are cut, not wrapped, and a match past the line's end of a multi-line pattern is not marked.
  findView(t) {
    const f = this.find, cc = codeColors(palette(theme())), lang = syntaxOf(this.path), mono = settings().font_family;
    const mark = mix(t.background, t.warning, 0.28), strong = mix(t.background, t.warning, 0.6), tab = " ".repeat(this.indent?.size ?? 2);
    const digits = String(f.rows.length).length;
    const row = (i) => {
      const raw = (f.rows[i] ?? "").replace(/\r$/, ""), start = f.starts[i];
      const hits = (f.byLine.get(i + 1) ?? []).map((k) => [k, f.ms[k][0] - start, Math.min(raw.length, f.ms[k][1] - start)]);
      const cur = hits.find((h) => h[0] === f.hit - 1), skip = cur && cur[1] > 80 ? cur[1] - 40 : 0;
      const spans = markLine(lang ? tokens(lang, raw) : [[raw, null]], hits, skip).map((p) => div().flex_none()
        .when(!!cc[p.role], (el) => el.text_color(cc[p.role]))
        .when(p.hit !== null, (el) => el.rounded(2).bg(p.hit === f.hit - 1 ? strong : mark))
        .child(p.text.replaceAll("\t", tab)));
      return h_flex().id(String(i)).h(28).items_center().cursor_pointer().when(!!cur, (el) => el.bg(mix(t.background, t.foreground, 0.06)))
        .child(div().flex_none().w(digits * 9 + 28).pr(20).text_right().text_color(cur ? t.foreground : t.dim).child(String(i + 1)))
        .child(h_flex().flex_1().min_w(0).overflow_hidden().whitespace_nowrap().when(skip > 0, (el) => el.child(div().flex_none().text_color(t.dim).child("…"))).children(spans));
    };
    return div().flex_1().min_h(0).relative().overflow_hidden().pl(12).pt(6).font_family(mono).text_size(14)
      .child(v_virtual_list(`find-view-${this.path}`, f.rows.length, 28, (i) => String(i), (range) => Array.from({ length: range.end - range.start }, (_, k) => row(range.start + k)))
        .on_item_click((key, cx) => this.editAt(+key, cx)).track_scroll(f.list).absolute().inset_0())
      .child(Scrollbar.vertical(`find-view-${this.path}`).absolute().inset_0());
  }

  // Leave find with the cursor on line `i` (0-based), on its first match when it has one.
  editAt(i, cx) {
    const k = this.find.byLine.get(i + 1)?.[0];
    if (k !== undefined) this.find.hit = k + 1; else { this.find.hit = 0; }
    this.closeFind(cx);
    if (k === undefined) this.goto(i + 1, null, cx);
  }

  // The replacement for one match: with .* on, $1 etc. refer to the groups.
  // Matched in place (sticky at `a`), so lookarounds, \b and ^/$ see the text around the match.
  replacement(text, a, b) {
    const f = this.find, r = f.rep.value();
    if (!f.re) return r;
    try { const rx = new RegExp(this.findRx().source, f.cs ? "my" : "imy"); rx.lastIndex = a; const out = text.replace(rx, r); return out.slice(a, out.length - (text.length - b)); } catch { return r; }
  }

  replaceOne(cx) {
    const f = this.find;
    if (!f || this.readonly) return;
    const text = this.state.value(), sel = this.state.selected_range();
    this.scanFind(text);
    const hit = f.ms.find(([a, b]) => a === sel.start && b === sel.end);
    // the caret goes after the new text, so "a" → "aa" never matches its own result
    if (hit) { const rep = this.replacement(text, hit[0], hit[1]); this.state.replace(rep); this.state.set_selected_range({ start: hit[0] + rep.length, end: hit[0] + rep.length }); f.at = hit[0] + rep.length; }
    this.findNext(hit ? 0 : 1, cx);
  }

  replaceAll(cx) {
    const f = this.find;
    if (!f || this.readonly) return;
    const text = this.state.value(); this.scanFind(text);
    const ms = f.ms;
    let out = "", at = 0, n = ms.length;
    if (f.re) {
      // one native pass: $1 groups work and zero-length patterns (^ to prefix every line) count too
      const rx = this.findRx(); if (!rx) return;
      n = 0; const r = f.rep.value();
      out = text.replace(rx, (...m) => { n++; const groups = m.slice(1, typeof m[m.length - 1] === "object" ? -3 : -2); return r.replace(/\$(\d{1,2}|&|\$)/g, (_, g) => g === "$" ? "$" : g === "&" ? m[0] : groups[+g - 1] ?? ""); });
    } else { for (const [a, b] of ms) { out += text.slice(at, a) + f.rep.value(); at = b; } out += text.slice(at); }
    if (!n || out === text) return;
    this.state.set_selected_range({ start: 0, end: text.length });
    this.state.replace(out); // one undo step
    this.state.set_selected_range({ start: 0, end: 0 });
    notify({ title: `Replaced ${n} match${n > 1 ? "es" : ""}`, body: `${keyLabel("cmd-z")} undoes it`, level: "info", timeout: 2000 });
    this.scanFind(out); f.hit = 0; cx.notify();
  }

  // ---- go to a line, merge conflicts, blame -------------------------------------------------
  // ASSUMPTION: the editor's ranges count characters like JS does (exact for ASCII text).
  goto(line, sel = null, cx = null) {
    if (!this.state) return;
    const text = this.state.value(), lineAt = (from, n) => { let o = from; for (let i = 0; i < n; i++) { const k = text.indexOf("\n", o); if (k < 0) break; o = k + 1; } return o; };
    const off = lineAt(0, line - 1);
    const eol = text.indexOf("\n", off) < 0 ? text.length : text.indexOf("\n", off);
    const [a, b] = sel ? [Math.min(off + sel[0], eol), Math.min(off + sel[1], eol)] : [off, off];
    // The editor scrolls only as far as it must, so a line below the view would land at its bottom.
    // Show a line far below first, then the target: the editor scrolls back up and the target sits at the top.
    // shortcut: assumes the view shows under 100 lines, and that 60 ms covers one layout; a scroll API would replace both.
    if (cx) { const far = lineAt(off, 100); this.state.set_selected_range({ start: far, end: far }); cx.timer.after(60, () => this.state?.set_selected_range({ start: a, end: b })); }
    else this.state.set_selected_range({ start: a, end: b });
    this.state.focus();
  }

  // Finds `<<<<<<<` blocks and keeps what the resolver view shows (a few lines of context + both sides).
  // True when how many there are changed. Costs one includes() when the file has none.
  scan(text) {
    const before = this.conflicts.length;
    this.conflicts = [];
    if (text.includes("<<<<<<<")) {
      const re = /^<<<<<<<([^\n]*)\n([\s\S]*?)(?:^\|\|\|\|\|\|\|[^\n]*\n[\s\S]*?)?^=======\r?\n([\s\S]*?)^>>>>>>>([^\n]*)(?:\n|$)/gm;
      const lines = text.split("\n");
      let m;
      while ((m = re.exec(text)) && this.conflicts.length < 200) {
        const line = text.slice(0, m.index).split("\n").length, n = (m[0].match(/\n/g)?.length ?? 0) + (m[0].endsWith("\n") ? 0 : 1), end = line + n - 1;
        const rows = (from, to) => lines.slice(Math.max(0, from - 1), to).map((x, i) => ({ n: Math.max(0, from - 1) + i + 1, text: x }));
        this.conflicts.push({
          at: m.index, end: m.index + m[0].length, cur: m[2], inc: m[3], line, endLine: end,
          curLabel: m[1].trim() || "current", incLabel: m[4].trim() || "incoming",
          before: rows(line - 3, line - 1), after: rows(end + 1, end + 3),
          curRows: m[2].replace(/\n$/, "").split("\n"), incRows: m[3].replace(/\n$/, "").split("\n"),
        });
      }
    }
    return before !== this.conflicts.length;
  }

  // Replaces conflict `i` (or, with i = null, every one) with our side, theirs, or both.
  resolve(mode, i, cx) {
    if (!this.state || !this.conflicts.length) return;
    let text = this.state.value();
    const pick = (c) => (mode === "current" ? c.cur : mode === "incoming" ? c.inc : c.cur + c.inc);
    const todo = i == null ? [...this.conflicts].reverse() : [this.conflicts[i]]; // back to front keeps earlier offsets valid
    for (const c of todo) if (c && text.slice(c.at, c.at + 7) === "<<<<<<<") text = text.slice(0, c.at) + pick(c) + text.slice(c.end);
    this.state.set_value(text);
    this.dirty = text !== this.saved; this.mark(); this.adopt(text);
    cx.notify();
  }

  // The resolver: like VS Code's inline conflicts. Each block has its actions above it, "Current Change"
  // in green and "Incoming Change" in blue; only a few lines around each conflict are drawn.
  conflictView(t, ghost, u) {
    const n = this.conflicts.length, mono = settings().font_family;
    const fold = (x) => x.replace(/(\S{60})(?=\S)/g, "$1\u200b");
    const NUM = 52, MARK = ICO.ui, GUT = NUM + MARK; // line-number column + marker column: headers line up after both
    const line = (num, text, bg, mark) => h_flex().items_start().min_h(20).bg(bg)
      .child(div().flex_none().w(NUM).pr(10).text_right().text_color(t.dim).child(num == null ? "" : String(num)))
      .child(div().flex_none().w(MARK).text_color(t.dim).child(mark ?? ""))
      .child(div().flex_1().min_w(0).whitespace_normal().font_family(mono).text_color(t.foreground).child(text === "" ? " " : fold(text.replaceAll("\t", "    "))));
    const link = (id, label, tip, onClick) => u.link(id, label, (cx) => onClick(cx), { tip });
    // current = success, incoming = accent: vivid palette roles, washed light behind the text
    const green = mix(t.background, t.success, 0.1), greenHead = mix(t.background, t.success, 0.2), blue = mix(t.background, t.accent, 0.1), blueHead = mix(t.background, t.accent, 0.2);
    const blocks = [];
    this.conflicts.forEach((c, i) => {
      const start = c.line + 1;
      blocks.push(v_flex().flex_none().mb(14)
        .when(i > 0 || c.line > 4, (el) => el.child(div().pl(GUT).py(4).text_size(TYPE.meta).text_color(t.dim).child("⋯")))
        .children(c.before.map((r) => line(r.n, r.text, t.background)))
        .child(h_flex().h(ROW.dense).pl(GUT).gap(16).items_center().bg(t.background)
          .child(link(`cf-cur-${i}`, "Accept Current Change", "Keep your side (green) and drop the incoming one", (cx) => this.resolve("current", i, cx)))
          .child(link(`cf-inc-${i}`, "Accept Incoming Change", "Keep the incoming side (blue) and drop yours", (cx) => this.resolve("incoming", i, cx)))
          .child(link(`cf-both-${i}`, "Accept Both Changes", "Keep both sides, current first", (cx) => this.resolve("both", i, cx))))
        .child(h_flex().items_center().h(ROW.dense).bg(greenHead).pl(GUT).gap(8).text_size(TYPE.meta).font_semibold().text_color(t.foreground)
          .child(`Current Change (${c.curLabel})`))
        .children(c.curRows.map((x, k) => line(start + k, x, green)))
        .child(h_flex().items_center().h(ROW.dense).bg(blueHead).pl(GUT).gap(8).text_size(TYPE.meta).font_semibold().text_color(t.foreground)
          .child(`Incoming Change (${c.incLabel})`))
        .children(c.incRows.map((x, k) => line(start + c.curRows.length + 1 + k, x, blue)))
        .children(c.after.map((r) => line(r.n, r.text, t.background))));
    });
    return v_flex().flex_1().min_h(0).min_w(0)
      .child(h_flex().flex_none().px(GT).py(8).gap(8).items_center().flex_wrap().bg(mix(t.background, t.warning, 0.08)).border_b(1).border_color(u.line)
        .child(u.sev("warning")).child(div().flex_1().min_w(0).text_color(t.warning).whitespace_normal().child(`${n} merge conflict${n > 1 ? "s" : ""}: choose a side for each, then Save and stage the file in Git.`))
        .child(ghost("cf-all-cur", "All current", "check", (cx) => this.resolve("current", null, cx), { tip: "Resolve every conflict by keeping your side" }))
        .child(ghost("cf-all-inc", "All incoming", "check", (cx) => this.resolve("incoming", null, cx), { tip: "Resolve every conflict by keeping the incoming side" }))
        .child(ghost("cf-raw", "Edit as text", "code", (cx) => { this.rawMode = true; cx.notify(); }, { tip: "Show the whole file with its <<<<<<< markers and edit by hand" })))
      .child(v_flex().id("cf-list").flex_1().min_h(0).overflow_y_scrollbar().pt(8).pb(24).bg(t.background).text_size(TYPE.mono).children(blocks));
  }

  async toggleBlame(cx) {
    this.blameOn = !this.blameOn;
    this.store.setItem("ce.blame", this.blameOn ? "1" : "0");
    if (this.blameOn && this.blame === null && !this.blameBusy) await this.toggleBlameLoad(cx);
    cx.notify();
  }

  // Which line the caret is on, only while Blame is on (a ~600 ms tick that does nothing otherwise).
  tickBlame(cx) {
    if (!this.blameOn || !this.state || this.dirty) return;
    if (this.blame === null && !this.blameBusy) { this.toggleBlameLoad(cx); return; }
    const off = this.state.selected_range().start, text = this.state.value();
    let line = 0, i = -1;
    while ((i = text.indexOf("\n", i + 1)) >= 0 && i < off) line++;
    if (line !== this.blameLine) { this.blameLine = line; cx.notify(); }
  }

  async toggleBlameLoad(cx) { // loads blame once per open file (reload on Reload/Save)
    this.blameBusy = true;
    this.blame = (await loadBlame(this.path, this.on).catch(() => null)) ?? false;
    this.blameBusy = false; cx.notify();
  }

  checkAct(cx) {
    const a = shared("code-editor.act");
    if (!a || a.path !== this.path || (a.n === this.actN && this.actN !== -1)) return;
    this.actN = a.n;
    if (a.act === "hist" && !this.histOn) this.toggleHist(cx);
    if (a.act === "blame" && !this.blameOn) { if (this.preview && !this.sep) this.preview = false; this.toggleBlame(cx); }
  }

  // ---- outline: symbols by regex (symbols.js), filtered, click jumps to the line ----------------
  openOutline(cx) {
    if (!this.state || this.partial) return;
    this.outlineOpen = true; this.outIn.set_value(""); this.outIn.focus(); cx.notify();
  }

  outlineList() {
    const text = this.state?.value() ?? "";
    if (this.symText !== text) { this.symText = text; this.symbols = symbolsOf(text, this.lang); }
    const q = this.outIn.value().trim().toLowerCase();
    return q ? this.symbols.filter((s) => s.name.toLowerCase().includes(q)) : this.symbols;
  }

  jumpTo(line, cx) {
    this.outlineOpen = false;
    if (this.preview && !this.sep) this.preview = false;
    this.goto(line, null, cx); cx.notify();
  }

  outlinePanel(t, u) {
    const list = this.outlineList(), shown = list.slice(0, 300);
    // kinds are told apart by their icon (icons/sym-*.svg); colour is a palette role, never yellow (= modified)
    const KIND = { function: t.info, method: t.info, class: t.accent, type: t.accent, variable: t.ai, constant: t.ai, heading: t.dim };
    return u.float(v_flex().w(360).max_h(440)).overflow_hidden()
      .child(div().flex_none().p(8).child(u.field(Input, this.outIn, { h: 28 })))
      .child(v_flex().id("outline-list").flex_1().min_h(0).max_h(380).overflow_y_scrollbar().pb(6)
        .children(shown.map((s, i) => h_flex().id(`sym-${i}`).h(ROW.list).pl(10 + s.depth * 14).pr(10).mx(4).rounded(RADIUS.control).gap(8).items_center().cursor_pointer().hover((x) => x.bg(t.hover))
          .on_click((_e, cx) => this.jumpTo(s.line, cx))
          .child(u.ico(`sym-${KIND[s.kind] ? s.kind : "function"}`, ICO.ui).text_color(KIND[s.kind] ?? KIND.function))
          .child(div().flex_1().min_w(0).truncate().text_size(TYPE.body).child(s.name))
          .child(div().flex_none().text_size(TYPE.meta).text_color(t.dim).child(String(s.line)))))
        .when(!list.length, (el) => el.child(div().px(12).py(8).text_size(TYPE.meta).text_color(t.dim).child(this.symbols?.length ? "No symbol matches." : "No symbols found in this file.")))
        .when(list.length > shown.length, (el) => el.child(div().px(12).py(8).text_size(TYPE.meta).text_color(t.dim).child(`Showing 300 of ${list.length}. Type to filter.`))));
  }

  // Never touches the tab itself (name, order): the explorer only reads this flag.
  mark() { setDirty(this.path, this.dirty); }

  // Finds which Herdr tab this file lives in, for "already open" and for closing after a delete/move.
  resolveTab() {
    if (this.id || this.tries++ > 8) return;
    this.id = findOwnTab("code-editor", this.paneId, this.name, Object.values(openTabs()));
    if (this.id) setOpen(this.path, this.id);
  }

  poll(cx) {
    this.resolveTab();
    const g = shared("code-editor.goto")?.[this.path];
    if (g && g.n !== this.gotoN) { this.gotoN = g.n; this.goto(g.line, g.sel, cx); }
    if (!this.state || this.doc || this.partial || window()?.active === false) return;
    // not the tab on screen: keep the "changed" flag and check when you come back
    if (this.id && spaces().find((s) => s.active)?.tabs?.find((t) => t.active)?.id !== this.id) return;
    if (!this.on && !this.watchFailed) { if (!this.changedOnDisk && !this.missing) return; this.changedOnDisk = false; }
    cx.spawn(async (cx) => {
      try {
        const disk = await readTextFile(this.path, { on: this.on });
        let changed = false;
        if (disk === null) { changed = !this.missing; this.missing = true; }
        else {
          if (this.missing) { this.missing = false; changed = true; }
          if (disk !== this.saved) {
            if (!this.dirty) { this.saved = disk; this.state.set_value(disk); this.diskChanged = false; this.adopt(disk); }
            else this.diskChanged = true;
            changed = true;
          }
        }
        if (changed) cx.notify();
      } catch {}
    });
  }

  save(cx, force = false) {
    if (!this.state || this.readonly || this.saving) return;
    this.saving = true;
    cx.spawn(async (cx) => {
      const text = this.state.value();
      try {
        if (!this.snapped && !this.on && !this.auto && !this.missing) { this.snapped = true; await snapshot(this.path); } // baseline for local history, taken lazily
        const expected = this.missing ? null : force ? await readTextFile(this.path) : this.saved;
        await writeTextFile(this.path, text, expected);
        this.savedAt = Date.now(); this.blame = null; this.saved = text; this.dirty = this.state.value() !== text; // typed during the save: still unsaved
        this.diskChanged = false; this.conflict = false; this.missing = false; this.error = null;
        this.mark();
        if (!this.on && !this.auto) { await snapshot(this.path); if (this.histOn) await this.loadHist(); }
        if (this.html && this.preview) { cx.notify(); await this.snapHtml(); }
      } catch (e) { this.conflict = true; this.error = `Not saved: ${msg(e)}`; }
      this.saving = false; cx.notify();
    });
  }

  reload(cx) {
    cx.spawn(async (cx) => {
      try {
        const disk = await readTextFile(this.path, { on: this.on });
        if (disk !== null) {
          this.saved = disk; this.state.set_value(disk); this.dirty = false; this.diskChanged = false; this.conflict = false; this.missing = false; this.error = null; this.mark(); this.adopt(disk);
        }
      } catch (e) { this.error = msg(e); }
      cx.notify();
    });
  }

  // ---- history (git commits + local saves) -----------------------------
  async loadHist() {
    this.histLoading = true;
    try {
      const [g, l] = await Promise.all([this.hGit ? listGit(this.path, this.on) : [], this.hLocal && !this.on ? listLocal(this.path) : []]);
      this.entries = [...g, ...l].sort((a, b) => b.t - a.t);
    } catch (e) { this.entries = []; }
    this.histLoading = false;
  }

  toggleHist(cx) {
    this.histOn = !this.histOn;
    if (this.histOn) cx.spawn(async (cx) => { await this.loadHist(); cx.notify(); });
    cx.notify();
  }

  setSource(which, cx) {
    if (which === "git") this.hGit = !this.hGit; else this.hLocal = !this.hLocal;
    this.store.setItem("ce.hist.git", this.hGit ? "1" : "0"); this.store.setItem("ce.hist.local", this.hLocal ? "1" : "0");
    cx.spawn(async (cx) => { await this.loadHist(); cx.notify(); });
    cx.notify();
  }

  // Puts an old version into the editor (unsaved, so you can still look at it or undo).
  restore(e, cx) {
    if (!this.state || this.readonly) return;
    cx.spawn(async (cx) => {
      const text = await versionText(e, this.path, this.on, readTextFile).catch(() => null);
      if (text == null) this.error = "Could not read that version";
      else { this.state.set_value(text); this.error = null; this.dirty = text !== this.saved; this.mark(); this.adopt(text); }
      cx.notify();
    });
  }

  copy(text, cx) { cx.write_to_clipboard(text); notify({ title: "Copied", body: text, level: "info", timeout: 1500 }); }

  async close() {
    this.closed = true; this.watcher?.cancel?.();
    if (this.auto && this.dirty && this.state) await writeTextFile(this.path, this.state.value(), this.saved).catch(() => {}); // last words of a scratch pad
    else if (this.dirty && this.state && !this.readonly && !this.on) {
      // Herdr can't hold a closing tab open, so unsaved edits go to local history instead of vanishing
      const kept = await keepText(this.path, this.state.value(), writeTextFile).catch(() => false);
      notify(kept ? { title: `Unsaved edits to ${this.name} kept`, body: "Reopen the file → ⋯ → History to get them back.", level: "warning", timeout: 8000 }
        : { title: `Unsaved edits to ${this.name} were discarded`, body: "Files that look secret (by name or content) are never copied to history.", level: "warning", timeout: 8000 });
    }
    setOpen(this.path, undefined); setDirty(this.path, false);
    this.find?.input.release();
    this.outIn?.release();
    this.state?.release();
    this.kb.release(); this.hkb.release(); this.hScroll.release();
  }

  render(cx) {
    // a jump asked for this file (search hit, link): act now that the tab shows, not at the next 2.5 s poll
    const g = this.state && shared("code-editor.goto")?.[this.path];
    if (g && g.n !== this.gotoN) { this.gotoN = g.n; this.goto(g.line, g.sel, cx); }
    const t = palette(theme()), u = ui(t, ICON);
    const root = v_flex().id("file-tab").track_focus(this.kb).size_full().relative().bg(t.background).text_color(t.foreground).text_size(TYPE.body)
      .on_size_change((z, cx) => { if (Math.abs(z.width - this.width) > 40) { this.width = z.width; cx.notify(); } })
      .on_key_down((e, cx) => {
        const k = e.keystroke;
        if (k === "cmd-s" || k === "ctrl-s") { this.save(cx); cx.stop_propagation(); }
        else if (k === "cmd-g" || k === "ctrl-g") { if (this.preview && !this.sep) { this.preview = false; } this.openFind(cx); cx.stop_propagation(); }
        else if (k === "alt-cmd-f" || k === "cmd-alt-f" || k === "ctrl-h") { if (this.preview && !this.sep) { this.preview = false; } this.openFind(cx, true); cx.stop_propagation(); }
        else if (k === "escape" && this.find) { this.closeFind(cx); cx.stop_propagation(); }
        else if ((k === "cmd-shift-v" || k === "ctrl-shift-v") && this.previewable) { this.togglePreview(cx); cx.stop_propagation(); }
        else if (k === "cmd-shift-f" || k === "ctrl-shift-f") { const sel = this.state?.selected_range(), v = sel ? this.state.value().slice(sel.start, sel.end) : ""; searchInExplorer(v.includes("\n") ? "" : v); cx.stop_propagation(); }
        else if ((k === "alt-cmd-o" || k === "cmd-alt-o" || k === "ctrl-alt-o") && this.state) { this.openOutline(cx); cx.stop_propagation(); }
      });
    this.checkAct(cx);
    if (this.loading) return root.child(u.state({ kind: "loading", title: "Opening…" }));
    if (!this.state && !this.picture && !this.thumb) return root.child(u.empty({ title: "Can't open this file", body: this.error ?? "It may be missing or binary.",
      cta: h_flex().gap(8).child(u.button("err-retry", "Retry", (cx) => { this.boot(cx); cx.notify(); }, { size: "sm", icon: "refresh" }))
        .child(u.button("ext-err", "Open in app", () => this.openExternal(), { size: "sm", icon: "external" })) }));

    // Toolbar buttons: the shared ghost / primary button; narrow tabs show icons only (the tooltip still names them).
    const compact = this.width < 760;
    const ghost = (id, label, iconName, onClick, { primary = false, disabled = false, active = false, tip, keep = false } = {}) => {
      const short = compact && !keep;
      return u.button(id, short ? null : label, (cx) => onClick(cx), { variant: primary ? "primary" : "ghost", size: "sm", icon: iconName, disabled, active, tip: tip ? (short ? `${label}: ${tip}` : tip) : short ? label : undefined });
    };

    // breadcrumb
    const rel = this.root && this.path.startsWith(this.root + "/") ? this.path.slice(this.root.length + 1) : this.path;
    // File name first (never cut), then its folders as dim "src › lib" segments; a segment shows that folder in the Explorer.
    const parts = rel.split("/").slice(0, -1), base = this.path.slice(0, this.path.length - rel.length);
    const shownParts = parts.length > 4 ? parts.slice(-3) : parts, skip = parts.length - shownParts.length;
    const seg = (name, i) => div().id(`crumb-${i}`).flex_none().max_w(160).truncate().text_size(TYPE.meta).text_color(t.dim).cursor_pointer()
      .hover((x) => x.text_color(t.foreground)).tooltip(`Show ${parts.slice(0, i + 1).join("/")} in Explorer`)
      .on_click((_e, cx) => { cx.stop_propagation?.(); revealInExplorer(base + parts.slice(0, i + 1).join("/"), this.on); })
      .child(name);
    const chev = () => div().flex_none().text_size(TYPE.meta).text_color(t.dim).opacity(0.6).child("›");
    const crumbs = h_flex().flex_1().min_w(0).gap(6).items_center().overflow_hidden()
      .child(h_flex().id("crumbs").flex_none().gap(8).items_center().cursor_pointer().tooltip(`${this.path}\nClick: show in Explorer`).on_click(() => revealInExplorer(this.path, this.on))
        .child(image(icon(rel, false, false)).size(ICO.file).flex_none())
        .child(div().flex_none().max_w(Math.max(140, this.width * 0.45)).truncate().font_semibold().child(this.name)))
      .when(parts.length > 0, (el) => el.child(div().w(4).flex_none()))
      .when(skip > 0, (el) => el.child(div().flex_none().text_size(TYPE.meta).text_color(t.dim).tooltip(parts.slice(0, skip).join("/")).child("…")).child(chev()))
      .children(shownParts.flatMap((p, k) => (k ? [chev(), seg(p, skip + k)] : [seg(p, skip + k)])));
    const bar = h_flex().flex_none().h(BAR).pl(GT).pr(8).gap(4).items_center().border_b(1).border_color(u.line).bg(t.surface)
      .child(crumbs)
      .when(this.readonly && !!this.state, (el) => el.child(u.pill(this.on ? "remote · read-only" : this.doc ? "document · read-only" : this.partial ? "first 1 MB · read-only" : this.binary ? "binary · read-only" : "read-only")))
      .when(this.previewable && !!this.state, (el) => el.child(ghost("preview", this.preview ? "Source" : "Preview", this.preview ? "code" : "eye", (cx) => { this.togglePreview(cx); cx.notify(); }, { active: this.preview, keep: true, tip: (this.preview ? "Edit the source text" : this.sep ? "Show as a table" : "Show the rendered result") + ` (${keyLabel("cmd-shift-v")})` })))
      .when(!!this.state && !this.sep && !this.json && !this.partial, (el) => el.child(u.popover("outline", ghost("outline-btn", "Outline", "list", () => {}, { active: this.outlineOpen, tip: `Symbols in this file (${keyLabel("cmd-alt-o")})` }),
        this.outlineOpen ? this.outlinePanel(t, u) : div(), this.outlineOpen, (v, cx) => { if (v) this.openOutline(cx); else { this.outlineOpen = false; cx.notify(); } })))
      .when(this.doc || this.pdf || this.html, (el) => el.child(ghost("ext", this.html ? "Open in browser" : "Open in app", "external", () => this.openExternal(), { tip: "Open in the default app for this file type" })))
      .child(u.dropdown("more", "more", this.moreItems(), !!this.moreOpen, (v, cx) => { this.moreOpen = v; cx.notify(); }, { tip: "More: blame, history, wrap, reload, copy path", w: 230 }))
      .when(!this.readonly && !!this.state, (el) => el.child(ghost("save", this.saving ? "Saving…" : "Save", "save", (cx) => this.save(cx), { primary: true, keep: true, disabled: !this.dirty && !this.missing, tip: `Save to disk (${keyLabel("cmd-s")})` })));

    // the shared message card; kind says what it is (warning: your edits are at stake, info: just so you know)
    const banner = (id, kind, text, actions = []) => u.banner(kind, text, actions, { id }).mt(8).mx(GT);

    // status bar
    // no border: the status line sits on the editor's own background, quiet dim text
    const sb = (text, color) => div().flex_none().px(8).text_size(TYPE.meta).text_color(color ?? t.dim).child(text);
    const status = h_flex().flex_none().h(ROW.dense).px(8).items_center().bg(t.background)
      .child(h_flex().flex_1().items_center()
        .child(u.dot(this.dirty ? t.warning : t.success, 7).ml(4))
        .child(sb(this.auto ? (this.dirty ? "Scratch · saving…" : "Scratch · saved automatically") : this.dirty ? "Unsaved changes" : this.picture ? "Image" : this.thumb ? "PDF" : this.readonly ? "Read-only" : "Saved", this.dirty ? t.warning : t.dim)))
      .when(!!this.state, (el) => el
        .when(this.blameOn, (el) => el.child(this.blameChip(t)))
        .child(sb(`${this.lines} line${this.lines === 1 ? "" : "s"}`))
        .child(sb(this.indent?.tabs ? "Tabs" : `Spaces ${this.indent?.size ?? 2}`))
        // no encoding shown: readTextFile only hands back text, so we don't actually know it
        .child(sb(langName(this.name) ?? LABELS[this.lang] ?? "Plain Text", t.muted)));

    let body;
    if (this.thumb) {
      body = v_flex().id("pdf").flex_1().min_h(0).items_center().p(24).gap(12).overflow_y_scrollbar()
        .child(image(this.thumb).max_w_full())
        .child(div().text_size(TYPE.meta).text_color(t.dim).child("First page. Use “Open in app” for the whole document."));
    } else if (this.sep && this.preview && this.table) {
      body = this.tableView(t);
    } else if (this.picture || (this.ext === "svg" && this.preview)) {
      body = v_flex().id("picture").flex_1().min_h(0).items_center().justify_center().p(24).overflow_y_scrollbar()
        .when(!!this.imgShot, (el) => el.child(image(this.imgShot).max_w_full().max_h_full()))
        .when(this.imgShot === "", (el) => el.child(div().text_color(t.dim).child(this.on ? "No preview for a remote picture." : "Could not load this picture.")))
        .child(div().pt(12).text_size(TYPE.meta).text_color(t.dim).child(this.name));
    } else if (this.json && this.preview && this.state) {
      body = this.jsonView(t, ghost);
    } else if (this.html && this.preview && this.state) {
      body = v_flex().id("html").flex_1().min_h(0).items_center().p(24).gap(12).overflow_y_scrollbar()
        // Quick Look gives a square picture; without a fixed size it collapses to nothing in a scroll column.
        .when(!!this.htmlShot, (el) => el.child(image(this.htmlShot).flex_none().size(Math.max(240, Math.min(900, (this.width ?? 900) - 48))).rounded(RADIUS.card)))
        .when(this.htmlShot === "" , (el) => el.child(div().text_color(t.dim).child("Could not render this page. Use “Open in browser”.")))
        .when(this.htmlShot === null, (el) => el.child(u.state({ kind: "loading", title: "Rendering…" })))
        .child(div().text_size(TYPE.meta).text_color(t.dim).child("Saved version, first screen, scripts off. “Open in browser” shows the live page."));
    } else if (this.lang === "markdown" && this.preview) {
      body = div().id("md-scroll").flex_1().min_h(0).overflow_y_scrollbar()
        // shortcut: 14 px reading size for prose (no token for it); fold into TYPE if a "read" size is added
        .child(v_flex().w_full().items_center().child(v_flex().w_full().px(32).py(24).max_w(880).text_size(14).line_height(1.6)
          .child(TextView.markdown(`md-${this.path}`, this.state.value()).selectable(true))));
    } else {
      // Zed-like: 14 px text on a 2.0 line height; the padding keeps the line numbers off the tab's edge
      body = v_flex().flex_1().min_h(0).pl(12).pt(6).child(Editor.new(this.state).id(`ed-${this.path}`).flex_1().min_h(0).line_height("28px"));
    }

    const f = this.find, mono = settings().font_family;
    const toggle = (id, label, on, tip, flip) => u.button(id, label, (cx) => { flip(); this.findNext(0, cx); }, { variant: "ghost", size: "sm", active: on, tip }).px(5).font_family(mono);
    // soft fill, no border; a red border only when the pattern is bad or finds nothing
    const miss = !!f && (f.bad || (!!f.input.value() && !f.ms.length));
    const box = (input, iconName, extra) => h_flex().flex_1().min_w(0).h(ROW.list).pr(3).gap(2).items_center().rounded(RADIUS.control).bg(u.soft)
      .border_1().border_color(input === f.input && miss ? t.danger : u.soft)
      .child(u.ico(iconName, 13).ml(8).text_color(t.dim))
      .child(Input.new(input).flex_1().min_w(0).h_full().px(6).text_size(TYPE.body).text_color(t.foreground)).children(extra ?? []);
    // a floating card at the editor's top-right (VS Code / Zed), not a strip across the tab
    const findBar = f && u.float(v_flex().id("find-card").absolute().top(8).right(GT).w(Math.max(260, Math.min(440, this.width - 2 * GT))).p(6).gap(4))
      // clicks on the card stay on it instead of reaching the editor underneath
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation?.())
      .child(h_flex().gap(2).items_center()
        .when(!this.readonly, (el) => el.child(u.iconButton("f-rep", f.replace ? "chevron-down" : "chevron-right", (cx) => { f.replace = !f.replace; (f.replace ? f.rep : f.input).focus(); cx.notify(); }, { tip: f.replace ? "Hide replace" : `Replace (${REPLACE_KEY()})` })))
        .child(box(f.input, "search", [toggle("f-cs", "Aa", f.cs, "Match case", () => { f.cs = !f.cs; }), toggle("f-w", "ab", f.word, "Whole word", () => { f.word = !f.word; }), toggle("f-re", ".*", f.re, "Regular expression ($1 works in Replace)", () => { f.re = !f.re; })]))
        .when(!!f.input.value(), (el) => el.child(div().flex_none().px(4).text_size(TYPE.meta).text_color(miss ? t.danger : t.dim)
          .child(f.bad ? "Bad pattern" : f.ms.length ? `${f.hit}/${f.ms.length >= 9999 ? "9999+" : f.ms.length}` : "No results")))
        .child(u.iconButton("f-prev", "arrow-up", (cx) => this.findNext(-1, cx), { tip: "Previous match (⇧Enter)" }))
        .child(u.iconButton("f-next", "arrow-down", (cx) => this.findNext(1, cx), { tip: "Next match (Enter)" }))
        .child(u.iconButton("f-close", "close", (cx) => this.closeFind(cx), { tip: "Close (Esc)" })))
      .when(f.replace && !this.readonly, (el) => el.child(h_flex().gap(4).items_center().pl(ROW.dense + 2)
        .child(box(f.rep, "undo"))
        .child(ghost("f-one", "Replace", "check", (cx) => this.replaceOne(cx), { keep: true, tip: "Replace this match and go to the next (Enter)" }))
        .child(ghost("f-all", f.ms.length ? `All ${f.ms.length}` : "All", "check", (cx) => this.replaceAll(cx), { keep: true, tip: `Replace every match (${keyLabel("cmd-enter")}). ${keyLabel("cmd-z")} undoes it.` }))));
    const resolver = this.conflicts.length > 0 && !this.rawMode && !this.on && !this.picture && !this.preview;
    const main = v_flex().size_full().min_w(0).min_h(0).relative().child(f?.ms.length && !this.preview ? this.findView(t) : resolver ? this.conflictView(t, ghost, u) : body)
      .when(!!findBar && !this.preview, (el) => el.child(findBar));
    return root.child(bar)
      .when(this.partial, (el) => el.child(banner("bn-partial", "info", "This file is over 1 MB: showing the first 1 MB, read-only.", [ghost("p-ext", "Open in app", "external", () => this.openExternal(), { keep: true })])))
      .when(this.conflicts.length > 0 && this.rawMode && !this.on, (el) => el.child(banner("bn-raw", "warning", `${this.conflicts.length} conflict markers left in this file.`,
        [ghost("cf-back", "Resolver view", "compare", (cx) => { this.rawMode = false; cx.notify(); }, { keep: true, tip: "Go back to choosing a side for each conflict" })])))
      .when(!!this.askReload, (el) => el.child(banner("bn-reload", "warning", "Reload from disk? Your unsaved edits in this file will be lost.", [ghost("rl-yes", "Reload", "refresh", (cx) => { this.askReload = false; this.reload(cx); }, { keep: true }), ghost("rl-no", "Keep my edits", "close", (cx) => { this.askReload = false; cx.notify(); }, { keep: true })])))
      .when(this.missing, (el) => el.child(banner("bn-missing", "warning", "This file no longer exists on disk (deleted or moved). Save recreates it.")))
      .when(this.diskChanged && !this.conflict && !this.missing, (el) => el.child(banner("bn-disk", "warning", "File changed on disk while you have unsaved edits.",
        [ghost("b-reload", "Reload", "refresh", (cx) => this.reload(cx), { keep: true, tip: "Drop your edits and load the version on disk" }), ghost("b-over", "Overwrite", "save", (cx) => this.save(cx, true), { keep: true, tip: "Keep your edits and replace the version on disk" })])))
      .when(this.conflict, (el) => el.child(banner("bn-conflict", "danger", this.error ?? "Save conflict.",
        [ghost("c-reload", "Reload", "refresh", (cx) => this.reload(cx), { keep: true, tip: "Drop your edits and load the version on disk" }), ghost("c-over", "Overwrite", "save", (cx) => this.save(cx, true), { keep: true, tip: "Keep your edits and replace the version on disk" })])))
      .when(!!this.error && !this.conflict && !!this.state, (el) => el.child(banner("bn-err", "danger", this.error, [u.iconButton("err-x", "close", (cx) => { this.error = null; cx.notify(); }, { tip: "Dismiss" })])))
      // History is a list | detail split: drag the bar to resize it, double-click to fold it
      .child(h_flex().flex_1().min_h(0).items_stretch().child(this.histOn ? u.split("hist-split", this.hsplit, this.histPanel(t, u), main, { min: 220, max: 560 }) : main))
      .child(status);
  }

  // The route path quoted on the caret's line, only looked up while the menu is open.
  route() {
    if (!this.moreOpen || !this.state) return null;
    const text = this.state.value(), at = this.state.selected_range().start;
    const from = text.lastIndexOf("\n", at - 1) + 1, to = text.indexOf("\n", from);
    return routeAt(text.slice(at ? from : 0, to < 0 ? text.length : to));
  }

  findInSpecs(query) {
    setShared("api.find", { query, n: Date.now() });
    run("layout.select", { stack: "panel-body", child: "api" }); run("layout.show", { id: "panel" });
  }

  moreItems() {
    const toSource = () => { if (this.preview && !this.sep) this.preview = false; };
    const route = this.route();
    return [
        ...(route ? [{ id: "specs", label: "Find in API Specs", icon: "search", tip: route, onClick: () => this.findInSpecs(route) }, { sep: true }] : []),
        { id: "find", label: "Find in file", icon: "search", hint: keyLabel("cmd-g"), disabled: !this.state, onClick: (cx) => { toSource(); this.openFind(cx); } },
        { id: "replace", label: "Replace in file", icon: "replace", hint: REPLACE_KEY(), disabled: !this.state || this.readonly, onClick: (cx) => { toSource(); this.openFind(cx, true); } },
        { sep: true },
        { id: "hist", label: "History", icon: "history", on: !!this.histOn, disabled: !this.state || this.auto || this.doc, tip: "Earlier versions: git commits and your own saves", onClick: (cx) => this.toggleHist(cx) },
        { id: "blame", label: "Blame current line", icon: "blame", on: !!this.blameOn, disabled: !this.state || this.readonly || this.auto || this.preview, tip: "Who last changed the line under the cursor, in the status bar", onClick: (cx) => this.toggleBlame(cx) },
        { id: "outline", label: "Outline", icon: "list", hint: keyLabel("cmd-alt-o"), disabled: !this.state || this.partial, tip: "Functions, classes, types or headings in this file", onClick: (cx) => this.openOutline(cx) },
        { id: "search", label: "Search in project", icon: "search", hint: keyLabel("cmd-shift-f"), onClick: () => { const sel = this.state?.selected_range(), v = sel ? this.state.value().slice(sel.start, sel.end) : ""; searchInExplorer(v.includes("\n") ? "" : v); } },
        { id: "test", label: "Run tests for this file", icon: "play", disabled: !!this.on || !canTest(this.path), tip: this.on ? "Only for files on this machine" : "Runs the tests that cover this file (go test, vitest/jest, rspec, pytest) in a new tab", onClick: () => runTestsFor(this.path) },
        { id: "wrap", label: "Wrap long lines", icon: "wrap", on: !!this.wrap, disabled: !this.state || this.preview, onClick: (cx) => { this.wrap = !this.wrap; this.state.set_soft_wrap(this.wrap); cx.notify(); } },
        { sep: true },
        { id: "reveal", label: "Show in Explorer", icon: "code", onClick: () => revealInExplorer(this.path, this.on) },
        { id: "copy", label: "Copy path", icon: "copy", onClick: (cx) => this.copy(this.path, cx) },
        { id: "open", label: "Open in default app", icon: "external", onClick: () => this.openExternal() },
        { sep: true },
        { id: "reload", label: "Reload from disk", icon: "refresh", danger: this.dirty, disabled: !this.state || this.doc || this.missing, tip: this.dirty ? "Drops your unsaved edits (asks first)" : "Load the version on disk", onClick: (cx) => { if (this.dirty) { this.askReload = true; cx.notify(); } else this.reload(cx); } },
      ];
  }

  // CSV / TSV as a table: a sticky header and only the visible rows drawn, so big files scroll smoothly.
  tableView(t) {
    const hair = ui(t, ICON).line;
    const rows = this.table, head = rows[0] ?? [], body = rows.slice(1), n = Math.min(60, Math.max(...rows.slice(0, 200).map((r) => r.length), 1));
    const widths = Array.from({ length: n }, (_, c) => {
      let m = 3; for (const r of rows.slice(0, 200)) m = Math.max(m, Math.min(40, (r[c] ?? "").length));
      return Math.round(Math.min(320, Math.max(70, m * 7.4 + 20)));
    });
    const total = widths.reduce((a, b) => a + b, 48), mono = settings().font_family;
    const line = (r, i, header) => h_flex().id(`tr-${i}`).h(ROW.dense).w(total).flex_none().items_center().border_b(1).border_color(hair)
      .bg(header ? t.surface : i % 2 ? mix(t.background, t.foreground, 0.025) : t.background)
      .child(div().w(48).flex_none().pr(8).text_right().text_size(TYPE.meta).text_color(t.dim).child(header ? "" : String(i + 1)))
      .children(widths.map((w, c) => div().w(w).flex_none().px(8).truncate().border_l(1).border_color(hair)
        .when(header, (el) => el.font_semibold()).child(r[c] ?? "")));
    const capped = rows.length >= 20000;
    return v_flex().flex_1().min_h(0).font_family(mono).text_size(TYPE.mono)
      .child(div().id("tbl-x").flex_1().min_h(0).overflow_x_scrollbar()
        .child(v_flex().w(total).h_full()
          .child(line(head, -1, true))
          .child(div().flex_1().min_h(0).relative()
            .child(v_virtual_list("tbl-rows", body.length, ROW.dense, (i) => String(i), (range) => body.slice(range.start, range.end).map((r, k) => line(r, range.start + k, false))).absolute().inset_0())
            .child(Scrollbar.vertical("tbl-rows").absolute().inset_0()))))
      .child(div().flex_none().px(GT).py(4).border_t(1).border_color(hair).text_size(TYPE.meta).text_color(t.dim)
        .child(`${body.length.toLocaleString()} rows${capped ? " (first 20,000 shown)" : ""} · ${n} columns${n === 60 ? " (first 60)" : ""} · Source view to edit`));
  }

  blameChip(t) {
    const b = this.blame, c = b ? b.lines[this.blameLine] : null;
    let text, tip, onClick = null;
    if (this.dirty) { text = "Blame: save to refresh"; tip = "Blame describes the saved file; it pauses while you have unsaved edits"; }
    else if (this.blameBusy || b === null) { text = "Blame: loading…"; tip = "Running git blame"; }
    else if (b === false) { text = "Blame: not in a git repo"; tip = "This file is not tracked by git, so there is nothing to blame"; }
    else if (!c) { text = "Blame: -"; tip = "No data for this line"; }
    else if (c.fresh) { text = "Not committed yet"; tip = "This line has local changes that are not in a commit"; }
    else { text = `${c.author}, ${ago(c.t)} · ${c.summary}`; tip = `${c.author}\n${clock(c.t)}\n${c.summary}\nClick: see what this commit changed in the file`; onClick = () => openHistoryDiff(blameEntry(c, b), this.path, this.on, "change"); }
    return div().id("blame-chip").flex_none().max_w(420).truncate().px(8).text_size(TYPE.meta).text_color(t.muted).tooltip(tip)
      .when(!!onClick, (el) => el.cursor_pointer().hover((x) => x.text_color(t.foreground)).on_click(() => onClick())).child(text);
  }

  histPanel(t, u) {
    const secret = !this.on && (isSecret(this.path) || looksSecret(this.saved));
    const n = this.entries.length, sel = this.hsel;
    if (sel.sel != null && sel.sel >= n) sel.sel = n ? n - 1 : null;
    const open = (e) => openHistoryDiff(e, this.path, this.on, e.oldest ? "current" : "change");
    const keys = listKeys(sel, n, { onEnter: (i) => this.entries[i] && open(this.entries[i]), onMove: (i) => i != null && this.hScroll.scroll_to_item(i) });
    const rows = this.entries.map((e, i) => {
      const git = e.src === "git", id = `h-${i}`, picked = sel.sel === i, hot = this.hot === id || picked;
      const title = git ? e.subject : e.oldest ? "Version when first opened" : "Saved";
      const sub = git ? `${e.author} · ${ago(e.t)} · ${e.short}` : `${clock(e.t)} · ${ago(e.t)}`;
      // actions show on the hovered or selected row (no group-hover in this runtime, so hover re-renders)
      // two-line row, fixed height: subject / author · when · hash; selection is the inset pill
      return u.sel(h_flex().id(id).h(ROW.big + 12).px(8).gap(8).items_center().cursor_pointer(), picked, this.hkb.is_focused()).when(!picked, (el) => el.hover((x) => x.bg(t.hover)))
        .on_hover((h, cx) => { if (h) this.hot = id; else if (this.hot === id) this.hot = null; cx.notify(); })
        .tooltip(git ? `${e.subject}\n${e.author}, ${clock(e.t)}\nClick: see what this commit changed in the file` : `Saved ${clock(e.t)}\nClick: see what this save changed`)
        .on_click((_e, cx) => { sel.sel = i; this.hkb.focus(); open(e); cx.notify(); })
        .child(u.dot(git ? t.accent : t.dim, 8))
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().font_medium().child(title))
          .child(div().truncate().text_size(TYPE.meta).text_color(t.dim).child(sub)))
        .when(hot, (el) => el
          .child(u.iconButton(`cmp-${id}`, "compare", () => openHistoryDiff(e, this.path, this.on, "current"), { tip: "Compare this version with the file as it is now" }))
          .child(u.iconButton(`rst-${id}`, "undo", (cx) => this.restore(e, cx), { tip: "Load this version into the editor (not saved until you press Save)", disabled: this.readonly })));
    });
    const src = (id, label, on, tip, which) => u.button(id, label, (cx) => this.setSource(which, cx), { variant: "ghost", size: "sm", active: on, tip });
    return v_flex().id("hist").track_focus(this.hkb).on_key_down((e, cx) => keys(e, cx)).size_full().bg(t.surface)
      .child(h_flex().flex_none().h(BAR).pl(14).pr(8).gap(2).items_center()
        .child(div().flex_1().text_size(TYPE.meta).font_medium().text_color(t.dim).child("History"))
        .child(src("src-git", "Git", this.hGit, "Show commits that changed this file", "git"))
        .child(src("src-local", "Local", this.hLocal, "Show versions saved from this editor", "local"))
        .child(u.iconButton("hist-reload", "refresh", (cx) => cx.spawn(async (cx) => { await this.loadHist(); cx.notify(); }), { tip: "Reload the list" })))
      .when(this.histLoading && !rows.length, (el) => el.child(u.state({ kind: "loading" })))
      .when(!rows.length && !this.histLoading, (el) => el.child(u.empty({ icon: "history", title: "No earlier versions",
        body: !this.hGit && !this.hLocal ? "Turn on Git or Local above."
          : secret ? "Local history is off for files that look secret (by name or content). Git history still works."
          : "Git: this file has no commits yet. Local: every Save is kept here, so edit and save to start the list." })))
      .when(rows.length > 0, (el) => el.child(v_flex().id("hist-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.hScroll).py(4).gap(1).children(rows)));
  }
}
