// Line comments from the diff and Review, kept per repo until they are handed to an agent as one prompt.
import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { shared, setShared, spaces } from "herdr";
import { toAgent, maskSecrets, GT, TYPE } from "./ui.js";
import { commentPrompt } from "./guard.js";

const KEY = "git-panel.comments"; // { [root]: [{ path, from, to, code, text }] }
const list = (root) => shared(KEY)?.[root] ?? [];
const save = (root, v) => { const all = { ...(shared(KEY) ?? {}) }; if (v.length) all[root] = v; else delete all[root]; setShared(KEY, all); };

// Call from a click handler only: an InputState cannot be made later.
export function startComment(view, root, at, cx) {
  const input = InputState.new({ placeholder: "Comment for the agent, Enter adds it" });
  input.on("submit", (_e, cx) => add(view, cx));
  view.noteBox = { root, at: { ...at, code: maskSecrets(at.code) }, input }; // masked before it is ever stored
  cx.timer.after(30, () => input.focus?.());
  cx.notify();
}

function add(view, cx) {
  const b = view.noteBox, text = b?.input.value().trim();
  if (!text) return;
  save(b.root, [...list(b.root), { ...b.at, text }]);
  view.noteBox = null; cx.notify();
}

// The bar under a diff: the open comment box, and what is waiting to be sent. null when there is neither.
export function commentBar(view, t, u, root) {
  const box = view.noteBox?.root === root ? view.noteBox : null, n = list(root).length;
  if (!box && !n) return null;
  const row = () => h_flex().flex_none().px(GT).py(6).gap(8).items_center().border_t(1).border_color(u.line).bg(t.surface).text_size(TYPE.meta);
  const rows = [];
  if (box) rows.push(row()
    .child(div().flex_none().max_w("30%").truncate().text_color(t.dim).child(`${box.at.path.split("/").pop()}:${box.at.from}`))
    .child(div().flex_1().min_w(0).child(u.field(Input, box.input, { icon: null })))
    .child(u.button("note-add", "Add", (cx) => add(view, cx), { variant: "primary", size: "sm" }))
    .child(u.button("note-cancel", "Cancel", (cx) => { view.noteBox = null; cx.notify(); }, { variant: "ghost", size: "sm" })));
  if (n) rows.push(row()
    .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`${n} comment${n > 1 ? "s" : ""} on this repo`))
    .child(u.button("note-send", "Send to agent", (cx) => { toAgent(commentPrompt(list(root)), spaces().find((s) => s.active)?.id); save(root, []); cx.notify(); }, { variant: "primary", size: "sm", tip: "Puts one prompt in Notes, where you choose the agent" }))
    .child(u.button("note-clear", "Discard", (cx) => { save(root, []); cx.notify(); }, { variant: "ghost", size: "sm", tip: "Delete the comments" })));
  return v_flex().flex_none().children(rows);
}
