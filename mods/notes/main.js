// Notes: a small checklist for each space (project), kept on this computer (localStorage).
//   Enter adds a note · the box marks it done · the arrow hands it to the agent running in this space.
// "Remind" notifies at a chosen time (while Herdr runs, else at the next start); "Search" looks in every space.
// Requests sends notes here through shared("notes.add").
// Sending is only offered to an agent terminal and asks first: pasting a note into a plain shell
// would run it as a command.
// In a git repo new notes belong to the current branch ({b: name}); notes without `b` (older ones, or made
// outside a repo) are shown on every branch, so nothing written before branches existed is hidden.
// "Select" picks several notes and sends them to the agent as one numbered prompt.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, exec, hc, home, theme, run, window, layout, shared, watchFolder, notify } from "herdr";

const ICON = (n) => `mods/notes/icons/${n}.svg`;
import { ui, palette, onColor, G, TYPE, ROW, ICO, listKeys, shx, unix, keyOf, fwd } from "./ui.js";
const KEY = "notes.v1";
const BOX = ICO.file, TICK = 10; // the done circle / pick box, and the check inside it
const LINE = 18; // height of one body text line: glyphs beside wrapping text centre on it
const remembered = (k) => { try { return new Set(JSON.parse(localStorage.getItem(k) ?? "[]")); } catch { return new Set(); } };
const AGENT = /\b(claude|codex|gemini|aider|opencode|amp|cursor)\b/i; // whole names: "camp" or "cursorless" is not an agent
const ago = (t) => { const s = Math.max(0, (Date.now() - t) / 1000); return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };

// "24/12 09:00" (the mod runtime ignores toLocaleString options)
const when = (at) => { const d = new Date(at), p = (n) => String(n).padStart(2, "0"); return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`; };

// {spaceId: [{t, d, b?}]}; notes of spaces that no longer exist are dropped when this loads.
function load() {
  let all = {};
  try { all = JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {}; } catch {}
  const live = new Set(spaces().map((s) => s.id));
  for (const id of Object.keys(all)) if (!live.has(id) || !Array.isArray(all[id])) delete all[id];
  return all;
}

// Whether this mod's panel is the one on screen (every panel of the layout stays alive, so each asks before it polls).
function panelShown(id) {
  const find = (n, k) => (n?.id === k ? n : (n?.children ?? []).reduce((f, c) => f ?? find(c, k), null));
  const L = layout(), panel = find(L, "panel"), body = find(L, "panel-body");
  return !panel?.hidden && (!body || body.active === id);
}
export default class Notes extends View {
  init(_p, cx) {
    // Scratch notes live in their own popup (the scratch mod, ⌘⇧O); this panel lists the latest few.
    this.dir = `${home()}/.local/share/herdr-notes/scratch`; this.pads = [];
    // Scratch notes are temporary: untouched for 7 days means deleted (same rule as the scratch popup).
    shx(["-c", '[ -d "$1" ] && find "$1" -maxdepth 1 -type f -mtime +7 -delete; true', "_", this.dir]).catch(() => {}).then(() => this.listPads(cx));
    // The scratch folder is watched, so a new or deleted pad shows at once; the slow timer only covers a failed watch.
    cx.spawn(async (cx) => {
      for (;;) {
        await unix("mkdir", ["-p", this.dir]).catch(() => {});
        try { this.padWatch = watchFolder(this.dir); const changed = await this.padWatch; if (changed?.length) this.listPads(cx); else await new Promise((r) => cx.timer.after(1000, r)); }
        catch { return; }
      }
    });
    cx.timer.every(30000, (cx) => { if (window()?.active !== false && panelShown("notes")) this.listPads(cx); });
    this.all = load(); this.sending = null; this.branch = null; this.allBranches = false; this.picked = null; // picked: Set of notes while selecting
    this.readBranch(cx);
    cx.timer.every(4000, (cx) => { if (window()?.active !== false && panelShown("notes")) this.readBranch(cx); }); this.msg = null; this.text = ""; this.tools = []; this.shell = "/bin/zsh";
    // Which agents are installed, asked once from your login shell so nvm/pyenv-style PATHs count.
    cx.spawn(async (cx) => {
      const r = await shx(["-c", 'echo "$SHELL"; for t in claude codex; do "$SHELL" -ilc "command -v $t" >/dev/null 2>&1 && echo $t; done'], { timeout: 15000 }).catch(() => null);
      const [sh, ...tools] = (r?.stdout ?? "").split("\n").filter(Boolean);
      if (sh) this.shell = sh;
      this.tools = tools.filter((x) => x === "claude" || x === "codex");
      cx.notify();
    });
    this.input = InputState.new({ placeholder: "Add a next step…" });
    this.input.on("change", () => { this.text = this.input.value(); });
    this.input.on("submit", (_e, cx) => this.add(cx));
    // Keyboard over the notes: ↑↓ select, Enter edits (or picks while selecting), Esc clears; the top bar asks via shared("panel.focus").
    this.kb = cx.focus_handle(); this.ks = { sel: null }; this.K = []; this.pfN = shared("panel.focus")?.n;
    cx.timer.every(120, () => { const pf = shared("panel.focus"); if (pf?.id === "notes" && pf.n && pf.n !== this.pfN) { this.pfN = pf.n; this.kb.focus(); } }); // focus may only move from a task, never during render
    this.finding = false; this.q = ""; this.remind = null;
    this.findIn = InputState.new({ placeholder: "Search notes in every space…" });
    this.findIn.on("change", (_e, cx) => { this.q = this.findIn.value().trim().toLowerCase(); cx.notify(); });
    this.addN = shared("notes.add")?.n;
    cx.timer.every(500, (cx) => { if (this.receive()) cx.notify(); });
    cx.timer.every(15000, (cx) => { if (this.ring()) cx.notify(); });
    // folded branch groups (All branches view) and the Scratch section (folded until opened once) are remembered
    this.brShut = remembered("notes.brShut"); this.padOpen = localStorage.getItem("notes.padOpen") === "1";
  }

  receive() {
    const m = shared("notes.add");
    if (!m || m.n === this.addN || !m.space || !m.t) return false;
    this.addN = m.n;
    const list = this.all[m.space] ?? (this.all[m.space] = []);
    if (list.length < 200) list.push({ t: String(m.t).slice(0, 500), d: false });
    this.save();
    return true;
  }
  // Notes whose reminder is due, in any space: notify once.
  ring() {
    let rang = false;
    for (const [id, list] of Object.entries(this.all)) for (const it of list) {
      if (!it.r || it.r > Date.now() || it.d) continue;
      delete it.r; rang = true;
      notify({ title: `Reminder · ${spaces().find((s) => s.id === id)?.name ?? "Notes"}`, body: it.t, level: "info" });
    }
    if (rang) this.save();
    return rang;
  }
  setReminder(it, at, cx) { if (at) it.r = at; else delete it.r; this.remind = null; this.save(); cx.notify(); }

  space() { return spaces().find((s) => s.active); }
  folder(space = this.space()) { return fwd(panes().find((p) => p.terminal && p.cwd && (space?.tabs ?? []).some((t) => t.id === p.tab))?.cwd ?? space?.folder, space?.machine); }
  // The current branch of the space's folder ({space, name}; name null outside a repo or on a detached HEAD).
  readBranch(cx) {
    const space = this.space(), cwd = this.folder(space);
    if (!space || !cwd || this.branchBusy) return;
    this.branchBusy = true;
    cx.spawn(async (cx) => {
      const r = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, on: space.machine ?? null, timeout: 4000 }).catch(() => null);
      this.branchBusy = false;
      const name = r?.code === 0 && r.stdout.trim() !== "HEAD" ? r.stdout.trim() || null : null;
      if (this.branch?.space !== space.id || this.branch?.name !== name) { this.branch = { space: space.id, name }; cx.notify(); }
    });
  }
  curBranch() { return this.branch && this.branch.space === this.space()?.id ? this.branch.name : null; }
  // Notes shown in the default view: this branch's, plus the ones that belong to no branch.
  visible(it) { const b = this.curBranch(); return this.allBranches || !it.b || !b || it.b === b; }
  agent(space = this.space()) {
    const ids = new Set((space?.tabs ?? []).map((t) => t.id));
    const agents = panes().filter((p) => p.terminal && ids.has(p.tab) && (p.status || AGENT.test(`${p.app ?? ""} ${p.program?.name ?? ""}`)));
    return agents.find((p) => p.focused) ?? agents[0];
  }
  list() { return this.all[this.space()?.id ?? "-"] ?? []; }
  save() { localStorage.setItem(KEY, JSON.stringify(this.all)); }

  // Keeps the list as it was before a delete, so the bar under the box can put it back for 8 s.
  keepForUndo(key, label, cx) {
    const n = Date.now();
    this.undo = { key, prev: JSON.parse(JSON.stringify(this.all[key] ?? [])), label, n };
    cx.timer.after(8000, (c) => { if (this.undo?.n === n) { this.undo = null; (c ?? cx).notify(); } });
  }

  // A status line that clears itself, so old messages never linger.
  say(text, cx) { this.msg = text; const n = (this.msgN = (this.msgN ?? 0) + 1); cx.timer.after(5000, (cx) => { if (this.msgN === n) { this.msg = null; cx.notify(); } }); cx.notify(); }

  edit(i, cx) { const it = this.list()[i]; if (!it) return; this.editing = { i, space: this.space()?.id }; this.input.set_value(it.t); this.text = it.t; this.input.focus(); cx.notify(); }
  stopEdit(cx) { this.editing = null; this.input.set_value(""); this.text = ""; cx.notify(); }

  add(cx) {
    const text = this.text.trim().slice(0, 500);
    if (this.editing) {
      const e = this.editing, it = e.space === this.space()?.id ? this.list()[e.i] : null;
      if (it && text) { it.t = text; this.save(); }
      if (it && !text) { this.list().splice(e.i, 1); this.save(); } // emptied = deleted
      return this.stopEdit(cx);
    }
    if (!text) return;
    const id = this.space()?.id ?? "-", list = this.all[id] ?? (this.all[id] = []);
    if (list.length >= 200) return this.say("That is a lot of notes (200). Delete some first.", cx);
    const b = this.curBranch();
    list.push(b ? { t: text, d: false, b } : { t: text, d: false });
    this.input.set_value(""); this.text = ""; this.save(); cx.notify();
  }

  send(i, cx) {
    const it = this.list()[i];
    this.sending = null;
    if (it) this.sendText(it.t, cx);
  }

  // The picked notes, in list order, as one numbered prompt.
  sendPicked(cx) {
    const items = this.list().filter((x) => this.picked?.has(x));
    if (!items.length) return;
    this.sendText(items.map((x, i) => `${i + 1}. ${x.t}`).join("\n"), cx, () => { this.picked = null; });
  }

  sendText(text, cx, done) {
    const space = this.space(), target = space && this.agent(space);
    if (!space) return;
    if (!target) return this.say("No agent terminal in this space. Start Claude Code (or another agent) in it first, or use “New claude”.", cx);
    cx.spawn(async (cx) => {
      const r = await hc(["send", target.terminal, text]).catch((e) => ({ code: 127, stderr: String(e) }));
      if (r.code === 0) done?.();
      this.say(r.code === 0 ? `Sent to ${target.title || target.terminal}.` : r.code === 127 || /not found|no such/i.test(r.stderr ?? "") ? "Sending to a running agent needs Herdr's hc command (~/.local/bin/hc). \"New … task\" works without it." : `Could not send: ${(r.stderr || "").trim().split("\n")[0]}`, cx);
    });
  }

  // Same rule as the scratch popup: only names it creates, and its open tab closes first.
  deletePad(p, cx) {
    this.padDel = null;
    if (!/^[\w.-]+$/.test(p.name)) return;
    const id = (shared("code-editor.open") ?? {})[p.path];
    if (id && panes().some((x) => x.tab === id && x.mod === "code-editor")) run("tab.close", { id, confirmed: true });
    this.pads = this.pads.filter((x) => x.name !== p.name); cx.notify();
    unix("rm", ["-f", "--", p.path]).catch(() => {}).then(() => this.listPads(cx));
  }

  listPads(cx) {
    cx.spawn(async (cx) => {
      const script = 'cd "$1" 2>/dev/null || exit 0; for f in *; do [ -f "$f" ] || continue; m=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f"); h=$(grep -m1 -v "^[[:space:]]*$" "$f" 2>/dev/null | cut -c1-120 | tr "\\t" " "); printf "%s\\t%s\\t%s\\n" "$m" "$f" "$h"; done | sort -rn | head -n 5';
      const r = await shx(["-c", script, "_", this.dir], { timeout: 8000 }).catch(() => null);
      const pads = (r?.stdout ?? "").split("\n").filter(Boolean).map((l) => {
        const [m, name, head = ""] = l.split("\t");
        return { name, path: `${this.dir}/${name}`, t: +m * 1000, title: head.replace(/^#+\s*/, "").trim() || name };
      });
      if (JSON.stringify(pads) !== JSON.stringify(this.pads)) { this.pads = pads; cx.notify(); }
    });
  }

  openPad(p) {
    const space = this.space(), id = (shared("code-editor.open") ?? {})[p.path];
    if (id && panes().some((x) => x.tab === id && x.mod === "code-editor")) return run("tab.select", { id });
    run("tab.new", { name: p.title.slice(0, 28), mod: "code-editor", props: { file: p.path, root: this.dir, on: null }, ...(space ? { space: space.id } : {}) });
  }

  // Starts a fresh agent in a new tab of this space, with the note as its first prompt. The note goes
  // in as an argument (not into a shell string), so its text can never run as a command.
  spawn(i, tool, cx) {
    const it = this.list()[i], space = this.space();
    this.sending = null;
    if (!it || !space || !["claude", "codex"].includes(tool)) return;
    const folder = this.folder(space);
    run("tab.new", { name: `${tool} · ${it.t.slice(0, 24)}`, space: space.id, folder, argv: [this.shell, "-ilc", `exec ${tool} "$0"`, it.t], focus: true });
    this.say(`Started ${tool} in a new tab.`, cx);
  }

  render() {
    const t = palette(theme()), u = ui(t, ICON), list = this.list(), space = this.space(), branch = this.curBranch();
    const K = (this.K = []), kr = (enter) => K.push(enter) - 1 === this.ks.sel; // registers a keyboard row; true when selected
    const kf = this.kb.is_focused?.();
    const shownList = list.filter((x) => this.visible(x)), done = shownList.filter((x) => x.d).length, picking = !!this.picked;
    // index-based prompts belong to the space they were opened in
    if (this.seenSpace !== space?.id) { this.seenSpace = space?.id; this.sending = null; this.picked = null; this.ks.sel = null; if (this.editing) { this.editing = null; this.input.set_value(""); this.text = ""; } }
    const row = (it, i) => {
      const pick = (cx) => { if (!this.picked.delete(it)) this.picked.add(it); cx.notify(); };
      const sel = kr(picking ? pick : (cx) => this.edit(i, cx));
      const ask = this.sending === i, id = `n-${i}`, hot = !picking && (this.hot === id || ask || sel), on = picking && this.picked.has(it);
      if (picking) return u.sel(h_flex().id(id).flex_none().px(G - 6).py(5).gap(10).items_start().cursor_pointer().hover((x) => x.bg(u.rowSel)), sel, kf)
        .on_click((_e, cx) => pick(cx))
        .child(h_flex().flex_none().h(LINE).items_center().child(div().flex_none().size(BOX).rounded(BOX / 4).flex().items_center().justify_center()
          .border_1().border_color(on ? t.accent : t.dim).bg(on ? t.accent : t.surface).text_color(t.on_primary)
          .child(on ? svg(ICON("check")).size(TICK) : "")))
        .child(div().flex_1().min_w(0).whitespace_normal().text_color(it.d ? t.dim : t.foreground).when(it.d, (x) => x.line_through()).child(it.t));
      return u.sel(v_flex().id(id).flex_none().px(G - 6).py(5).gap(7).hover((x) => x.bg(u.rowSel)), sel, kf)
        .on_hover((h, cx) => { if (h) this.hot = id; else if (this.hot === id) this.hot = null; cx.notify(); })
        .child(h_flex().gap(10).items_start()
          .child(h_flex().flex_none().h(LINE).items_center().child(div().id(`nc-${i}`).flex_none().size(BOX).rounded(BOX / 2).flex().items_center().justify_center().cursor_pointer()
            .border_1().border_color(it.d ? t.success : t.dim).bg(it.d ? t.success : t.surface).text_color(it.d ? onColor(t.success) : t.surface)
            .tooltip(it.d ? "Mark as not done" : "Mark as done").on_click((_e, cx) => { it.d = !it.d; this.save(); cx.notify(); })
            .child(it.d ? svg(ICON("check")).size(TICK) : "")))
          .child(div().id(`nt-${i}`).flex_1().min_w(0).whitespace_normal().cursor_text().text_color(it.d ? t.dim : this.editing?.i === i ? t.accent : t.foreground).when(it.d, (x) => x.line_through())
            .tooltip("Click to edit").on_click((_e, cx) => this.edit(i, cx)).child(it.t))
          .when(hot && !ask, (el) => el
            .child(u.button(`nr-${i}`, "Remind", (cx) => { this.remind = this.remind === it ? null : it; cx.notify(); }, { size: "sm", variant: "ghost", tip: "Notify me about this note later" }))
            .child(u.iconButton(`ns-${i}`, "send", (cx) => { this.sending = i; cx.notify(); }, { tip: "Hand this note to an agent" }).text_color(t.ai))
            .child(u.iconButton(`nd-${i}`, "trash", (cx) => { this.keepForUndo(space?.id ?? "-", "Note deleted", cx); list.splice(i, 1); this.sending = null; if (this.editing) this.stopEdit(cx); this.save(); cx.notify(); }, { tip: "Delete" }))))
        .when(!!it.r, (el) => el.child(div().pl(BOX + 10).text_size(TYPE.meta).text_color(t.warning).child(`Reminder ${when(it.r)}`)))
        .when(this.remind === it, (el) => el.child(h_flex().pl(BOX + 10).gap(6).flex_wrap().children([
          ["30 min", () => Date.now() + 30 * 60e3], ["1 h", () => Date.now() + 3600e3], ["3 h", () => Date.now() + 3 * 3600e3],
          ["Tomorrow 9:00", () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d.getTime(); }],
          ...(it.r ? [["Remove", () => null]] : []),
        ].map(([label, at], k) => u.button(`rm-${i}-${k}`, label, (cx) => this.setReminder(it, at(), cx), { size: "sm" })))))
        .when(ask, (el) => el.child(h_flex().pl(BOX + 10).gap(6).flex_wrap()
          .child(u.button(`ny-${i}`, "Send to running agent", (cx) => this.send(i, cx), { variant: "primary", size: "sm", icon: "send" }))
          .children(this.tools.map((tl) => u.button(`nt-${tl}-${i}`, `New ${tl}`, (cx) => this.spawn(i, tl, cx), { size: "sm", tip: `Start ${tl} in a new tab with this note as the prompt` })))
          .child(u.button(`nn-${i}`, "Cancel", (cx) => { this.sending = null; cx.notify(); }, { size: "sm", variant: "ghost" }))));
    };
    // Default view: one flat list. All branches: grouped by branch, this one first, notes of no branch last.
    const groups = new Map();
    list.forEach((it, i) => { if (this.visible(it)) { const k = this.allBranches ? it.b ?? "" : "-"; (groups.get(k) ?? groups.set(k, []).get(k)).push([it, i]); } });
    const order = [...groups.keys()].sort((a, b) => (b === branch) - (a === branch) || (a === "") - (b === "") || a.localeCompare(b));
    // rows are built in display order, so ↑↓ follow what is on screen
    // a branch group heading folds its notes (remembered); Enter on it folds too
    const flipBr = (k, cx) => { if (!this.brShut.delete(k)) this.brShut.add(k); localStorage.setItem("notes.brShut", JSON.stringify([...this.brShut])); cx.notify(); };
    const rows = order.flatMap((k) => {
      if (k === "-") return groups.get(k).map(([it, i]) => row(it, i));
      const shut = this.brShut.has(k), hsel = kr((cx) => flipBr(k, cx));
      return [u.sel(u.section(k || "No branch", { id: `nb-${k}`, open: !shut, onClick: (cx) => flipBr(k, cx), count: groups.get(k).length, action: k === branch ? u.pill("current") : null })
        .px(G - 6).hover((x) => x.bg(u.rowSel)), hsel, kf), ...(shut ? [] : groups.get(k).map(([it, i]) => row(it, i)))];
    });
    const agent = this.agent(space), nPicked = this.picked?.size ?? 0;
    const pickBar = picking && h_flex().flex_none().px(G).py(8).gap(8).items_center().border_t(1).border_color(u.line)
      .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(nPicked ? `${nPicked} selected` : "Click notes to select them"))
      .child(u.button("pick-x", "Cancel", (cx) => { this.picked = null; cx.notify(); }, { size: "sm", variant: "ghost" }))
      .child(u.button("pick-send", "Send as one prompt", (cx) => this.sendPicked(cx), { size: "sm", variant: "primary", icon: "send", disabled: !nPicked || !agent,
        tip: !agent ? "No agent running in this space. Start one first." : !nPicked ? "Select notes first" : `Send ${nPicked} note${nPicked > 1 ? "s" : ""} to ${agent.title || agent.terminal} as a numbered list` }));
    const actions = [
      ...(branch ? [u.link("all-br", this.allBranches ? "This branch" : "All branches", (cx) => { this.allBranches = !this.allBranches; cx.notify(); }, { color: t.muted, tip: this.allBranches ? `Show only notes for ${branch}` : "Show the notes of every branch, grouped" })] : []),
      u.link("find", this.finding ? "Close search" : "Search", (cx) => { this.finding = !this.finding; this.q = ""; this.findIn.set_value(""); if (this.finding) this.findIn.focus(); cx.notify(); }, { color: t.muted, tip: "Search the notes of every space" }),
      div().w(10),
      ...(shownList.length && !picking ? [div().w(10), u.link("pick", "Select", (cx) => { this.picked = new Set(); this.sending = null; cx.notify(); }, { color: t.muted, tip: "Pick several notes and send them to the agent as one prompt" })] : []),
      div().w(4),
    ];

    const padRows = this.pads.map((p) => {
      const hot = this.padHot === p.name, ask = this.padDel === p.name;
      return u.sel(h_flex().id(`pad-${p.name}`).flex_none().h(ROW.list).px(G - 6).gap(9).items_center().cursor_pointer().hover((x) => x.bg(u.rowSel)), false)
        .on_hover((h, cx) => { if (h) this.padHot = p.name; else if (this.padHot === p.name) this.padHot = null; cx.notify(); })
        .tooltip(`${p.name} · changed ${ago(p.t)}`).on_click(() => this.openPad(p))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(p.title))
        .when(!hot && !ask, (el) => el.child(div().flex_none().text_size(TYPE.meta).text_color(t.dim).child(ago(p.t))))
        // deleting a file can't be undone: first click arms, the second deletes
        .when(hot || ask, (el) => el.child(u.confirm(`pad-d-${p.name}`, "Delete", ask, (v, cx) => { this.padDel = v ? p.name : null; cx.notify(); }, (cx) => this.deletePad(p, cx), { icon: "trash", tip: "Delete this scratch note" })));
    });

    // search results replace this space's list; a click goes to that space
    const found = this.finding && this.q ? Object.entries(this.all).flatMap(([id, l]) => l.filter((x) => x.t.toLowerCase().includes(this.q)).map((x) => [spaces().find((s) => s.id === id), x])).filter(([s]) => s).slice(0, 100) : [];
    const hits = found.map(([s, x], i) => u.sel(v_flex().id(`hit-${i}`).flex_none().px(G - 6).py(5).gap(2).cursor_pointer().hover((h) => h.bg(u.rowSel)), false)
      .on_click((_e, cx) => { this.finding = false; this.q = ""; run("space.select", { id: s.id }); cx.notify(); })
      .child(div().whitespace_normal().text_color(x.d ? t.dim : t.foreground).child(x.t))
      .child(div().text_size(TYPE.meta).text_color(t.dim).child(`${s.name || "space"}${x.b ? ` · ${x.b}` : ""}${x.d ? " · done" : ""}`)));
    if (this.ks.sel != null && this.ks.sel >= K.length) this.ks.sel = K.length ? K.length - 1 : null; // the list shrank
    return v_flex().id("notes").size_full().bg(t.surface).text_color(t.foreground).text_size(TYPE.body)
      .child(u.header({ title: "Notes", subtitle: space?.name ? `${space.name}${branch ? ` · ${branch}` : ""}${shownList.length ? ` · ${shownList.length - done} open` : ""}` : "No space", actions }))
      .child(div().flex_none().px(G).pt(2).pb(10).child(u.field(Input, this.input, { icon: this.editing ? "check" : "plus",
        trailing: this.editing ? [u.link("edit-x", "Cancel", (cx) => this.stopEdit(cx), { color: t.muted, tip: "Keep the note as it was" }), div().w(6)] : [] })))
      .when(this.finding, (el) => el.child(div().flex_none().px(G).pb(8).child(u.field(Input, this.findIn, { icon: null }))))
      .when(!!this.msg, (el) => el.child(u.banner("info", this.msg, [u.iconButton("msg-x", "close", (cx) => { this.msg = null; cx.notify(); }, { tip: "Dismiss" })], { id: "note-msg" })))
      .when(!!this.undo, (el) => el.child(u.undoBar(this.undo.label, (cx) => { this.all[this.undo.key] = this.undo.prev; this.undo = null; this.save(); cx.notify(); }, { id: "note-undo-bar" })))
      // shortcut: the selected note is not scrolled into view; add a ScrollHandle if lists get long (max 200 notes)
      .child(v_flex().id("notes-list").flex_1().min_h(0).overflow_y_scrollbar()
        .track_focus(this.kb).on_mouse_down("left", () => this.kb.focus())
        .on_key_down(listKeys(this.ks, () => this.K.length, { onEnter: (i, cx) => this.K[i]?.(cx), onEscape: (cx) => { if (this.picked) this.picked = null; else { this.ks.sel = null; this.sending = null; } cx.notify(); } }))
        .children(this.finding && this.q ? hits : rows)
        .when(this.finding && !!this.q && !hits.length, (el) => el.child(div().px(G).py(8).text_size(TYPE.meta).text_color(t.dim).child("No note matches.")))
        .when(done > 0 && !picking && !this.finding, (el) => el.child(h_flex().px(G).py(8).child(u.link("clear-done", `Clear ${done} done`, (cx) => { this.keepForUndo(space?.id ?? "-", `${done} done note${done === 1 ? "" : "s"} cleared`, cx); this.all[space?.id ?? "-"] = list.filter((x) => !(x.d && this.visible(x))); this.sending = null; if (this.editing) this.stopEdit(cx); this.save(); cx.notify(); }, { color: t.muted }))))
        .when(!rows.length && !this.finding, (el) => el.child(u.empty({ title: branch && !this.allBranches ? `No notes for ${branch}` : "No notes for this space", body: "Write the next step above and press Enter. Send a note to an agent when you are ready." }))))
      .child(pickBar || div())
      // Scratch: folded by default; open, it is at most three rows tall and scrolls, so it never squeezes the notes
      .child(v_flex().flex_none().py(4).border_t(1).border_color(u.line)
        .child(u.section("Scratch", { id: "pad-sec", open: this.padOpen, count: this.pads.length || null,
          onClick: (cx) => { this.padOpen = !this.padOpen; localStorage.setItem("notes.padOpen", this.padOpen ? "1" : "0"); cx.notify(); },
          action: h_flex().flex_none().gap(6).items_center().child(u.link("pad-open", "Find or new", () => run("mod.open", { name: "scratch" }), { tip: "Open the scratch popup" })).when(!!keyOf("mod.open:scratch"), (el) => el.child(u.kbd(keyOf("mod.open:scratch")))) }))
        .when(this.padOpen && padRows.length > 0, (el) => el.child(v_flex().id("pad-list").max_h(ROW.list * 3).overflow_y_scrollbar().children(padRows)))
        .when(this.padOpen && !padRows.length, (el) => el.child(div().px(G).pb(4).text_size(TYPE.meta).text_color(t.dim).whitespace_normal().child("Throwaway notes outside your projects. Deleted after 7 days untouched."))));
  }
}
