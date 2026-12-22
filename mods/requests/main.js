import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { theme, props, spaces, panes, focused, readTextFile, writeTextFile, home, run, shared, setShared, settings, notify, window } from "herdr";
import { tilde, ui, palette, G, GT, TYPE, ROW, RADIUS, splitState, shx, unix, fwd } from "./ui.js";
import { METHODS, newRequest, envPairs, resolve, curlConfig, curlCommand, redact, parseResponse, SEND } from "./lib.js";

// Requests: an HTTP client in a tab, saved per project folder.
//   left   the saved requests (every change saves itself)
//   right  method + URL, params / headers / auth / body, then the response
// {{name}} is filled from a .env file of the project at send time. Secrets typed as plain text stay in
// memory only (lib.redact); responses are never saved. Runs on this computer only.
// Other mods open a request here through shared("requests.open") (API "Try it", Dev ports).

const ICON = (n) => `mods/requests/icons/${n}.svg`;
const DIR = () => `${home()}/.cache/herdr-requests`;
const AREA = { params: "page: 1\n# limit: 20", headers: "Accept: application/json\nX-Api-Key: {{API_KEY}}", body: '{\n  "name": "…"\n}' };

function folder() {
  const s = spaces().find((x) => x.active);
  if (!s) return "";
  const ids = new Set(s.tabs.map((t) => t.id)), f = focused(), mine = panes().filter((p) => p.terminal && p.cwd && ids.has(p.tab));
  return fwd((mine.find((p) => p.pane === f?.pane) ?? mine[0])?.cwd ?? s.folder ?? "", s.machine);
}

export default class Requests extends View {
  init(_p, cx) {
    const p = props()?.requests;
    this.ctx = cx; this.root = p?.root || folder(); this.area = "params"; this.resTab = "body"; this.res = null; this.busy = false; this.envFiles = []; this.env = {};
    this.openRoot(this.root);
    this.split = splitState("requests", 260);
    this.url = InputState.new({ placeholder: "https://api.example.com/users   or   {{BASE_URL}}/users" });
    this.name = InputState.new({ placeholder: "Name" });
    this.text = TextareaState.new({ rows: 8 });
    this.token = InputState.new({ placeholder: "{{TOKEN}}" });
    this.user = InputState.new({ placeholder: "User" });
    this.pass = InputState.new({ placeholder: "{{PASSWORD}}" });
    const bind = (state, set) => state.on("change", (_e, cx) => { if (this.filling || !this.req) return; set(state.value()); this.save(); cx.notify(); });
    bind(this.url, (v) => { this.req.url = v; });
    bind(this.name, (v) => { this.req.name = v; });
    bind(this.text, (v) => { this.req[this.area] = v; });
    bind(this.token, (v) => { this.req.auth.token = v; });
    bind(this.user, (v) => { this.req.auth.user = v; });
    bind(this.pass, (v) => { this.req.auth.pass = v; });
    this.url.on("submit", (_e, cx) => this.send(cx));
    this.openN = 0;
    this.take();
    if (!this.req) this.select(this.list[0] ?? null);
    cx.timer.every(300, (cx) => { if (this.take()) cx.notify(); });
    cx.spawn(async (cx) => { await this.loadEnv(); cx.notify(); });
  }

  openRoot(root) {
    this.root = root; this.key = `requests.v1:${root}`;
    try { this.list = JSON.parse(localStorage.getItem(this.key) ?? "[]").map(newRequest); } catch { this.list = []; }
    this.envName = localStorage.getItem(`${this.key}:env`) ?? "";
  }

  // A request sent over by another mod: the same method and name opens the one already saved.
  take() {
    const m = shared("requests.open");
    if (!m || m.n === this.openN || Date.now() - m.n > 10000 || !this.isShown()) return false;
    this.openN = m.n;
    // one tab serves every project: a request from another folder switches to that folder's list
    if (m.root && m.root !== this.root) { this.openRoot(m.root); this.ctx.spawn(async (cx) => { await this.loadEnv(); cx.notify(); }); }
    const req = newRequest(m.req);
    let at = this.list.find((x) => x.name === req.name && x.method === req.method);
    if (!at) { this.list.unshift(req); at = req; }
    this.select(at); this.save();
    return true;
  }

  isShown() {
    const t = spaces().find((x) => x.active)?.tabs?.find((x) => x.active);
    return !!t && panes().some((p) => p.tab === t.id && p.mod === "requests");
  }

  select(req) {
    this.req = req; this.res = null; this.error = null; this.drop = false;
    this.fill();
  }
  fill() {
    const r = this.req;
    this.filling = true;
    this.url.set_value(r?.url ?? ""); this.name.set_value(r?.name ?? ""); this.text.set_value(r && this.area !== "auth" ? r[this.area] : "");
    this.token.set_value(r?.auth.token ?? ""); this.user.set_value(r?.auth.user ?? ""); this.pass.set_value(r?.auth.pass ?? "");
    this.filling = false;
  }
  save() { localStorage.setItem(this.key, JSON.stringify(this.list.slice(0, 200).map(redact))); }
  add(cx) { const r = newRequest({ name: "New request" }); this.list.unshift(r); this.select(r); this.save(); cx.notify(); }

  async loadEnv() {
    if (!this.root) return;
    const ls = await unix("ls", ["-1A", this.root]).catch(() => null);
    this.envFiles = (ls?.stdout ?? "").split("\n").filter((n) => /^\.env(\..+)?$/.test(n)).sort();
    if (!this.envFiles.includes(this.envName)) this.envName = this.envFiles[0] ?? "";
    await this.readEnv();
  }
  async readEnv() {
    const text = this.envName ? await readTextFile(`${this.root}/${this.envName}`).catch(() => null) : null;
    this.env = Object.fromEntries(envPairs(text).map((p) => [p.key, p.value]));
  }

  send(cx) {
    if (!this.req || this.busy) return;
    this.error = null; this.res = null;
    cx.spawn(async (cx) => {
      this.busy = true; cx.notify();
      const sent = this.req;
      try {
        await this.readEnv(); // the file may have changed since it was picked
        const { req, missing } = resolve(sent, this.env);
        if (missing.length) throw new Error(`Not set in ${this.envName || "any .env file"}: ${missing.join(", ")}`);
        const config = curlConfig(req), file = `${DIR()}/${Date.now()}-${Math.floor(Math.random() * 1e9)}.cfg`;
        // the folder is private, so the file holding the token is too
        const made = await shx(["-c", 'umask 077; mkdir -p "$1" && chmod 700 "$1"', "_", DIR()]);
        if (made.code !== 0) throw new Error("Could not create the private folder for the request.");
        await writeTextFile(file, config, null);
        const r = await shx(["-c", SEND, "_", file], { timeout: 45000 });
        if (r.code !== 0) throw new Error((r.stderr || `curl exited ${r.code}`).trim().slice(0, 300));
        if (this.req === sent) this.res = parseResponse(r.stdout);
      } catch (e) { if (this.req === sent) this.error = String(e?.message ?? e); }
      this.busy = false; cx.notify();
    });
  }

  copy(text, what, cx) { cx.write_to_clipboard(String(text)); notify({ title: "Copied", body: what, level: "info", timeout: 1200 }); }

  toNotes() {
    const r = this.req, res = this.res;
    setShared("notes.add", { n: Date.now(), space: spaces().find((s) => s.active)?.id, t: `API ${r.method} ${redact(r).url}${res ? ` → ${res.code} (${res.ms} ms)` : ""}`.slice(0, 500) });
    notify({ title: "Added to Notes", body: r.name, level: "info", timeout: 1500 });
  }

  methodColor(t, m) { return { GET: t.info, POST: t.success, PUT: t.warning, PATCH: t.warning, DELETE: t.danger }[m] ?? t.muted; }

  sidebar(t, u) {
    const rows = this.list.map((r, i) => u.sel(h_flex().id(`rq-${i}`).h(ROW.big).px(G - 6).gap(8).items_center().cursor_pointer().hover((x) => x.bg(u.rowSel)), r === this.req)
      .tooltip(r.url || r.name).on_click((_e, cx) => { this.select(r); cx.notify(); })
      .child(div().flex_none().w(46).text_size(TYPE.meta).font_semibold().text_color(this.methodColor(t, r.method)).child(r.method))
      .child(div().flex_1().min_w(0).truncate().child(r.name || r.url || "New request")));
    return v_flex().size_full().bg(t.surface)
      .child(u.header({ id: "rq-hdr", title: "Requests", subtitle: tilde(this.root) || "No folder", actions: [u.button("rq-new", "New", (cx) => this.add(cx), { size: "sm", variant: "primary" })] }))
      .child(v_flex().id("rq-list").flex_1().min_h(0).overflow_y_scrollbar().children(rows));
  }

  response(t, u) {
    const mono = settings().font_family;
    if (this.busy) return u.state({ kind: "loading", title: "Sending…" });
    if (this.error) return u.state({ kind: "error", title: "Not sent", body: this.error, retry: (cx) => this.send(cx) });
    const res = this.res;
    if (!res) return u.empty({ icon: "api", title: "No response yet", body: "Press Send or Enter in the URL box." });
    let body = res.body;
    if (/^\s*[[{]/.test(body)) { try { body = JSON.stringify(JSON.parse(body), null, 2); } catch {} }
    const all = (this.resTab === "body" ? body : res.headers).split("\n"), shown = all.slice(0, 400);
    const color = res.code < 300 ? t.success : res.code < 400 ? t.info : res.code < 500 ? t.warning : t.danger;
    return v_flex().flex_1().min_h(0)
      .child(h_flex().flex_none().px(GT).py(6).gap(10).items_center()
        .child(u.pill(String(res.code), { color }))
        .child(div().text_size(TYPE.meta).text_color(t.muted).child(`${res.ms} ms · ${res.size < 1024 ? `${res.size} B` : `${(res.size / 1024).toFixed(1)} KB`}`))
        .child(div().flex_1())
        .child(u.button("rs-body", "Body", (cx) => { this.resTab = "body"; cx.notify(); }, { size: "sm", variant: this.resTab === "body" ? "secondary" : "ghost" }))
        .child(u.button("rs-head", "Headers", (cx) => { this.resTab = "headers"; cx.notify(); }, { size: "sm", variant: this.resTab === "headers" ? "secondary" : "ghost" }))
        .child(u.button("rs-copy", "Copy", (cx) => this.copy(all.join("\n"), "Response", cx), { size: "sm", variant: "ghost", icon: "copy" })))
      .child(v_flex().id("rs-scroll").flex_1().min_h(0).overflow_y_scrollbar().px(GT).pb(12).font_family(mono).text_size(TYPE.mono)
        .children(shown.map((l) => div().whitespace_normal().child(l.slice(0, 2000) || " ")))
        .when(all.length > shown.length || res.size > 200000, (el) => el.child(div().pt(6).text_color(t.dim).child("Cut here. Copy takes what was read (up to 200 KB)."))));
  }

  editor(t, u) {
    const r = this.req, mono = settings().font_family;
    if (!r) return u.empty({ icon: "api", title: "No request yet", body: "Press New, or use “Try it” on an endpoint in the API panel.", cta: u.button("rq-first", "New request", (cx) => this.add(cx), { variant: "primary" }) });
    const menu = (id, label, items) => u.dropdown(id, "chevron-down", items, this.menu === id, (v, cx) => { this.menu = v ? id : null; cx.notify(); }, { label, anchor: "top_left", w: 180 });
    const area = (id, label) => ({ id, label, count: id === "auth" ? 0 : id === "body" ? +!!r.body.trim() : r[id].split("\n").filter((l) => l.trim() && !l.trim().startsWith("#")).length });
    const auth = v_flex().gap(8)
      .child(h_flex().gap(6).children(["none", "bearer", "basic"].map((a) => u.button(`au-${a}`, a[0].toUpperCase() + a.slice(1), (cx) => { r.auth.type = a; this.save(); cx.notify(); }, { size: "sm", variant: r.auth.type === a ? "secondary" : "ghost" }))))
      .when(r.auth.type === "bearer", (el) => el.child(u.field(Input, this.token, { icon: null })))
      .when(r.auth.type === "basic", (el) => el.child(u.field(Input, this.user, { icon: null })).child(u.field(Input, this.pass, { icon: null })))
      .when(r.auth.type !== "none", (el) => el.child(div().text_size(TYPE.meta).text_color(t.dim).whitespace_normal().child("Use {{NAME}} from your .env file. Plain secrets are not saved and are gone when the tab closes.")));
    return v_flex().size_full().min_w(0)
      .child(h_flex().flex_none().px(GT).pt(10).gap(8).items_center()
        .child(div().flex_1().min_w(0).child(u.field(Input, this.name, { icon: null, h: 28 })))
        .child(menu("rq-env", this.envName || "No .env", this.envFiles.length ? this.envFiles.map((f) => ({ id: f, label: f, on: f === this.envName, onClick: (cx) => { this.envName = f; localStorage.setItem(`${this.key}:env`, f); cx.spawn(async (cx) => { await this.readEnv(); cx.notify(); }); } })) : [{ title: "No .env file here" }]))
        .child(u.button("rq-curl", "Copy curl", (cx) => this.copy(curlCommand(r), "curl command ({{variables}} become $variables)", cx), { size: "sm", variant: "ghost", icon: "copy" }))
        .child(u.button("rq-note", "To Notes", () => this.toNotes(), { size: "sm", variant: "ghost", tip: "Save method, URL and status as a note of this space" }))
        .child(u.confirm("rq-del", "Delete", this.drop, (v, cx) => { this.drop = v; cx.notify(); }, (cx) => { this.list = this.list.filter((x) => x !== r); this.save(); this.select(this.list[0] ?? null); cx.notify(); })))
      .child(h_flex().flex_none().px(GT).py(8).gap(8).items_center()
        .child(menu("rq-method", r.method, METHODS.map((m) => ({ id: m, label: m, on: m === r.method, onClick: (cx) => { r.method = m; this.save(); cx.notify(); } }))))
        .child(div().flex_1().min_w(0).child(u.field(Input, this.url, { icon: null })))
        .child(u.button("rq-send", "Send", (cx) => this.send(cx), { variant: "primary", disabled: this.busy })))
      .child(u.tabs([area("params", "Params"), area("headers", "Headers"), area("auth", "Auth"), area("body", "Body")], this.area, (id, cx) => { this.area = id; this.fill(); cx.notify(); }, "rqa").px(GT))
      .child(div().flex_none().px(GT).h(180).child(this.area === "auth" ? auth : Textarea.new(this.text).h(176).px(10).py(8).rounded(RADIUS.control).bg(u.soft).font_family(mono).text_size(TYPE.mono).text_color(t.foreground)))
      .child(div().flex_none().px(GT).text_size(TYPE.meta).text_color(t.dim).child(this.area === "body" ? "Sent as typed; JSON gets its Content-Type." : this.area === "auth" ? "" : `One per line, like ${AREA[this.area].split("\n")[0]}. Start a line with # to switch it off.`))
      .child(div().flex_none().mt(8).h(1).bg(t.border))
      .child(this.response(t, u));
  }

  render() {
    const t = palette(theme()), u = ui(t, ICON);
    return v_flex().id("requests").size_full().bg(t.background).text_color(t.foreground).text_size(TYPE.body)
      .child(u.progress(this.busy))
      .child(u.split("rq-split", this.split, this.sidebar(t, u), this.editor(t, u)));
  }
}
