import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { theme, checking, props, spaces, panes, focused, readTextFile, writeTextFile, home, run, shared, setShared, settings, notify, nextCommand } from "herdr";
import { tilde, ui, palette, mix, GT, TYPE, ROW, RADIUS, ICO, splitState, shx, unix, keyOf, fwd, localStore } from "./ui.js";
import { METHODS, newRequest, envPairs, resolve, curlConfig, curlCommand, redact, redactUrl, resanitize, sharedStore, migrate, recover, STRAY_SH, isBlank, isLocal, assertions, exportCollection, importCollection, parseResponse, parseCurl, toRows, fromRows, pathNames, lines, SEND } from "./lib.js";

// API Client: a Bruno-like HTTP client in a tab, opened from the API panel ("API Client" / "Try it"),
// a port in Dev, or the command palette. Requests are saved per project folder.
//   strip  Overview (everything saved: search, folders, import/export) · Environments (.env keys) · one tab per open request · +
//   left   method + URL (a pasted curl command is taken apart), Params / Body / Headers / Auth / Vars / Tests / Docs / Settings / History
//   right  the response, with the Tests results
// {{name}} comes from the request's Vars, then from its .env file (its own pick, else the one shared with the Dev panel,
// shared("env.selected")). Secrets typed as plain text stay in memory only (lib.redact); response bodies are never saved.
// Runs on this computer only.

const ICON = (n) => `mods/requests/icons/${n}.svg`;
const DIR = () => `${home()}/.cache/herdr-requests`;
const AREAS = [["params", "Params"], ["body", "Body"], ["headers", "Headers"], ["auth", "Auth"], ["vars", "Vars"], ["tests", "Tests"], ["docs", "Docs"], ["settings", "Settings"], ["history", "History"]];
const TABLES = ["params", "headers", "vars"], TEXTS = ["body", "docs", "tests"]; // areas the textarea edits
const COLLECTION = "api-collection.json", NARROW = 1000; // px: below this the two columns don't fit
const HINT = { params: "Query parameters, added to the URL.", headers: "Sent with the request.", vars: "Values for {{name}} in this request only; they win over .env." };
const NAME_W = 200, TAB_MAX = 200, ROWS = 30, PATHS = 8; // table rows and path values with their own inputs; longer lists use Bulk Edit
const stamp = (at) => { const d = new Date(at), p = (n) => String(n).padStart(2, "0"); return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const store = sharedStore(shared, setShared); // every saved request, redacted; see lib.sharedStore
const json = (k, or) => { try { return JSON.parse(store.getItem(k) ?? "null") ?? or; } catch { return or; } };

function folder() {
  const s = spaces().find((x) => x.active);
  if (!s) return "";
  const ids = new Set(s.tabs.map((t) => t.id)), f = focused(), mine = panes().filter((p) => p.terminal && p.cwd && ids.has(p.tab));
  return fwd((mine.find((p) => p.pane === f?.pane) ?? mine[0])?.cwd ?? s.folder ?? "", s.machine);
}
// One collection per repository, whichever of its folders the request came from.
async function repoTop(dir) {
  const r = dir ? await shx(["-c", 'cd "$1" && git rev-parse --show-toplevel', "_", dir], { timeout: 4000 }).catch(() => null) : null;
  return (r?.code === 0 && fwd(r.stdout.trim())) || dir;
}

export default class Client extends View {
  init(_p, cx) {
    const p = props()?.requests ?? {};
    this.ctx = cx; this.area = "params"; this.resTab = "body"; this.busy = null; this.res = new Map(); this.err = new Map(); this.envFiles = []; this.env = {};
    migrate(localStorage, store); resanitize(store); // older data moves over and goes through today's redaction
    // once: collections an older version left in other mods' stores
    if (!store.getItem("recovered") && !checking()) cx.spawn(async (cx) => {
      const r = await shx(["-c", STRAY_SH], { timeout: 10000 }).catch(() => null);
      if (r?.code !== 0) return;
      recover(r.stdout, store); store.setItem("recovered", "1"); this.refresh(); cx.notify();
    });
    this.drafts = new Set(); this.refused = new Set(); this.warn = null; this.overwrite = null; this.wiping = false; this.q = "";
    this.mem = new Map(); this.list = []; this.openIds = []; this.view = "overview"; this.rows = []; this.pathShown = []; this.bulk = false;
    this.makePool();
    this.split = splitState(localStore(cx), "api-client", 640);
    this.url = InputState.new({ placeholder: "Enter URL or paste a cURL command" });
    this.name = InputState.new({ placeholder: "Name" });
    this.folderBox = InputState.new({ placeholder: "Folder" });
    this.search = InputState.new({ placeholder: "Search name, URL, method or folder" });
    this.search.on("change", (_e, cx) => { this.q = this.search.value(); cx.notify(); });
    this.text = TextareaState.new({ rows: 14 });
    this.timeout = InputState.new({ placeholder: "30" });
    this.token = InputState.new({ placeholder: "{{TOKEN}}" });
    this.user = InputState.new({ placeholder: "User" });
    this.pass = InputState.new({ placeholder: "{{PASSWORD}}" });
    const bind = (state, set) => state.on("change", (_e, cx) => { if (this.filling || !this.req) return; set(state.value(), cx); cx.notify(); });
    bind(this.url, (v) => {
      const pasted = parseCurl(v);
      if (pasted) {
        const { warnings, auth, settings: set, ...fields } = pasted;
        Object.assign(this.req, fields, { auth: { ...this.req.auth, ...auth }, settings: { ...this.req.settings, ...set } });
        this.warn = warnings.length ? { id: this.req.id, text: `Pasted curl: ${warnings.join(" · ")}` } : null;
        this.save(); this.fill(); return;
      }
      this.req.url = v; this.save();
      if (pathNames(v).slice(0, PATHS).join() !== this.pathShown.join()) { this.filling = true; this.buildPath(); this.filling = false; }
    });
    bind(this.name, (v) => { this.req.name = v; this.save(); });
    bind(this.folderBox, (v) => { this.req.folder = v; this.save(); });
    // only the areas the textarea really edits: a late event must never blank params or auth
    bind(this.text, (v) => { if (TEXTS.includes(this.area) || (this.bulk && TABLES.includes(this.area))) { this.req[this.area] = v; this.save(); } });
    bind(this.timeout, (v) => { this.req.settings.timeout = +v || 30; this.save(); });
    bind(this.token, (v) => { this.req.auth.token = v; this.save(); });
    bind(this.user, (v) => { this.req.auth.user = v; this.save(); });
    bind(this.pass, (v) => { this.req.auth.pass = v; this.save(); });
    this.url.on("submit", (_e, cx) => this.send(cx));
    this.kb = cx.focus_handle();
    this.openN = shared("requests.open")?.n; this.keyN = shared("requests.key")?.n; this.rev = shared("requests.rev");
    cx.timer.every(300, (cx) => { if (this.poll(cx)) cx.notify(); });
    cx.spawn(async () => { for (;;) { const command = await nextCommand(); setShared("requests.key", { command, n: Date.now() }); } });
    cx.spawn(async (cx) => {
      await this.openRoot(await repoTop(p.root || folder()));
      if (p.req) this.openReq(p.req);
      cx.notify();
    });
  }

  // ---- storage: every write reads the disk first, so two tabs never wipe each other ----------------
  disk() { return json(this.key, []).map(newRequest); }
  write(list) { store.setItem(this.key, JSON.stringify(list.slice(0, 200))); this.rev = Date.now(); setShared("requests.rev", this.rev); this.refresh(); }
  // what was typed here (secrets included) wins over the redacted copy on disk
  refresh() { this.list = [...this.disk().map((r) => this.mem.get(r.id) ?? r), ...[...this.drafts].map((id) => this.mem.get(id))]; this.openIds = this.openIds.filter((id) => this.list.some((r) => r.id === id)); }
  save(req = this.req) {
    if (!req) return;
    this.mem.set(req.id, req);
    if (this.drafts.has(req.id)) { if (isBlank(req)) return this.refresh(); this.drafts.delete(req.id); } // an untouched “Untitled” is never written
    const list = this.disk(), at = list.findIndex((r) => r.id === req.id), kept = redact(req);
    if (at < 0) list.unshift(kept); else list[at] = kept;
    this.write(list);
  }
  remember() { store.setItem(`${this.key}:open`, JSON.stringify({ ids: this.openIds, view: this.view, area: this.area })); }
  get req() { return this.list.find((r) => r.id === this.view) ?? null; }

  async openRoot(root) {
    this.root = root; this.key = `requests.v1:${root}`; this.mem = new Map(); this.drafts = new Set(); this.overwrite = null; this.wiping = false;
    const o = json(`${this.key}:open`, {});
    this.openIds = o.ids ?? []; this.area = o.area ?? "params";
    this.refresh();
    this.envName = shared("env.selected")?.[root] ?? store.getItem(`${this.key}:env`) ?? "";
    await this.loadEnv();
    this.show(o.view === "env" || this.openIds.includes(o.view) ? o.view : "overview");
  }

  show(view) {
    this.view = view; this.menu = null; this.drop = false;
    if (this.req && !this.openIds.includes(view)) this.openIds.push(view);
    this.fill(); this.remember();
  }
  openReq(wanted) {
    const req = newRequest(wanted);
    let at = req.name && this.list.find((x) => x.name === req.name && x.method === req.method);
    if (!at) { this.save(req); at = req; }
    this.show(at.id);
  }
  add() { const r = newRequest({ name: "Untitled" }); this.drafts.add(r.id); this.save(r); this.show(r.id); }
  duplicate(r) { const c = newRequest({ ...JSON.parse(JSON.stringify(r)), id: "", name: `${r.name || "Untitled"} copy`, history: [] }); this.save(c); this.show(c.id); }
  closeTab(id) {
    const at = this.openIds.indexOf(id);
    this.openIds.splice(at, 1);
    if (this.drafts.delete(id)) { this.mem.delete(id); this.refresh(); }
    if (this.view === id) this.show(this.openIds[Math.max(0, at - 1)] ?? "overview"); else this.remember();
  }
  remove(id) { this.mem.delete(id); this.drafts.delete(id); this.write(this.disk().filter((r) => r.id !== id)); this.show(this.view === id ? "overview" : this.view); }

  // ---- the collection as a file in the repo, and forgetting everything ----------------------------
  exportFile(cx) {
    cx.spawn(async (cx) => {
      const file = `${this.root}/${COLLECTION}`, text = exportCollection(this.list.filter((r) => !this.drafts.has(r.id)));
      try {
        const old = await readTextFile(file);
        if (old !== null && old !== text) this.overwrite = { old, text }; // asked first, never silently
        else await this.writeCollection(text, old);
      } catch (e) { notify({ title: "Not exported", body: String(e?.message ?? e), level: "error" }); }
      cx.notify();
    });
  }
  async writeCollection(text, old) {
    this.overwrite = null;
    if (old !== text) await writeTextFile(`${this.root}/${COLLECTION}`, text, old);
    notify({ title: "Exported", body: `${COLLECTION}: secrets are {{variables}}. Look it over before you commit it.`, level: "success", timeout: 4000 });
  }
  importFile(cx) {
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(`${this.root}/${COLLECTION}`);
        if (text === null) throw new Error(`No ${COLLECTION} in this folder.`);
        const mine = this.disk(), { add, same, bad } = importCollection(text, mine);
        if (mine.length + add.length > 200) throw new Error("That would be more than 200 saved requests.");
        this.write([...mine, ...add.map((r) => redact(r))]);
        notify({ title: `Imported ${add.length}`, body: [same && `${same} already here`, bad && `${bad} unreadable`].filter(Boolean).join(" · ") || COLLECTION, level: "info", timeout: 3000 });
      } catch (e) { notify({ title: "Not imported", body: String(e?.message ?? e), level: "error" }); }
      cx.notify();
    });
  }
  wipe() {
    setShared("requests.store", {});
    this.mem.clear(); this.drafts.clear(); this.res.clear(); this.err.clear(); this.openIds = []; this.wiping = false;
    setShared("requests.open", { n: 0 });
    this.write([]); this.show("overview");
    notify({ title: "Deleted", body: "Every saved API request on this computer", level: "info", timeout: 2500 });
  }

  isShown() {
    const t = spaces().find((x) => x.active)?.tabs?.find((x) => x.active);
    return !!t && panes().some((p) => p.tab === t.id && p.mod === "requests");
  }
  poll(cx) {
    let changed = false;
    const rev = shared("requests.rev");
    if (this.key && rev !== this.rev) { this.rev = rev; this.refresh(); changed = true; }
    const picked = shared("env.selected")?.[this.root];
    if (picked && picked !== this.envName && picked !== this.lastPick) { // picked in the Dev panel
      this.lastPick = picked; this.envName = picked;
      cx.spawn(async (cx) => { await this.loadEnv(); cx.notify(); });
    }
    if (!this.key || !this.isShown()) return changed;
    const k = shared("requests.key");
    if (k && k.n !== this.keyN) { this.keyN = k.n; this.command(k.command, cx); changed = true; }
    const m = shared("requests.open");
    if (m && m.n !== this.openN && Date.now() - m.n < 10000) {
      this.openN = m.n; changed = true;
      cx.spawn(async (cx) => {
        const root = await repoTop(m.root || this.root);
        if (root !== this.root) await this.openRoot(root);
        if (m.req) this.openReq(m.req);
        cx.notify();
      });
    }
    return changed;
  }
  command(name, cx) {
    if (name === "send") this.send(cx);
    if (name === "new") this.add();
    if (name === "environments") this.show("env");
    cx.notify();
  }

  // ---- editor state -----------------------------------------------------------------------------
  // Inputs can only be made in init or an event, never after an await: so a fixed set, filled per table.
  makePool() {
    const input = (hint) => InputState.new({ placeholder: hint });
    this.cells = Array.from({ length: ROWS }, () => ({ n: input("Name"), v: input("Value"), d: input("Description") }));
    this.cells.forEach((c, i) => { for (const s of [c.n, c.v, c.d]) s.on("change", (_e, cx) => this.typed(i, cx)); });
    this.paths = Array.from({ length: PATHS }, () => input("Value"));
    this.paths.forEach((v, i) => v.on("change", (_e, cx) => {
      const req = this.req, name = req && !this.filling ? pathNames(req.url)[i] : null;
      if (!name) return;
      const now = new Map(lines(req.path)); now.set(name, v.value());
      req.path = [...now].map(([k, x]) => `${k}: ${x}`).join("\n"); this.save(); cx.notify();
    }));
  }
  typed(i, cx) {
    const row = this.rows[i], c = this.cells[i];
    if (this.filling || !row || !this.req) return;
    const key = `${this.area}:${c.n.value()}`;
    if (c.d.value()) this.req.desc[key] = c.d.value(); else delete this.req.desc[key];
    this.writeRows();
    // typing in the last, empty row adds the next one
    if (i === this.rows.length - 1 && i + 1 < ROWS && (c.n.value() || c.v.value())) { this.rows.push({ on: true }); this.setRow(i + 1, "", "", ""); }
    cx.notify();
  }
  setRow(i, name, value, desc) { const c = this.cells[i]; c.n.set_value(name); c.v.set_value(value); c.d.set_value(desc); }
  writeRows() {
    this.req[this.area] = fromRows(this.rows.map((r, i) => ({ on: r.on, name: this.cells[i].n.value(), value: this.cells[i].v.value() })));
    this.save();
  }
  buildPath() {
    const given = new Map(lines(this.req?.path));
    this.pathShown = pathNames(this.req?.url).slice(0, PATHS);
    this.pathShown.forEach((name, i) => this.paths[i].set_value(given.get(name) ?? ""));
  }
  fill() {
    const r = this.req, was = this.filling;
    this.filling = true;
    this.url.set_value(r?.url ?? ""); this.name.set_value(r?.name ?? ""); this.folderBox.set_value(r?.folder ?? "");
    this.text.set_value(r && (TEXTS.includes(this.area) || (this.bulk && TABLES.includes(this.area))) ? r[this.area] : "");
    this.timeout.set_value(String(r?.settings.timeout ?? 30));
    this.token.set_value(r?.auth.token ?? ""); this.user.set_value(r?.auth.user ?? ""); this.pass.set_value(r?.auth.pass ?? "");
    this.rows = [];
    const all = r && TABLES.includes(this.area) ? toRows(r[this.area]) : [];
    if (all.length >= ROWS && !this.bulk) { this.bulk = true; this.text.set_value(r[this.area]); } // too long for the table
    if (r && TABLES.includes(this.area) && !this.bulk) [...all, { on: true, name: "", value: "" }].forEach((row, i) => { this.rows.push({ on: row.on }); this.setRow(i, row.name, row.value, r.desc[`${this.area}:${row.name}`] ?? ""); });
    this.buildPath();
    this.filling = was;
  }
  setArea(area) { this.area = area; this.bulk = false; this.fill(); this.remember(); }

  // ---- env and sending --------------------------------------------------------------------------
  async loadEnv() {
    const ls = this.root ? await unix("ls", ["-1A", this.root]).catch(() => null) : null;
    this.envFiles = (ls?.stdout ?? "").split("\n").filter((n) => /^\.env(\..+)?$/.test(n)).sort();
    // the Dev panel may have picked a file in a subfolder of the repo ("services/api/.env"): offer it too
    const deeper = [shared("env.selected")?.[this.root], this.envName].filter((n) => n?.includes("/"));
    for (const n of new Set(deeper)) if ((await readTextFile(`${this.root}/${n}`).catch(() => null)) !== null) this.envFiles.push(n);
    if (!this.envFiles.includes(this.envName)) this.envName = this.envFiles[0] ?? "";
    await this.readEnv();
  }
  async envOf(name) {
    const text = name ? await readTextFile(`${this.root}/${name}`).catch(() => null) : null;
    return text === null ? null : Object.fromEntries(envPairs(text).map((p) => [p.key, p.value]));
  }
  async readEnv() { this.env = (await this.envOf(this.envName)) ?? {}; }
  // the folder's choice, shared with the Dev panel
  pickEnv(name, cx) {
    this.envName = this.lastPick = name; setShared("env.selected", { ...(shared("env.selected") ?? {}), [this.root]: name });
    cx.spawn(async (cx) => { await this.readEnv(); cx.notify(); });
  }

  send(cx) {
    const sent = this.req;
    if (!sent || this.busy) return;
    this.busy = sent.id; this.res.delete(sent.id); this.err.delete(sent.id); this.refused.delete(sent.id);
    cx.spawn(async (cx) => {
      try {
        const name = sent.env || this.envName, env = await this.envOf(name); // read now: the file may have changed
        // never fall back to another environment than the one this request names
        if (sent.env && !env) throw new Error(`${sent.env} is not in this folder. Pick another environment for this request.`);
        const { req, missing } = resolve(sent, env ?? {});
        if (missing.length) throw new Error(`No value for: ${missing.join(", ")} (Vars, Params or ${name || "a .env file"})`);
        const config = curlConfig(req), file = `${DIR()}/${Date.now()}-${Math.floor(Math.random() * 1e9)}.cfg`;
        // the folder is private, so the file holding the token is too
        const made = await shx(["-c", 'umask 077; mkdir -p "$1" && chmod 700 "$1"', "_", DIR()]);
        if (made.code !== 0) throw new Error("Could not create the private folder for the request.");
        await writeTextFile(file, config, null);
        const r = await shx(["-c", SEND, "_", file], { timeout: (sent.settings.timeout + 15) * 1000 });
        if (r.code === 7 && isLocal(req.url)) this.refused.add(sent.id);
        if (r.code !== 0) throw new Error((r.stderr || `curl exited ${r.code}`).trim().slice(0, 300));
        const res = parseResponse(r.stdout);
        res.checks = assertions(req.tests, res);
        this.res.set(sent.id, res);
        sent.history = [{ at: Date.now(), code: res.code, ms: res.ms, method: sent.method, url: redactUrl(sent.url) }, ...sent.history].slice(0, 20);
        if (this.disk().some((x) => x.id === sent.id)) this.save(sent); // not if it was deleted meanwhile
      } catch (e) { this.err.set(sent.id, String(e?.message ?? e)); }
      this.busy = null; cx.notify();
    });
    cx.notify();
  }

  copy(text, what, cx) { cx.write_to_clipboard(String(text)); notify({ title: "Copied", body: what, level: "info", timeout: 1200 }); }
  toNotes() {
    const r = this.req, res = this.res.get(r.id);
    setShared("notes.add", { n: Date.now(), space: spaces().find((s) => s.active)?.id, t: `API ${r.method} ${redact(r).url}${res ? ` → ${res.code} (${res.ms} ms)` : ""}`.slice(0, 500) });
    notify({ title: "Added to Notes", body: r.name, level: "info", timeout: 1500 });
  }

  // ---- render -----------------------------------------------------------------------------------
  color(t, m) { return { GET: t.success, POST: t.warning, PUT: t.info, PATCH: t.ai, DELETE: t.danger }[m] ?? t.muted; }
  method(t, m, w) { return div().flex_none().when(!!w, (el) => el.w(w)).text_size(TYPE.meta).font_semibold().text_color(this.color(t, m)).child(m); }
  menuButton(t, u, id, label, items, w = 180) {
    const set = (v, cx) => { this.menu = v ? id : null; cx.notify(); };
    const trigger = h_flex().id(`${id}-btn`).flex_none().h(24).px(8).gap(5).items_center().rounded(RADIUS.control).cursor_pointer().hover((s) => s.bg(u.soft))
      .child(label).child(u.ico("chevron-down", ICO.inline).text_color(t.dim));
    return u.popover(id, trigger, u.menuList(`${id}-menu`, items, (cx) => set(false, cx), w), this.menu === id, set, { anchor: "top_left" });
  }

  strip(t, u) {
    const chip = (id, label, extra = {}) => {
      const on = this.view === id;
      return h_flex().id(`tb-${id}`).flex_none().h(32).max_w(TAB_MAX).px(12).gap(7).items_center().cursor_pointer().rounded_t(RADIUS.control)
        .bg(on ? t.surface : t.background).text_color(on ? t.foreground : t.muted).hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.show(id); cx.notify(); })
        .when(!!extra.method, (el) => el.child(this.method(t, extra.method)))
        .child(div().min_w(0).truncate().child(label))
        .when(!!extra.close, (el) => el.child(u.iconButton(`x-${id}`, "close", (cx) => { cx.stop_propagation?.(); this.closeTab(id); cx.notify(); }, { tip: "Close the tab (the request stays saved)" })));
    };
    return h_flex().id("tab-strip").flex_none().flex_wrap().px(12).pt(8).gap(4).items_end().border_b(1).border_color(t.border)
      .child(chip("overview", "Overview")).child(chip("env", "Environments"))
      .children(this.openIds.map((id) => { const r = this.list.find((x) => x.id === id); return r ? chip(id, r.name || "Untitled", { method: r.method, close: true }) : null; }).filter(Boolean))
      .child(div().flex_none().pb(4).child(u.iconButton("tab-add", "plus", (cx) => { this.add(); cx.notify(); }, { tip: "New (a saved API call)" })));
  }

  overview(t, u) {
    const words = this.q.trim().toLowerCase().split(/\s+/).filter(Boolean), saved = this.list.filter((r) => !this.drafts.has(r.id));
    const found = saved.filter((r) => words.every((w) => `${r.method} ${r.name} ${r.url} ${r.folder}`.toLowerCase().includes(w)));
    const folders = [...new Set(found.map((r) => r.folder.trim()))].sort(); // "" (no folder) first
    const row = (r) => u.sel(h_flex().id(`ov-${r.id}`).h(ROW.big).px(GT - 6).gap(10).items_center().cursor_pointer().hover((x) => x.bg(u.rowSel)), false)
      .on_click((_e, cx) => { this.show(r.id); cx.notify(); })
      .child(this.method(t, r.method, 56))
      .child(div().flex_none().max_w("35%").truncate().child(r.name || "Untitled"))
      .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(r.url))
      .child(u.iconButton(`dup-${r.id}`, "copy", (cx) => { this.duplicate(r); cx.notify(); }, { tip: "Duplicate" }))
      .child(u.iconButton(`rm-${r.id}`, "trash", (cx) => { this.deleting = r.id; cx.notify(); }, { tip: "Delete" }))
      .when(this.deleting === r.id, (el) => el.child(u.confirm(`rmy-${r.id}`, "Delete", true, () => { this.deleting = null; }, (cx) => { this.remove(r.id); cx.notify(); })));
    const rows = folders.flatMap((f) => [...(f ? [u.section(f, { id: `fold-${f}`, count: found.filter((r) => r.folder.trim() === f).length })] : []), ...found.filter((r) => r.folder.trim() === f).map(row)]);
    const small = (id, label, onClick, tip) => u.button(id, label, onClick, { size: "sm", variant: "ghost", tip });
    return v_flex().flex_1().min_h(0)
      .child(u.header({ id: "ov-hdr", title: "API Client", subtitle: tilde(this.root) || "No folder", actions: [u.button("ov-new", "New", (cx) => { this.add(); cx.notify(); }, { size: "sm", variant: "primary" })] }))
      .child(h_flex().flex_none().flex_wrap().px(GT).pb(8).gap(8).items_center()
        .child(div().flex_1().min_w(200).child(u.field(Input, this.search, { h: 28 })))
        .child(small("ov-import", "Import", (cx) => this.importFile(cx), `Add the requests in ${COLLECTION} of this folder`))
        .child(small("ov-export", "Export", (cx) => this.exportFile(cx), `Write ${COLLECTION} in this folder, secrets as {{variables}}`))
        .child(u.confirm("ov-wipe", "Delete all local API data", this.wiping, (v, cx) => { this.wiping = v; cx.notify(); }, (cx) => { this.wipe(); cx.notify(); }, { tip: "Saved requests and history of every project on this computer" })))
      .when(!!this.overwrite, (el) => el.child(h_flex().flex_none().px(GT).pb(8).gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(TYPE.meta).text_color(t.warning).whitespace_normal().child(`${COLLECTION} is already there and differs.`))
        .child(u.button("ov-over", "Overwrite", (cx) => { const { old, text } = this.overwrite; cx.spawn(async (cx) => { try { await this.writeCollection(text, old); } catch (e) { notify({ title: "Not exported", body: String(e?.message ?? e), level: "error" }); } cx.notify(); }); cx.notify(); }, { size: "sm", variant: "danger" }))
        .child(small("ov-keep", "Cancel", (cx) => { this.overwrite = null; cx.notify(); }))))
      .child(v_flex().id("ov-list").flex_1().min_h(0).overflow_y_scrollbar().pb(12).children(rows)
        .when(!rows.length, (el) => el.child(u.empty({ icon: "api", title: saved.length ? "No match" : "Nothing saved yet", body: saved.length ? "Try another word." : "Press New, paste a cURL command into the URL box, or use “Try it” in the API panel." }))));
  }

  environments(t, u) {
    const mono = settings().font_family, keys = Object.entries(this.env);
    return v_flex().flex_1().min_h(0)
      .child(u.header({ id: "env-hdr", title: "Environments", subtitle: this.envName ? `${this.envName} fills {{name}}` : "No .env file in this folder",
        actions: [this.envName ? u.button("env-open", "Open file", () => run("tab.new", { name: this.envName, mod: "code-editor", props: { file: `${this.root}/${this.envName}`, root: this.root, on: null } }), { size: "sm", variant: "ghost", icon: "open" }) : null,
          u.iconButton("env-reload", "refresh", (cx) => cx.spawn(async (cx) => { await this.loadEnv(); cx.notify(); }), { tip: "Read again" })].filter(Boolean) }))
      .child(h_flex().flex_none().px(GT).pb(8).gap(6).flex_wrap().children(this.envFiles.map((f) => u.button(`env-${f}`, f, (cx) => this.pickEnv(f, cx), { size: "sm", variant: f === this.envName ? "secondary" : "ghost" }))))
      .child(v_flex().id("env-keys").flex_1().min_h(0).overflow_y_scrollbar().px(GT).pb(12).font_family(mono).text_size(TYPE.mono)
        .children(keys.map(([k, v]) => h_flex().h(ROW.list).gap(12).items_center().child(div().w(NAME_W).flex_none().truncate().child(k)).child(div().text_color(t.dim).child(v ? "••••••" : "empty")))));
  }

  table(t, u) {
    const cell = (state, w) => div().when(!!w, (el) => el.w(w).flex_none()).when(!w, (el) => el.flex_1().min_w(0)).h_full().px(4).border_l(1).border_color(u.line)
      .child(Input.new(state).w_full().h_full().text_size(TYPE.body).text_color(t.foreground));
    const head = (label, w) => div().when(!!w, (el) => el.w(w).flex_none()).when(!w, (el) => el.flex_1()).px(10).border_l(1).border_color(u.line).font_semibold().child(label);
    return v_flex().flex_none().rounded(RADIUS.control).border_1().border_color(u.line).overflow_hidden()
      .child(h_flex().h(ROW.big).items_center().child(div().w(34).flex_none()).child(head("Name", NAME_W)).child(head("Value")).child(head("Description", NAME_W)).child(div().w(30).flex_none()))
      .children(this.rows.map((r, i) => h_flex().h(ROW.big).items_center().border_t(1).border_color(u.line)
        .child(div().w(34).flex_none().flex().justify_center().child(div().id(`on-${i}`).size(14).rounded(3).border_1().border_color(r.on ? t.accent : t.dim).bg(r.on ? t.accent : t.background).cursor_pointer().flex().items_center().justify_center()
          .on_click((_e, cx) => { r.on = !r.on; this.writeRows(); cx.notify(); }).child(r.on ? svg(ICON("check")).size(10).text_color(t.background) : "")))
        .child(cell(this.cells[i].n, NAME_W)).child(cell(this.cells[i].v)).child(cell(this.cells[i].d, NAME_W))
        .child(div().w(30).flex_none().when(i < this.rows.length - 1, (el) => el.child(u.iconButton(`del-${i}`, "close", (cx) => { this.req[this.area] = fromRows(this.rows.map((x, k) => ({ on: x.on, name: this.cells[k].n.value(), value: this.cells[k].v.value() })).filter((_, k) => k !== i)); this.save(); this.fill(); cx.notify(); }, { tip: "Remove" }))))));
  }

  areaBody(t, u) {
    const r = this.req, mono = settings().font_family;
    const hint = (s) => div().flex_none().text_size(TYPE.meta).text_color(t.dim).whitespace_normal().child(s);
    const title = (s) => div().flex_none().text_color(t.muted).child(s);
    const area = (h) => Textarea.new(this.text).h(h).flex_none().px(10).py(8).rounded(RADIUS.control).bg(u.soft).font_family(mono).text_size(TYPE.mono).text_color(t.foreground);
    const out = v_flex().id("area").flex_1().min_h(0).overflow_y_scrollbar().px(GT).py(12).gap(8);
    if (TABLES.includes(this.area)) {
      out.child(title(this.area === "params" ? "Query" : this.area === "headers" ? "Headers" : "Variables"))
        .child(this.bulk ? area(260) : this.table(t, u))
        .child(h_flex().flex_none().gap(8).child(div().flex_1().child(hint(this.bulk ? "One “name: value” per line; # switches a line off." : HINT[this.area])))
          .child(u.link("bulk", this.bulk ? "Table" : "Bulk Edit", (cx) => { this.bulk = !this.bulk; this.fill(); cx.notify(); })));
      if (this.area === "params" && this.pathShown.length) out.child(div().h(8)).child(title("Path"))
        .children(this.pathShown.map((name, i) => h_flex().flex_none().gap(8).items_center().child(div().w(NAME_W).flex_none().truncate().font_family(mono).child(name)).child(div().flex_1().min_w(0).child(u.field(Input, this.paths[i], { icon: null, h: 28 })))));
      return out;
    }
    if (this.area === "body") return out.child(area(320)).child(h_flex().flex_none().gap(8).child(div().flex_1().child(hint("Sent as typed. JSON gets its Content-Type.")))
      .child(u.link("pretty", "Prettify JSON", (cx) => { try { r.body = JSON.stringify(JSON.parse(r.body), null, 2); this.save(); this.fill(); } catch { notify({ title: "Not valid JSON", body: r.name, level: "warning", timeout: 2000 }); } cx.notify(); })))
      .child(u.toggle("nobody", "Don't save this body on disk", r.noBody, (cx) => { r.noBody = !r.noBody; this.save(); cx.notify(); }))
      .child(hint("Secret-looking fields are never saved. Switch this on when the body holds personal or secret data under other names."));
    if (this.area === "tests") return out.child(area(200)).child(hint("Checked after each Send, one per line:  status = 200  ·  time < 500  ·  body contains ok  ·  json data.items.0.id = 5   (# switches a line off)"));
    if (this.area === "docs") return out.child(area(320)).child(hint("Notes about this call, saved with it."));
    if (this.area === "auth") return out
      .child(h_flex().flex_none().gap(6).children(["none", "bearer", "basic"].map((a) => u.button(`au-${a}`, a[0].toUpperCase() + a.slice(1), (cx) => { r.auth.type = a; this.save(); cx.notify(); }, { size: "sm", variant: r.auth.type === a ? "secondary" : "ghost" }))))
      .when(r.auth.type === "bearer", (el) => el.child(u.field(Input, this.token, { icon: null })))
      .when(r.auth.type === "basic", (el) => el.child(u.field(Input, this.user, { icon: null })).child(u.field(Input, this.pass, { icon: null })))
      .when(r.auth.type !== "none", (el) => el.child(hint("Use {{NAME}} from your .env file. Plain secrets are not saved and are gone when the tab closes.")));
    if (this.area === "settings") return out.child(title("Timeout (seconds)")).child(div().flex_none().w(120).child(u.field(Input, this.timeout, { icon: null, h: 28 })))
      .child(div().h(4)).child(u.toggle("follow", "Follow redirects", r.settings.follow, (cx) => { r.settings.follow = !r.settings.follow; this.save(); cx.notify(); }))
      .child(hint("Off: a redirect is shown, not followed. On: your own headers (an API key, say) also go to where it redirects."));
    return out.children(r.history.map((h, i) => h_flex().flex_none().h(ROW.list).gap(10).items_center()
      .child(div().w(80).flex_none().text_size(TYPE.meta).text_color(t.dim).child(stamp(h.at))).child(this.method(t, h.method, 56))
      .child(div().w(36).flex_none().text_color(h.code < 400 ? t.success : t.danger).child(String(h.code)))
      .child(div().w(60).flex_none().text_size(TYPE.meta).text_color(t.muted).child(`${h.ms} ms`))
      .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(h.url))))
      .when(!r.history.length, (el) => el.child(hint("Every send is listed here (status and time, never the response).")));
  }

  response(t, u) {
    const r = this.req, mono = settings().font_family;
    if (this.busy === r.id) return u.state({ kind: "loading", title: "Sending…" });
    if (this.refused.has(r.id)) return u.empty({ title: "Nothing is listening there", body: this.err.get(r.id), cta: h_flex().gap(8)
      .child(u.button("rs-tasks", "Open Dev tasks", () => run("tabs-graph.panel-dev-open"), { size: "sm", variant: "primary", tip: "Start the server from the Dev panel" }))
      .child(u.button("rs-retry", "Retry", (cx) => this.send(cx), { size: "sm", icon: "refresh" })) });
    if (this.err.has(r.id)) return u.state({ kind: "error", title: "Not sent", body: this.err.get(r.id), retry: (cx) => this.send(cx) });
    const res = this.res.get(r.id);
    if (!res) return v_flex().size_full().items_center().justify_center().gap(14)
      .child(svg(ICON("send")).size(110).text_color(mix(t.background, t.foreground, 0.28)))
      .child(div().h(20))
      .children([["Send", "send"], ["New", "new"], ["Environments", "environments"]].map(([label, c]) => h_flex().gap(16).items_center()
        .child(div().w(120).text_right().child(label)).child(div().w(70).text_color(t.muted).child(keyOf(`requests.${c}`) || "—"))));
    let body = res.body;
    if (/^\s*[[{]/.test(body)) { try { body = JSON.stringify(JSON.parse(body), null, 2); } catch {} }
    const all = (this.resTab === "body" ? body : res.headers).split("\n"), shown = all.slice(0, 400);
    const color = res.code < 300 ? t.success : res.code < 400 ? t.info : res.code < 500 ? t.warning : t.danger;
    const pick = (id, label) => u.button(`rs-${id}`, label, (cx) => { this.resTab = id; cx.notify(); }, { size: "sm", variant: this.resTab === id ? "secondary" : "ghost" });
    return v_flex().size_full().min_w(0)
      .child(h_flex().flex_none().px(GT).py(8).gap(10).items_center()
        .child(pick("body", "Response")).child(pick("headers", "Headers")).child(div().flex_1())
        .child(u.pill(String(res.code), { color }))
        .child(div().text_size(TYPE.meta).text_color(t.muted).child(`${res.ms} ms · ${res.size < 1024 ? `${res.size} B` : `${(res.size / 1024).toFixed(1)} KB`}`))
        .child(u.iconButton("rs-copy", "copy", (cx) => this.copy(all.join("\n"), "Response", cx), { tip: "Copy" })))
      .child(v_flex().id("rs-scroll").flex_1().min_h(0).overflow_y_scrollbar().px(GT).pb(12).font_family(mono).text_size(TYPE.mono)
        .when(res.checks.length > 0, (el) => el.child(v_flex().flex_none().pb(10).gap(2).text_size(TYPE.meta)
          .child(div().font_medium().text_color(res.checks.every((c) => c.ok) ? t.success : t.danger).child(`Tests ${res.checks.filter((c) => c.ok).length}/${res.checks.length} passed`))
          .children(res.checks.map((c) => div().whitespace_normal().text_color(c.ok ? t.muted : t.danger).child(`${c.ok ? "✓" : "✗"} ${c.line}${c.why ? ` — ${c.why}` : ""}`)))))
        .children(shown.map((l) => div().whitespace_normal().child(l.slice(0, 2000) || " ")))
        .when(all.length > shown.length || res.size > 200000, (el) => el.child(div().pt(6).text_color(t.dim).child("Cut here. Copy takes what was read (up to 200 KB)."))));
  }

  editor(t, u) {
    const r = this.req;
    const count = (id) => id === "params" || id === "headers" || id === "vars" ? toRows(r[id]).filter((x) => x.on).length : id === "body" ? +!!r.body.trim() : id === "tests" ? r.tests.split("\n").filter((x) => x.trim() && !x.trim().startsWith("#")).length : id === "docs" ? +!!r.docs.trim() : id === "history" ? r.history.length : 0;
    const left = v_flex().size_full().min_w(0)
      .child(h_flex().id("areas").flex_none().flex_wrap().px(GT).gap(20).border_b(1).border_color(u.line)
        .children(AREAS.map(([id, label]) => { const on = this.area === id, n = count(id);
          return h_flex().id(`ar-${id}`).flex_none().h(36).gap(5).items_center().cursor_pointer().border_b(2).border_color(on ? t.accent : t.background)
            .text_color(on ? t.foreground : t.muted).hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => { this.setArea(id); cx.notify(); })
            .child(label).when(n > 0, (el) => el.child(div().text_size(TYPE.meta).text_color(t.dim).child(String(n)))); })))
      .child(this.areaBody(t, u));
    return v_flex().flex_1().min_h(0)
      .child(h_flex().flex_none().px(GT).pt(8).gap(8).items_center()
        .child(div().flex_1().min_w(0).child(u.field(Input, this.name, { icon: null, h: 26 })))
        .child(div().w(120).flex_none().child(u.field(Input, this.folderBox, { icon: null, h: 26 })))
        .child(this.menuButton(t, u, "rq-env", div().text_size(TYPE.meta).child(r.env || this.envName || "No .env"), this.envFiles.length
          ? ["", ...this.envFiles].map((f) => ({ id: f || "shared", label: f || `Shared (${this.envName})`, on: f === r.env, onClick: (cx) => { r.env = f; this.save(); cx.notify(); } }))
          : [{ title: "No .env file here" }]))
        .child(u.button("rq-note", "To Notes", () => this.toNotes(), { size: "sm", variant: "ghost", tip: "Save method, URL and status as a note of this space" })))
      .child(h_flex().flex_none().px(GT).py(8).gap(10).items_center()
        .child(h_flex().flex_1().min_w(0).h(36).px(4).gap(4).items_center().rounded(RADIUS.control).border_1().border_color(u.line)
          .child(this.menuButton(t, u, "rq-method", this.method(t, r.method), METHODS.map((m) => ({ id: m, label: m, on: m === r.method, onClick: (cx) => { r.method = m; this.save(); cx.notify(); } })), 140))
          .child(Input.new(this.url).flex_1().min_w(0).h_full().text_size(TYPE.body).text_color(t.foreground))
          .child(u.iconButton("rq-curl", "code", (cx) => this.copy(curlCommand(r), "curl command ({{variables}} become $variables)", cx), { tip: "Copy as cURL" })))
        .child(u.button("rq-send", "Send", (cx) => this.send(cx), { variant: "primary", disabled: !!this.busy })))
      .when(this.warn?.id === r.id, (el) => el.child(div().flex_none().px(GT).pb(6).text_size(TYPE.meta).text_color(t.warning).whitespace_normal().child(this.warn?.text ?? "")))
      // too narrow for two columns (a side panel open): the response goes under the request, not off screen
      .child(div().flex_1().min_h(0).child(this.narrow
        ? v_flex().size_full().child(div().flex_1().min_h(0).child(left)).child(v_flex().flex_1().min_h(0).border_t(1).border_color(u.line).child(this.response(t, u)))
        : u.split("rq-split", this.split, left, this.response(t, u), { min: 360, max: 1200 })));
  }

  render() {
    const t = palette(theme()), u = ui(t, ICON);
    return v_flex().id("client").size_full().bg(t.background).text_color(t.foreground).text_size(TYPE.body)
      .track_focus(this.kb)
      .on_size_change((s, cx) => { const narrow = s.width < NARROW; if (narrow !== !!this.narrow) { this.narrow = narrow; cx.notify(); } })
      .on_key_down((e, cx) => { if (e.keystroke === "cmd-enter" || e.keystroke === "ctrl-enter") { this.send(cx); cx.stop_propagation(); } })
      .child(u.progress(!!this.busy))
      .child(this.strip(t, u))
      .child(!this.key ? u.state({ kind: "loading", title: "Opening…" }) : this.view === "env" ? this.environments(t, u) : this.req ? this.editor(t, u) : this.overview(t, u));
  }
}
