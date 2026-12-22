import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { closeOverlay, openOverlay, theme, notify, window } from "herdr";
import { SH, target, sh, bump } from "./fsops.js";
import { baseName, openFile, closeTabsFor, dirtyFiles, openFileWith } from "./common.js";
import { palette, ui, ROW, TYPE, RADIUS, GT } from "./ui.js";

const ICON = (n) => `mods/code-editor/icons/${n}.svg`;

const relOf = (root, p) => (p === root ? "" : p.startsWith(root + "/") ? p.slice(root.length + 1) : p);

// Right-click / "⋯" menu for one explorer row. Opened as a popup at the pointer.
export class Menu {
  init(_cx, p) { this.p = p; }

  static height(p) { return (p.dir ? 6 : 7) * ROW.list + 9 + 10; } // rows + one separator (h1 + my4) + p(5)

  render() {
    const t = palette(theme()), p = this.p, close = () => closeOverlay(p.overlay);
    const prompt = (kind) => { close(); openOverlay({ mod: "code-editor", kind: "dialog", width: 460, props: { role: "prompt", kind, path: p.path, root: p.root, on: p.on } }); };
    const copy = (text) => (cx) => { cx.write_to_clipboard(text); notify({ title: "Copied", body: text, level: "info", timeout: 1500 }); };
    const items = [
      !p.dir && { id: "open", label: "Open", icon: "code", onClick: () => openFile(p.root, p.on, p.path) },
      !p.dir && { id: "hist", label: "File history", icon: "history", onClick: () => openFileWith(p.root, p.on, p.path, "hist") },
      !p.dir && { id: "blame", label: "Blame", icon: "blame", onClick: () => openFileWith(p.root, p.on, p.path, "blame") },
      p.dir && { id: "nf", label: "New file…", icon: "new-file", onClick: () => prompt("file") },
      p.dir && { id: "nd", label: "New folder…", icon: "new-folder", onClick: () => prompt("dir") },
      { id: "mv", label: "Rename / Move…", onClick: () => prompt("move") },
      { id: "cp", label: "Copy path", icon: "copy", onClick: copy(p.path) },
      { id: "cr", label: "Copy relative path", onClick: copy(relOf(p.root, p.path)) },
      { sep: true },
      { id: "del", label: "Delete…", icon: "trash", danger: true, onClick: () => prompt("delete") },
    ].filter(Boolean);
    // the overlay draws its own frame: the list fills it without a second border
    return ui(t, ICON).menuList("menu", items, () => close()).w_full().border_0().text_color(t.foreground);
  }
}

// Dialog: new file, new folder, rename / move (one editable path), or delete (a confirmation).
export class Prompt {
  init(cx, p) {
    this.p = p; this.error = null; this.busy = false;
    this.handle = cx.focus_handle();
    if (p.kind === "delete") { this.handle.focus(); return; }
    const rel = relOf(p.root, p.path);
    const initial = p.kind === "move" ? rel : rel ? `${rel}/` : "";
    this.input = InputState.new({ value: initial });
    this.input.on("submit", (_e, cx) => this.submit(cx));
    this.input.on("change", (_e, cx) => { this.error = null; cx.notify(); });
    if (p.kind === "move") this.input.set_selected_range({ start: initial.lastIndexOf("/") + 1, end: initial.length });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
  }

  submit(cx) {
    const p = this.p;
    if (this.busy) return;
    let job;
    if (p.kind === "delete") {
      const trash = !p.on && window()?.platform === "macos";
      job = () => sh(trash ? SH.trash : SH.remove, [p.path], p.on, p.root).then((e) => { if (!e) closeTabsFor(p.path); return e; });
    } else {
      const to = target(p.root, this.input.value());
      if (!to) { this.error = "Invalid path (empty, absolute or contains ..)"; cx.notify(); return; }
      if (p.kind === "move" && (to === p.path || to.startsWith(p.path + "/"))) { this.error = "Can't move something into itself"; cx.notify(); return; }
      job = () => sh(p.kind === "file" ? SH.newFile : p.kind === "dir" ? SH.newDir : SH.move, p.kind === "move" ? [p.path, to] : [to], p.on, p.root).then((e) => {
        if (e) return e;
        if (p.kind === "file") openFile(p.root, p.on, to);
        if (p.kind === "move") closeTabsFor(p.path);
        return null;
      });
    }
    this.busy = true;
    cx.spawn(async (cx) => {
      const err = await job();
      this.busy = false;
      if (err) { this.error = err; cx.notify(); return; }
      bump(); closeOverlay(p.overlay);
    });
  }

  render() {
    const t = palette(theme()), p = this.p;
    const title = { file: "New file", dir: "New folder", move: "Rename / Move", delete: "Delete" }[p.kind];
    const name = baseName(p.path);
    const trash = !p.on && window()?.platform === "macos";
    const unsaved = Object.keys(dirtyFiles()).some((f) => f === p.path || f.startsWith(p.path + "/"));
    const u = ui(t, ICON);
    return v_flex().id("prompt").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(p.overlay); cx.stop_propagation(); } else if (e.key === "enter" && p.kind === "delete") this.submit(cx); })
      .w_full().min_h(0).p(GT).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().child(div().flex_1().text_size(TYPE.tab).font_semibold().child(title)).child(u.kbd("Esc")))
      .child(p.kind === "delete"
        ? v_flex().pt(14).gap(8)
          .child(div().text_size(TYPE.title).child(trash ? `Move “${name}” to the Trash?` : `Delete “${name}” permanently?`))
          .when(unsaved, (el) => el.child(div().text_size(TYPE.meta).text_color(t.warning).child("A tab has unsaved edits for this. It stays open, and saving it would recreate the file.")))
        : v_flex().when(p.kind === "move" && unsaved, (el) => el.child(div().pt(12).text_size(TYPE.meta).text_color(t.warning).whitespace_normal().child("A tab has unsaved edits for this. Save or close it first, or saving it later brings the old path back."))).child(div().pt(16).pb(8).text_size(TYPE.meta).text_color(t.dim).child(p.kind === "move" ? "New path, relative to the project" : "Path, relative to the project"))
          .child(Input.new(this.input).h(ROW.big).px(10).rounded(RADIUS.control).border_1().border_color(u.line).bg(u.soft).text_size(TYPE.body).text_color(t.foreground)))
      .when(!!this.error, (el) => el.child(h_flex().pt(8).gap(6).items_center().text_size(TYPE.meta).text_color(t.danger).child(u.sev("error")).child(this.error)))
      .child(h_flex().pt(20).gap(8).justify_end()
        .child(u.button("pm-cancel", "Cancel", () => closeOverlay(p.overlay)))
        .child(u.button("pm-ok", this.busy ? "Working…" : p.kind === "delete" ? (trash ? "Move to Trash" : "Delete permanently") : p.kind === "move" ? "Move" : "Create", (cx) => this.submit(cx),
          { variant: p.kind === "delete" ? "danger-solid" : "primary", loading: this.busy, icon: p.kind === "delete" ? "trash" : undefined })));
  }
}
