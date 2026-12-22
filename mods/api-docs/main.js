// API: read OpenAPI / Swagger files of the folder you work in.
//   panel  the right-panel view: the spec files found, then every endpoint by tag (and the schemas); click one
//   tab    a big Herdr tab per spec file: the same list on the left, the endpoint or schema in detail on the right:
//          parameters, request body and responses as expandable schema trees, examples, "Open in file".
// YAML is read by ./yaml.js (no dependency). Read-only: nothing is ever written.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { theme, props, spaces, panes, focused, exec, readTextFile, run, shared, setShared, settings, notify, window } from "herdr";
import { tilde, ui, palette, mix, G, GT, TYPE, ROW, RADIUS, ICO, listKeys, splitState, shx, fwd, localStore } from "./ui.js";
import { parseSpec } from "./yaml.js";
import { newRequest, curlCommand, fromOperation, sharedStore, migrate, resanitize } from "./reqlib.js";
import { METHODS, model, params, requestBodies, responses, typeLabel, children, deref, lineOf } from "./model.js";

// JSON text of an example, cut at ~20 KB: YAML aliases can nest a tiny file into billions of nodes.
const LIMIT = 20000;
function jstr(v, indent = 0) {
  let n = 0;
  const walk = (x, pad) => {
    if (n > LIMIT) throw 0;
    if (x === null || typeof x !== "object") { const t = JSON.stringify(x) ?? "null"; n += t.length; return t; }
    const inner = indent ? pad + " ".repeat(indent) : "", nl = indent ? "\n" : "", sep = indent ? ": " : ":";
    const parts = Array.isArray(x) ? x.map((y) => inner + walk(y, inner)) : Object.keys(x).map((k) => { n += k.length + 4; return `${inner}${JSON.stringify(k)}${sep}${walk(x[k], inner)}`; });
    const [o, c] = Array.isArray(x) ? ["[", "]"] : ["{", "}"];
    return parts.length ? `${o}${nl}${parts.join("," + nl)}${nl}${pad}${c}` : o + c;
  };
  try { return walk(v, ""); } catch { return "(example too large to show)"; }
}

const SEL = "api-docs.select"; // { file, sel, n }: the panel asks an open tab to show something
const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);
const tabName = (file) => `API · ${baseName(file)}`;

// Spec files under the repo root (else the folder): YAML whose top level has openapi:/swagger:, or JSON with that key.
// ripgrep when there is one (it skips ignored files and stops at the first hit); else git ls-files / find with grep.
const FIND = `cd "$1" 2>/dev/null || exit 0
top=$(git rev-parse --show-toplevel 2>/dev/null) && cd "$top"; pwd
pat='^(openapi|swagger)[[:space:]]*:|"(openapi|swagger)"[[:space:]]*:'
if command -v rg >/dev/null 2>&1; then rg -l --path-separator / --max-count 1 --max-filesize 5M -g '*.{yaml,yml,json}' -g '!node_modules' -g '!vendor' -e "$pat" . 2>/dev/null
elif [ -n "$top" ]; then git ls-files -co --exclude-standard -z -- '*.yaml' '*.yml' '*.json' | xargs -0 grep -lE "$pat" 2>/dev/null
else find . -maxdepth 6 \\( -name node_modules -o -name .git -o -name vendor \\) -prune -o -type f \\( -name '*.yaml' -o -name '*.yml' -o -name '*.json' \\) -print0 | xargs -0 grep -lE "$pat" 2>/dev/null; fi | sed 's|^\\./||' | sort | head -n 60`;

// Method colours from the vivid palette roles (never raw ANSI): read, create, change, remove.
const METHOD_COLOR = (t) => ({ get: t.info, post: t.success, put: t.warning, patch: t.warning, delete: t.danger });
const METHOD_LABEL = { delete: "DEL", options: "OPT" }; // fits the one pill width
const METHOD_W = 44, TAG_W = 200, WIDE = 1100; // px: method pill · tag card · tab width for three columns

function where() {
  const s = spaces().find((x) => x.active);
  if (!s) return null;
  const f = focused(), ids = new Set(s.tabs.map((t) => t.id)), mine = panes().filter((p) => p.terminal && p.cwd && ids.has(p.tab));
  const dir = fwd((mine.find((p) => p.pane === f?.pane) ?? mine[0])?.cwd ?? s.folder, s.machine);
  return dir ? { dir, on: s.machine ?? null } : null;
}

// Loads and parses one file: { text, spec, m } or { error }.
async function load(path, on) {
  try {
    const text = await readTextFile(path, { on });
    if (text == null) return { error: "Can't read this file (missing, or over 1 MiB)." };
    const spec = parseSpec(text, path), m = model(spec);
    return m ? { text, spec, m } : { error: "Not an OpenAPI or Swagger file." };
  } catch (e) { return { error: `Can't read it: ${String(e?.message ?? e)}` }; }
}

export function openTab(file, root, on, sel) {
  setShared(SEL, { file, sel, n: Date.now() });
  const name = tabName(file);
  const tab = spaces().flatMap((s) => s.tabs ?? []).find((t) => t.name === name && panes().some((p) => p.tab === t.id && p.mod === "api-docs"));
  if (tab) run("tab.select", { id: tab.id }); else run("tab.new", { name, mod: "api-docs", props: { api: { file, root, on, sel } } });
}

export default class ApiDocs extends View {
  init(_p, cx) {
    this.store = localStore(cx);
    const store = sharedStore(shared, setShared); // requests an older API Client left in this mod's storage
    migrate(localStorage, store); resanitize(store);
    const p = props()?.api;
    this.tab = !!p; this.q = ""; this.shut = new Set(["#schemas"]); this.open = new Set(); this.doc = null; this.loading = true;
    this.search = InputState.new({ placeholder: p ? "Filter endpoints and schemas…" : "Filter endpoints…" });
    this.search.on("change", (_e, cx) => { this.q = this.search.value(); this.ks.sel = null; cx.notify(); });
    // Keyboard over the nav (also from the filter box): ↑↓ move, Enter opens / folds, Esc clears.
    this.kb = cx.focus_handle(); this.ks = { sel: null }; this.navRows = []; this.navScroll = VirtualListScrollHandle.new(); this.pfN = shared("panel.focus")?.n;
    cx.timer.every(120, () => { const pf = shared("panel.focus"); if (!this.tab && pf?.id === "api" && pf.n && pf.n !== this.pfN) { this.pfN = pf.n; this.kb.focus(); } }); // focus may only move from a task, never during render
    this.navKeys = listKeys(this.ks, () => this.navRows.length, { onEnter: (i, cx) => this.enterNav(i, cx), onEscape: (cx) => { this.ks.sel = null; cx.notify(); }, onMove: (i) => this.navScroll.scroll_to_item(i) });
    this.search.on("submit", (_e, cx) => this.enterNav(this.ks.sel, cx)); // Enter may reach the input instead of the key handler
    if (this.tab) {
      this.file = p.file; this.root = p.root; this.on = p.on; this.sel = p.sel ?? null; this.selN = shared(SEL)?.n ?? 0;
      this.splitSt = splitState(this.store, "api-nav", 320); // nav | detail, draggable and foldable
      cx.spawn(async (cx) => { await this.reload(); cx.notify(); });
      // follow edits to the file while this tab is the one on screen
      cx.timer.every(3000, (cx) => { if (window()?.active !== false && this.isShown()) cx.spawn(async (cx) => { if (await this.reload(true)) cx.notify(); }); });
    } else {
      this.files = []; this.root = null; this.on = null; this.file = null; this.key = null;
      cx.timer.every(1500, (cx) => this.follow(cx));
      // another mod asks for an endpoint: shared("api.find") = { query, n }. An old one is not replayed.
      const find = shared("api.find");
      this.findN = find && Date.now() - find.n > 10000 ? find.n : null;
      cx.timer.every(300, (cx) => this.takeFind(cx));
      this.takeFind(cx);
      this.follow(cx);
    }
  }

  isShown() {
    const s = spaces().find((x) => x.active), t = s?.tabs?.find((x) => x.active);
    return !!t && t.name === tabName(this.file) && panes().some((p) => p.tab === t.id && p.mod === "api-docs");
  }

  takeFind(cx) {
    const f = shared("api.find");
    if (!f || f.n === this.findN) return;
    this.findN = f.n; this.q = String(f.query ?? ""); this.ks.sel = null; this.search.set_value(this.q); cx.notify();
  }

  // Panel: when the folder you work in changes, look for spec files again.
  follow(cx, force = false) {
    const w = where(), key = w ? `${w.on ?? ""}|${w.dir}` : null;
    if (!force && key === this.key) return;
    this.key = key;
    if (!w) { this.files = []; this.doc = null; this.loading = false; cx.notify(); return; }
    this.loading = true; cx.notify();
    cx.spawn(async (cx) => {
      const r = await shx(["-c", FIND, "_", w.dir], { on: w.on, timeout: 20000 }).catch(() => null);
      if (this.key !== key) return;
      const [root, ...files] = (r?.stdout ?? "").split("\n").filter(Boolean);
      this.root = fwd(root, w.on) ?? w.dir; this.on = w.on; this.files = files;
      const remembered = this.store.getItem(`api.file:${this.root}`);
      this.file = files.includes(remembered) ? remembered : files[0] ?? null;
      await this.reload();
      this.loading = false; cx.notify();
    });
  }

  // True when what is shown changed.
  async reload(quiet = false) {
    if (!this.file) { this.doc = null; this.loading = false; return true; }
    const path = this.file.startsWith("/") ? this.file : `${this.root}/${this.file}`;
    if (quiet) { const t = await readTextFile(path, { on: this.on }).catch(() => null); if (t === this.doc?.text) return false; }
    this.doc = await load(path, this.on); this.loading = false;
    return true;
  }

  pickFile(f, cx) {
    this.file = f; this.menu = false; this.store.setItem(`api.file:${this.root}`, f);
    cx.spawn(async (cx) => { await this.reload(); cx.notify(); });
  }

  choose(sel, cx) {
    if (this.tab) { this.sel = sel; this.open = new Set(); this.resp = null; cx.notify(); return; }
    openTab(this.file, this.root, this.on, sel);
  }

  // Enter on a nav row: a heading folds, an endpoint or schema opens. Deduped: Enter can arrive as a key and as the input's submit.
  enterNav(i, cx) {
    const r = this.navRows[i];
    if (!r || Date.now() - (this.entered ?? 0) < 250) return;
    this.entered = Date.now();
    if (r.head) { if (this.shut.has(r.head)) this.shut.delete(r.head); else this.shut.add(r.head); cx.notify(); }
    else this.choose(r.op ? r.op.key : `schema ${r.schema}`, cx);
  }

  openInFile() {
    const o = this.doc.m.ops.find((x) => x.key === this.sel);
    const line = o ? lineOf(this.doc.text, o.path, o.method) : this.sel?.startsWith("schema ") ? lineOf(this.doc.text, this.sel.slice(7)) : 1;
    const path = this.file.startsWith("/") ? this.file : `${this.root}/${this.file}`, id = (shared("code-editor.open") ?? {})[path];
    setShared("code-editor.goto", { ...(shared("code-editor.goto") ?? {}), [path]: { line, n: Date.now() } });
    if (id && panes().some((x) => x.tab === id && x.mod === "code-editor")) run("tab.select", { id });
    else run("tab.new", { name: baseName(path), mod: "code-editor", props: { file: path, root: this.root, on: this.on, line } });
  }

  // The chosen endpoint as a request for the API Client (the requests mod) and for curl.
  asRequest(o) {
    const { spec, m } = this.doc, body = requestBodies(spec, o)?.contents[0];
    const req = fromOperation({ method: o.method, path: o.path, server: m.servers[0], params: params(spec, o), body: body ? body.example ?? {} : null, type: body?.type, name: "" });
    return (o.op.security ?? spec.security ?? []).length ? newRequest({ ...req, auth: { type: "bearer", token: "{{TOKEN}}" } }) : req;
  }
  openRequests(req = null) {
    const root = this.root;
    if (req) setShared("requests.open", { req, root, n: Date.now() });
    const tab = spaces().find((s) => s.active)?.tabs.find((t) => t.name === "API Client" && panes().some((p) => p.tab === t.id && p.mod === "requests"));
    if (tab) run("tab.select", { id: tab.id }); else run("tab.new", { name: "API Client", mod: "requests", props: { requests: { root, req } } });
  }

  // ---- shared pieces ----------------------------------------------------------------------------
  // A method as a tinted pill: one width everywhere, monospace, the colour as text.
  badge(t, method) {
    const c = METHOD_COLOR(t)[method] ?? t.muted;
    return div().flex_none().w(METHOD_W).h(18).rounded(9).flex().items_center().justify_center().bg(mix(t.surface, c, 0.16))
      .font_family(settings().font_family).text_size(TYPE.meta).font_semibold().text_color(c).child(METHOD_LABEL[method] ?? method.toUpperCase());
  }

  copy(text, what, cx) { cx.write_to_clipboard(String(text)); notify({ title: "Copied", body: what, level: "info", timeout: 1200 }); }

  // One fixed-height virtual list (hundreds of endpoints); rows carry no handlers, clicks come through on_item_click.
  // The panel lists endpoints only; the big tab also lists the schemas.
  nav(t, u) {
    const m = this.doc.m, words = this.q.trim().toLowerCase().replace(/:(\w+)/g, "{$1}").split(/\s+/).filter(Boolean), rh = this.tab ? ROW.big : ROW.list;
    const hit = (s) => words.every((w) => s.toLowerCase().includes(w)), open = (k) => !this.shut.has(k) || words.length > 0;
    const rows = [], kf = this.kb.is_focused?.();
    for (const tag of m.tags) {
      const ops = m.ops.filter((o) => o.tag === tag && hit(`${o.method} ${o.path} ${o.summary} ${o.id} ${tag}`));
      if (!ops.length) continue;
      rows.push({ key: `h-t:${tag}`, head: `t:${tag}`, label: tag, n: ops.length });
      if (open(`t:${tag}`)) for (const o of ops) rows.push({ key: `op-${o.key}`, op: o });
    }
    const sch = this.tab ? m.schemas.filter((s) => hit(s)) : [];
    if (sch.length) {
      rows.push({ key: "h-#schemas", head: "#schemas", label: "Schemas", n: sch.length });
      if (open("#schemas") || this.sel?.startsWith("schema ")) for (const s of sch) rows.push({ key: `sc-${s}`, schema: s });
    }
    this.navRows = rows;
    if (this.ks.sel != null && this.ks.sel >= rows.length) this.ks.sel = rows.length ? rows.length - 1 : null;
    const row = (r, i) => {
      const key = this.ks.sel === i, on = key || (r.op ? this.sel === r.op.key : r.schema ? this.sel === `schema ${r.schema}` : false);
      const el = u.sel(h_flex().id(r.key).h(rh).items_center().cursor_pointer().hover((x) => x.bg(u.rowSel)), on, key && kf);
      if (r.head) return el.px(G - 6).gap(6)
        .child(u.ico(open(r.head) ? "chevron-down" : "chevron-right", ICO.inline).text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).font_medium().text_color(t.muted).child(r.label)).child(u.count(r.n));
      if (r.op) return el.pl(G + 12).pr(G - 6).gap(8).child(this.badge(t, r.op.method))
        .child(div().flex_1().min_w(0).truncate().font_family(settings().font_family).text_size(TYPE.mono).text_color(r.op.deprecated ? t.dim : t.foreground).when(r.op.deprecated, (x) => x.line_through()).child(r.op.path));
      return el.pl(G + 12).pr(G - 6).child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(r.schema));
    };
    // shortcut: virtual rows can't carry tooltips, so an endpoint's summary shows only in the detail; add a summary line if missed.
    return div().id("api-nav-box").flex_1().min_h(0).relative()
      .track_focus(this.kb).on_mouse_down("left", () => this.kb.focus()).on_key_down(this.navKeys)
      .child(v_virtual_list("api-nav", rows.length, rh, (i) => rows[i]?.key ?? String(i), (range) => rows.slice(range.start, range.end).map((r, k) => row(r, range.start + k)))
        .on_item_click((key, cx) => { const i = rows.findIndex((x) => x.key === key); if (i < 0) return; this.ks.sel = i; this.entered = 0; this.enterNav(i, cx); cx.notify(); })
        .track_scroll(this.navScroll).absolute().inset_0())
      .child(Scrollbar.vertical("api-nav").absolute().inset_0());
  }

  // ---- schema tree: one row per field, nested objects open on click (first two levels open) ----------
  tree(t, u, spec, schema, path, depth, chain, rows) {
    const mono = settings().font_family;
    for (const c of children(spec, schema)) {
      const key = `${path}/${c.name}`, r = deref(spec, c.schema), kids = !r.cycle && !chain.has(r.name) && children(spec, c.schema).length > 0;
      const open = kids && (this.open.has(key) ? true : this.open.has(`-${key}`) ? false : depth < 2);
      const s = r.node ?? {}, desc = s.description ?? c.schema?.description ?? "", en = s.enum ?? s.items?.enum;
      rows.push(v_flex().id(`f-${key}`).flex_none().py(6).pl(12 + depth * 16).pr(12).gap(2).border_t(1).border_color(u.line)
        .when(kids, (el) => el.cursor_pointer().hover((x) => x.bg(u.rowSel)).on_click((_e, cx) => { this.open.delete(key); this.open.delete(`-${key}`); this.open.add(open ? `-${key}` : key); cx.notify(); }))
        .child(h_flex().gap(6).items_center()
          .child(div().w(ICO.inline).flex_none().when(kids, (el) => el.child(u.ico(open ? "chevron-down" : "chevron-right", ICO.inline).text_color(t.dim))))
          .child(div().flex_none().font_family(mono).text_size(TYPE.mono).font_medium().text_color(t.foreground).child(c.name))
          .child(div().flex_none().font_family(mono).text_size(TYPE.meta).text_color(t.info).child(typeLabel(spec, c.schema) + (r.cycle || chain.has(r.name) ? " (recursive)" : "")))
          .when(c.required, (el) => el.child(u.pill("required", { color: t.danger })))
          .when(!!s.deprecated, (el) => el.child(u.pill("deprecated", { color: t.warning }))))
        .when(!!desc, (el) => el.child(div().pl(18).text_size(TYPE.meta).text_color(t.dim).whitespace_normal().child(desc)))
        .when(!!en, (el) => el.child(div().pl(18).text_size(TYPE.meta).text_color(t.muted).whitespace_normal().child(`one of: ${en.map((x) => jstr(x)).join(", ")}`)))
        .when(s.example !== undefined, (el) => el.child(div().pl(18).text_size(TYPE.meta).text_color(t.muted).whitespace_normal().child(`example: ${jstr(s.example)}`))));
      if (open) this.tree(t, u, spec, c.schema, key, depth + 1, r.name ? new Set([...chain, r.name]) : chain, rows);
    }
    return rows;
  }

  schemaBlock(t, u, spec, schema, key) {
    if (!schema) return div().px(12).py(6).text_size(TYPE.meta).text_color(t.dim).child("No schema.");
    const r = deref(spec, schema), label = typeLabel(spec, schema);
    const rows = this.tree(t, u, spec, schema, key, 0, new Set(r.name ? [r.name] : []), []);
    return v_flex().flex_none().rounded(RADIUS.card).border_1().border_color(u.line).overflow_hidden()
      .child(h_flex().px(12).py(6).gap(6).bg(u.cardBg).text_size(TYPE.meta)
        .child(div().font_family(settings().font_family).text_color(t.info).child(label || "object"))
        .when(!!r.node?.description, (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(r.node.description))))
      .children(rows.length ? rows : [div().px(12).py(6).border_t(1).border_color(u.line).text_size(TYPE.meta).text_color(t.dim).child(r.node?.$ext ? `Defined in ${r.node.$ext}` : r.node?.enum ? `one of: ${r.node.enum.map((x) => jstr(x)).join(", ")}` : "No fields.")]);
  }

  // An example as a code card: a bar with the content type and Copy, then the text with JSON keys / strings / numbers coloured.
  example(t, u, mono, value, type = "", id = "ex") {
    if (value == null) return null;
    const text = typeof value === "string" ? value : jstr(value, 2), lines = text.split("\n");
    const C = { key: t.accent, str: t.success, num: t.warning, kw: t.ai, p: t.muted };
    const line = (l) => {
      const parts = []; let at = 0, m;
      const tok = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|\b(true|false|null)\b/g;
      while ((m = tok.exec(l))) {
        if (m.index > at) parts.push([l.slice(at, m.index), C.p]);
        if (m[1]) { parts.push([m[1], m[2] ? C.key : C.str]); if (m[2]) parts.push([m[2], C.p]); } else parts.push([m[0], m[3] ? C.num : C.kw]);
        at = tok.lastIndex;
      }
      if (at < l.length || !parts.length) parts.push([l.slice(at) || " ", C.p]);
      return h_flex().flex_wrap().children(parts.map(([s, c]) => div().text_color(c).child(s)));
    };
    return v_flex().id(id).flex_none().rounded(RADIUS.card).bg(u.cardBg).border_1().border_color(u.line).overflow_hidden()
      .child(h_flex().h(ROW.list).pl(12).pr(4).gap(8).items_center().border_b(1).border_color(u.line)
        .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(TYPE.meta).text_color(t.dim).child(type || "example"))
        .child(u.button(`${id}-cp`, "Copy", (cx) => this.copy(text, "Example", cx), { size: "sm", variant: "ghost", icon: "copy", tip: "Copy the whole example" })))
      .child(v_flex().p(12).font_family(mono).text_size(TYPE.mono).children(lines.slice(0, 80).map(line))
        .when(lines.length > 80, (el) => el.child(div().pt(4).text_color(t.dim).child(`… ${lines.length - 80} more lines (Copy takes them all)`))));
  }

  section(t, title, extra) {
    // sentence case like u.section; the detail has its own gutter, so not u.section itself
    return h_flex().flex_none().mt(24).mb(8).gap(8).items_center().child(div().text_size(TYPE.meta).font_medium().text_color(t.muted).child(title)).when(!!extra, (el) => el.child(extra));
  }

  // Overview of the file when no endpoint is picked: methods, servers to copy, tags to jump into.
  overview(t, u, mono, body) {
    const { spec, m } = this.doc, counts = new Map();
    for (const o of m.ops) counts.set(o.method, (counts.get(o.method) ?? 0) + 1);
    return body.child(div().text_size(TYPE.hero).font_semibold().child(m.title || baseName(this.file)))
      .child(div().mt(4).text_color(t.dim).child(`${m.v2 ? "Swagger 2.0" : `OpenAPI ${spec.openapi}`}${m.version ? ` · version ${m.version}` : ""} · ${m.ops.length} endpoints · ${m.schemas.length} schemas`))
      .child(h_flex().mt(12).gap(12).flex_wrap().children(METHODS.filter((x) => counts.has(x)).map((x) => h_flex().gap(6).items_center().child(this.badge(t, x)).child(div().text_size(TYPE.meta).text_color(t.muted).child(String(counts.get(x)))))))
      .when(!!m.description, (el) => el.child(div().mt(16).text_color(t.muted).whitespace_normal().child(m.description)))
      .when(m.servers.length > 0, (el) => el.child(this.section(t, "Servers")).child(v_flex().items_start().gap(6).children(m.servers.map((s, i) =>
        h_flex().id(`srv-${i}`).max_w_full().h(ROW.list).px(10).gap(8).items_center().rounded(RADIUS.control).bg(u.soft).cursor_pointer().hover((x) => x.bg(u.softer)).tooltip("Copy")
          .on_click((_e, cx) => this.copy(s, s, cx))
          .child(div().min_w(0).truncate().font_family(mono).text_size(TYPE.mono).text_color(t.foreground).child(s)).child(u.ico("copy", ICO.inline).text_color(t.dim))))))
      .child(this.section(t, "Tags")).child(h_flex().gap(8).flex_wrap().children(m.tags.map((tag) => {
        const ops = m.ops.filter((o) => o.tag === tag), d = m.tagInfo?.[tag];
        return v_flex().id(`tag-${tag}`).w(TAG_W).p(12).gap(2).rounded(RADIUS.card).bg(u.cardBg).border_1().border_color(u.line).cursor_pointer().hover((x) => x.bg(u.soft))
          .tooltip(d || `Open the first ${tag} endpoint`).on_click((_e, cx) => this.choose(ops[0].key, cx))
          .child(div().truncate().font_medium().child(tag)).child(div().truncate().text_size(TYPE.meta).text_color(t.dim).child(d || `${ops.length} endpoint${ops.length > 1 ? "s" : ""}`));
      })));
  }

  detail(t, u) {
    const { spec, m } = this.doc, mono = settings().font_family;
    const col = (id) => v_flex().id(id).flex_1().min_w(0).h_full().overflow_y_scrollbar().px(GT).py(GT).text_size(TYPE.body);
    const body = col("api-detail");
    const actions = h_flex().flex_wrap().gap(4).child(u.button("api-open", "Open in file", () => this.openInFile(), { variant: "ghost", size: "sm", icon: "open" }));
    const op = m.ops.find((x) => x.key === this.sel);
    if (op) actions
      .child(u.button("api-curl", "Copy curl", (cx) => this.copy(curlCommand(this.asRequest(op)), "curl command", cx), { variant: "ghost", size: "sm", icon: "copy", tip: "Placeholders become $variables" }))
      .child(u.button("api-try", "Try it", () => this.openRequests(this.asRequest(op)), { variant: "primary", size: "sm", tip: "Open this endpoint in the API Client and send it" }));
    if (this.sel?.startsWith("schema ")) {
      const name = this.sel.slice(7), s = (m.v2 ? spec.definitions : spec.components?.schemas)?.[name];
      return body.child(h_flex().flex_wrap().gap(10).items_center().child(div().flex_1().min_w(180).font_family(mono).text_size(TYPE.tab).font_semibold().child(name)).child(actions))
        .when(!!s?.description, (el) => el.child(div().mt(6).text_color(t.muted).whitespace_normal().child(s.description)))
        .child(this.section(t, "Fields")).child(this.schemaBlock(t, u, spec, s, `s:${name}`))
        .when(s?.example != null, (el) => el.child(this.section(t, "Example")).child(this.example(t, u, mono, s.example, "application/json", "ex-s")));
    }
    const o = m.ops.find((x) => x.key === this.sel);
    if (!o) return this.overview(t, u, mono, body);
    const ps = params(spec, o).filter((p) => p.in !== "body" && p.in !== "formData"), rb = requestBodies(spec, o), rs = responses(spec, o);
    // name + type stacked on the left (a share of the width, so narrow tabs still fit), what it means beside it
    const pRow = (p, i) => h_flex().id(`p-${p.in}-${p.name}`).flex_none().py(8).px(12).gap(12).items_start().when(i > 0, (el) => el.border_t(1).border_color(u.line))
      .child(v_flex().flex_1().flex_grow(2).min_w(0).gap(2)
        .child(h_flex().gap(6).items_center().flex_wrap().child(div().min_w(0).truncate().font_family(mono).text_size(TYPE.mono).font_medium().child(p.name)).when(!!p.required, (el) => el.child(u.pill("required", { color: t.danger }))))
        .child(h_flex().gap(6).text_size(TYPE.meta).child(div().font_family(mono).text_color(t.info).child(typeLabel(spec, p.schema ?? p) || "string")).child(div().text_color(t.dim).child(p.in))))
      .child(div().flex_1().flex_grow(3).min_w(0).text_size(TYPE.meta).text_color(t.muted).whitespace_normal().child([p.description, p.example !== undefined ? `example: ${jstr(p.example)}` : ""].filter(Boolean).join("  ·  ") || "—"));
    const codeColor = (c) => (c.startsWith("2") ? t.success : c.startsWith("3") ? t.info : c.startsWith("4") ? t.warning : c.startsWith("5") ? t.danger : t.muted);
    const wide = !!this.wide; // 3 columns: nav | what to send | examples and responses
    const head = [
      // narrow (a side panel open): the actions drop to their own line instead of squeezing the path
      h_flex().flex_wrap().gap(10).items_center().child(this.badge(t, o.method)).child(div().flex_1().min_w(180).font_family(mono).text_size(TYPE.tab).font_semibold().whitespace_normal().child(o.path)).child(actions),
      o.summary ? div().mt(8).text_size(TYPE.title).text_color(t.foreground).child(o.summary) : null,
      h_flex().mt(4).gap(10).items_center().text_size(TYPE.meta).text_color(t.dim).child(o.tag).when(!!o.id, (el) => el.child(div().font_family(mono).child(o.id))).when(o.deprecated, (el) => el.child(u.pill("deprecated", { color: t.warning }))),
      o.op.description ? div().mt(12).text_color(t.muted).whitespace_normal().child(o.op.description) : null,
    ];
    const paramEls = ps.length ? [this.section(t, "Parameters"), v_flex().flex_none().rounded(RADIUS.card).border_1().border_color(u.line).overflow_hidden().children(ps.map(pRow))] : [];
    const bodyEls = rb ? [this.section(t, "Request body", rb.required ? u.pill("required", { color: t.danger }) : u.pill("optional")),
      ...(rb.description ? [div().mb(6).text_color(t.muted).whitespace_normal().child(rb.description)] : []),
      ...rb.contents.flatMap((c, i) => [div().id(`rbt-${i}`).mb(4).font_family(mono).text_size(TYPE.meta).text_color(t.dim).child(c.type), this.schemaBlock(t, u, spec, c.schema, `rb:${i}`),
        ...(!wide && c.example != null ? [div().h(8), this.example(t, u, mono, c.example, c.type, `ex-rb-${i}`)] : []), div().h(12)])] : [];
    const reqEx = wide && rb ? rb.contents.filter((c) => c.example != null) : [];
    const exEls = reqEx.length ? [this.section(t, "Request example"), ...reqEx.flatMap((c, i) => [this.example(t, u, mono, c.example, c.type, `ex-rbw-${i}`), div().h(8)])] : [];
    // responses: one code at a time, picked from tinted pills coloured by class
    const cur = rs.find((r) => r.code === this.resp) ?? rs[0];
    const respEls = [this.section(t, "Responses"), !rs.length ? div().text_size(TYPE.meta).text_color(t.dim).child("No responses documented.") : null,
      rs.length ? h_flex().flex_wrap().gap(6).children(rs.map((r) => {
        const c = codeColor(r.code), on = r === cur;
        return h_flex().id(`rc-${r.code}`).h(24).px(10).rounded(12).items_center().cursor_pointer().font_family(mono).text_size(TYPE.meta).font_semibold().text_color(c)
          .bg(on ? mix(t.surface, c, 0.2) : u.soft).hover((x) => x.bg(on ? mix(t.surface, c, 0.26) : u.softer)).when(!!r.description, (el) => el.tooltip(r.description))
          .on_click((_e, cx) => { this.resp = r.code; cx.notify(); }).child(r.code);
      })) : null,
      cur ? v_flex().id(`r-${cur.code}`).flex_none().mt(10).gap(8)
        .when(!!cur.description, (el) => el.child(div().text_color(t.muted).whitespace_normal().child(cur.description)))
        .children(cur.contents.flatMap((c, i) => [div().id(`rt-${cur.code}-${i}`).font_family(mono).text_size(TYPE.meta).text_color(t.dim).child(c.type), this.schemaBlock(t, u, spec, c.schema, `r:${cur.code}:${i}`),
          ...(c.example != null ? [this.example(t, u, mono, c.example, c.type, `ex-r-${cur.code}-${i}`)] : [])])) : null,
    ];
    if (!wide) return body.children([...head, ...paramEls, ...bodyEls, ...respEls].filter(Boolean));
    return h_flex().size_full().min_w(0)
      .child(col("api-detail").flex_grow(3).children([...head, ...paramEls, ...bodyEls].filter(Boolean)))
      .child(col("api-side").flex_grow(2).min_w(320).bg(u.cardBg).border_l(1).border_color(u.line).children([...exEls, ...respEls].filter(Boolean)));
  }

  render(cx) {
    const t = palette(theme()), u = ui(t, (n) => `mods/api-docs/icons/${n}.svg`);
    if (this.tab) { const s = shared(SEL); if (s && s.n !== this.selN && s.file === this.file) { this.selN = s.n; this.sel = s.sel; this.open = new Set(); this.resp = null; } }
    const root = v_flex().id("api").size_full().bg(this.tab ? t.background : t.surface).text_color(t.foreground).text_size(TYPE.body)
      // the tab goes to three columns when there is room (only re-renders when it crosses the line)
      .when(this.tab, (el) => el.on_size_change((s, cx) => { const w = s.width > WIDE; if (w !== !!this.wide) { this.wide = w; cx.notify(); } }));
    const search = div().flex_none().px(G).pb(8).on_key_down(this.navKeys).child(u.field(Input, this.search)); // arrows in the filter move the nav
    // panel header: which spec file (a picker when there are several)
    const fileMenu = !this.tab && this.files?.length > 1 ? u.dropdown("api-file", "api", this.files.map((f) => ({ id: f, label: f, on: f === this.file, onClick: (cx) => this.pickFile(f, cx) })), this.menu, (v, cx) => { this.menu = v; cx.notify(); }, { label: baseName(this.file ?? ""), tip: "Another spec file", w: 320 }) : null;
    const retry = (cx) => { if (this.tab) cx.spawn(async (cx) => { await this.reload(); cx.notify(); }); else this.follow(cx, true); };
    const head = u.header({ id: "api-hdr", title: this.doc?.m?.title || "API Specs", tip: this.file ? tilde(this.file.startsWith("/") ? this.file : `${this.root}/${this.file}`) : "",
      subtitle: this.file ? `${this.file}${this.doc?.m?.version ? ` · v${this.doc.m.version}` : ""}` : this.root ? tilde(this.root) : "",
      actions: [fileMenu, !this.tab && this.file ? u.openBig("api-big", () => openTab(this.file, this.root, this.on, null), "Open this API in a tab") : null,
        !this.tab ? u.button("api-rq", "API Client", () => this.openRequests(), { variant: "secondary", size: "sm", tip: "Call an API, like Postman or Bruno" }) : null,
        u.iconButton("api-refresh", "refresh", retry, { tip: "Read again", loading: this.loading })].filter(Boolean) });
    if (!this.tab) {
      root.child(head);
      if (this.loading && !this.doc) return root.child(u.state({ kind: "loading", title: "Looking for API files…" }));
      if (!this.files?.length) return root.child(u.empty({ icon: "api", title: "No API file here", body: "Looks for OpenAPI / Swagger files (oas.yaml, openapi.json…) in this project." }));
      if (this.doc?.error) return root.child(u.state({ kind: "error", title: "Can't show this file", body: this.doc.error, retry }));
      if (!this.doc) return root;
      return root.child(search).child(this.nav(t, u));
    }
    if (!this.doc) return root.child(u.state({ kind: "loading", title: "Reading the API file…" }));
    if (this.doc.error) return root.child(u.state({ kind: "error", title: "Can't show this file", body: this.doc.error, retry }));
    const left = v_flex().size_full().bg(t.surface).child(head).child(search).child(this.nav(t, u));
    return root.child(u.split("api-split", this.splitSt, left, this.detail(t, u)));
  }
}
