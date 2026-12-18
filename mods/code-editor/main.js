import { View } from "gpui-kit";
import { props } from "herdr";
import { Explorer } from "./explorer.js";
import { FileTab } from "./file.js";
import { Menu, Prompt } from "./popups.js";
import { SearchTab } from "./search.js";
import { fwd } from "./ui.js";

// One mod, five roles by props: { file } is the editor for one file (one Herdr tab per file);
// { search } is project search as a big tab; { role: "menu" | "prompt" } are the explorer's popup and dialog;
// otherwise the explorer panel.
export default class CodeEditor extends View {
  init(_props, cx) {
    const p0 = props(), p = p0 && { ...p0, file: fwd(p0.file, p0.on), root: fwd(p0.root, p0.on) }; // Windows: C:\x → C:/x
    this.part = p?.file ? new FileTab() : p?.search ? new SearchTab() : p?.role === "menu" ? new Menu() : p?.role === "prompt" ? new Prompt() : new Explorer();
    this.part.init(cx, p);
  }

  render(cx) { return this.part.render(cx); }

  async close(cx) { await this.part.close?.(cx); }
}
