// Scratch notes in one box, like Cmd+O. "New note" (or Enter on an empty box) creates one at once;
// type to find a note by title, file name or text inside; a title that matches nothing + Enter creates it.
// Each row has a delete button (click twice). Deleted notes, and notes untouched for 7 days, go to a Trash folder.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { theme, props, closeOverlay, notify } from "herdr";
import { ui, mix, palette, TYPE, RADIUS, keyLabel, openExternal, unix } from "./ui.js";
import { dir, listNotes, openNote, createNote, deleteNote, keepNote, ago, left, expiring, sweep, KEEP_DAYS } from "./lib.js";

export default class Scratch extends View {
  init(_p, cx) {
    this.q = ""; this.at = 0; this.notes = null; this.gen = 0; this.del = null;
    this.input = InputState.new({ placeholder: "Find a note or type a new title…" });
    this.input.on("change", (_e, cx) => { this.q = this.input.value(); this.at = 0; this.del = null; this.load(cx, 150); cx.notify(); });
    this.input.on("submit", (e, cx) => this.enter(cx, !!e?.secondary));
    this.input.focus(); cx.timer.after(400, () => this.input.focus());
    cx.spawn(async (cx) => {
      const n = await sweep();
      if (n) notify({ title: `${n} scratch note${n === 1 ? "" : "s"} moved to Trash`, body: `Untouched for ${KEEP_DAYS} days`, level: "info" });
      this.load(cx, 0);
    });
  }

  create(title, cx) {
    if (this.creating) return;
    this.creating = true; cx.notify();
    // create and open first, then close: closing first ends this view and its task with it
    cx.spawn(async (cx) => { const n = await createNote(title).catch(() => null); this.creating = false; if (n) this.close(); else { notify({ title: "Could not create the note", body: "Check that the scratch folder is writable.", level: "error" }); cx.notify(); } });
  }

  close() { closeOverlay(props().overlay); }

  load(cx, wait) {
    const gen = ++this.gen;
    cx.timer.after(wait, () => cx.spawn(async (cx) => {
      const notes = await listNotes(this.q.trim());
      if (gen === this.gen) { this.notes = notes; cx.notify(); }
    }));
  }

  rows() {
    const q = this.q.trim().toLowerCase(), words = q.split(/\s+/).filter(Boolean);
    const all = this.notes ?? [];
    const hits = !words.length ? all : all.filter((n) => n.body || words.every((w) => `${n.title} ${n.name}`.toLowerCase().includes(w)))
      .sort((a, b) => (b.title.toLowerCase().includes(q) - a.title.toLowerCase().includes(q)) || b.t - a.t);
    const exact = all.some((n) => n.title.toLowerCase() === q);
    return q && !exact ? [{ create: this.q.trim() }, ...hits] : hits;
  }

  enter(cx, forceNew) {
    const r = this.rows()[this.at];
    if (forceNew || r?.create || !this.q.trim() && !r) return this.create(forceNew ? this.q.trim() : r?.create ?? "", cx);
    if (r) { this.close(); openNote(r); }
  }

  // the two-click confirm is u.confirm in render: this runs on the second click
  remove(r, cx) {
    if (!r || r.create) return;
    this.del = null;
    cx.spawn(async (cx) => { await deleteNote(r); this.notes = this.notes.filter((n) => n.path !== r.path); cx.notify(); });
  }

  keep(r, cx) { cx.spawn(async (cx) => { await keepNote(r); this.load(cx, 0); }); }

  // Same palette look as Go to file.
  render() {
    const t = palette(theme()), u = ui(t, (n) => `mods/scratch/icons/${n}.svg`), rows = this.rows();
    this.at = Math.max(0, Math.min(this.at, rows.length - 1));
    const sel = u.rowSel, line = u.line;
    // selected row: neutral fill + a 2 px accent bar on the left
    const bar = () => div().absolute().left(0).top(10).w(2).h(16).rounded(1).bg(t.accent);
    const list = v_flex().id("sc-list").flex_1().min_h(0).overflow_y_scrollbar().px(6).py(6);
    rows.forEach((r, i) => {
      const on = i === this.at, del = this.del === r.path, id = `sc-${i}`, hot = this.hot === id;
      list.child(h_flex().id(id).relative().flex_none().h(36).px(10).gap(10).items_center().rounded(RADIUS.control).cursor_pointer().when(on, (el) => el.bg(sel)).hover((x) => x.bg(on ? sel : t.hover))
        .on_hover((h, cx) => { if (h) this.hot = id; else if (this.hot === id) this.hot = null; cx.notify(); })
        .on_click((_e, cx) => { this.at = i; this.enter(cx, false); })
        .when(on, (el) => el.child(bar()))
        .child(r.create ? u.ico("plus", 16).text_color(t.accent) : u.ico("notes", 16).text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().font_medium().text_color(r.create ? t.accent : t.foreground).child(r.create ? `New note “${r.create}”` : r.title))
        .when(!r.create && !(hot || del), (el) => el.child(div().flex_none().text_size(TYPE.meta).text_color(expiring(r.t) ? t.warning : t.dim).child(expiring(r.t) ? left(r.t) : `${ago(r.t)}${r.body ? " · text match" : ""}`)))
        .when(!r.create && (hot || del), (el) => el.child(div().flex_none().text_size(TYPE.meta).text_color(expiring(r.t) ? t.warning : t.dim).child(left(r.t)))
          .when(expiring(r.t), (e) => e.child(u.button(`sc-keep-${i}`, "Keep", (cx) => this.keep(r, cx), { size: "sm", tip: `Keep it ${KEEP_DAYS} more days` })))
          .child(u.confirm(`sc-del-${i}`, "Delete", del, (v, cx) => { this.del = v ? r.path : null; cx.notify(); }, (cx) => this.remove(r, cx), { icon: "trash", tip: "Move this note to Trash" }))));
    });
    const empty = this.notes === null ? u.state({ kind: "loading", title: "Loading notes…" }) : u.state({ icon: "notes", title: this.q.trim() ? "No matching notes" : "No notes yet", body: "Type a title and press Enter." });
    const hint = (k, label) => h_flex().gap(6).items_center().child(u.kbd(k)).child(label);
    return v_flex().id("sc").size_full().bg(t.surface).text_color(t.foreground).text_size(TYPE.title).rounded(RADIUS.card + 2).overflow_hidden()
      .on_key_down((e, cx) => {
        const k = e.keystroke;
        if (k === "escape") return this.close();
        if (!rows.length) return;
        if (k === "down") this.at = (this.at + 1) % rows.length; else if (k === "up") this.at = (this.at + rows.length - 1) % rows.length; else return;
        this.del = null; cx.notify();
      })
      .child(h_flex().flex_none().h(52).pl(16).pr(10).gap(10).items_center()
        .child(u.ico("notes", 16).text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_size(TYPE.tab).text_color(t.foreground))
        .child(u.button("sc-new", this.creating ? "Creating…" : "New note", (cx) => this.create(this.q.trim(), cx), { variant: "primary", size: "sm", loading: !!this.creating, tip: `Create a note now (${keyLabel("cmd-enter")} uses what you typed as the title)` })))
      .child(div().flex_none().h(1).bg(line))
      // said before it happens, not only in the footer
      .when((this.notes ?? []).some((n) => expiring(n.t)), (el) => el.child(div().flex_none().pt(8).child(u.banner("warning", `${this.notes.filter((n) => expiring(n.t)).length} note(s) move to Trash within 2 days. Edit one, or hover it and press Keep.`, [], { id: "sc-exp" }))))
      .child(rows.length ? list : empty)
      .child(h_flex().flex_none().h(32).px(16).gap(16).items_center().bg(mix(t.surface, t.foreground, 0.03)).text_size(TYPE.meta).text_color(t.dim)
        .child(hint("↵", "open or create")).child(hint(keyLabel("cmd-enter"), "new with this title")).child(hint("↑↓", "move"))
        .child(div().flex_1()).child(`To Trash after ${KEEP_DAYS} days untouched`)
        .child(u.link("sc-trash", "Open Trash", () => { this.close(); unix("mkdir", ["-p", `${dir()}-trash`]).then(() => openExternal(`${dir()}-trash`)).catch(() => {}); })));
  }
}
