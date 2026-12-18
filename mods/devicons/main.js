import { View, div } from "gpui-kit";

// Asset-only mod: it holds the shared file/folder icons (icons/) that code-editor, git-panel and
// tasks draw as `mods/devicons/icons/<name>.svg`. Nothing to see here; update.mjs refreshes them.
export default class DevIcons extends View {
  render() { return div(); }
}
