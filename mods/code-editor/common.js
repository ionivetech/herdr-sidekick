import { spaces, panes, focused, shared, setShared, run, settings } from "herdr";
import { fwd } from "./ui.js";

export const msg = (e) => String(e?.message ?? e);
export const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);

// Where the person is working: the focused terminal's folder. When a mod pane (a file or diff tab)
// has the focus there is no folder, so the last one seen in this space stays.
const lastBySpace = new Map(); // a file or diff tab has no terminal, so remember each space's folder
export function location() {
  const space = spaces().find((s) => s.active), f = focused(), ps = panes(), sid = space?.id;
  const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  // Only trust a pane that really belongs to the shown space (right after a switch the focus can lag).
  const pane = f?.pane ? ps.find((p) => p.pane === f.pane && tabIds.has(p.tab)) : null;
  const cwd = fwd(pane?.cwd || (f?.pane === null ? f.cwd : null), on);
  if (cwd) { lastBySpace.set(sid, { cwd, on }); if (lastBySpace.size > 30) lastBySpace.delete(lastBySpace.keys().next().value); return { cwd, on }; }
  const kept = lastBySpace.get(sid);
  if (kept) return kept;
  const term = ps.find((p) => p.terminal && p.cwd && tabIds.has(p.tab));
  if (term) return { cwd: fwd(term.cwd, on), on };
  return { cwd: fwd(space?.folder, on), on };
}

// File and folder icons come from the shared icon set (mods/devicons, Material Icon Theme, updatable).
export { icon } from "./resolve.js";

// ---- editor language / indent ----------------------------------------------------------------
const LANG = {};
for (const [lang, exts] of Object.entries({
  js: "js mjs cjs ts mts cts jsx tsx", json: "json jsonc json5 webmanifest", html: "html htm xhtml vue svelte astro ejs hbs njk twig", xml: "xml svg plist xsl xsd", css: "css scss less pcss",
  markdown: "md markdown mdx", rust: "rs", python: "py pyi", go: "go", c: "c h", cpp: "cpp cc cxx hpp hh", bash: "sh bash zsh env envrc",
  yaml: "yaml yml toml", sql: "sql", java: "java cs scala groovy gradle dart", ruby: "rb rake gemspec", php: "php phtml", swift: "swift", kotlin: "kt kts", lua: "lua",
  cmake: "cmake", dockerfile: "dockerfile", makefile: "makefile mk",
})) for (const e of exts.split(" ")) LANG[e] = lang;
const FILENAMES = { dockerfile: "dockerfile", makefile: "makefile", gnumakefile: "makefile", justfile: "makefile", "cmakelists.txt": "cmake", gemfile: "ruby", rakefile: "ruby", ".bashrc": "bash", ".zshrc": "bash", ".zprofile": "bash", ".profile": "bash", ".env": "bash" };
// Herdr's editor ships a fixed set of grammars. Near relatives borrow one (a Vue file is coloured as
// HTML), and the status bar says so instead of pretending.
const NAMED = { vue: "Vue (HTML colours)", svelte: "Svelte (HTML colours)", astro: "Astro (HTML colours)", ejs: "EJS (HTML colours)", hbs: "Handlebars (HTML colours)", njk: "Nunjucks (HTML colours)", twig: "Twig (HTML colours)", scss: "SCSS (CSS colours)", less: "Less (CSS colours)", pcss: "PostCSS (CSS colours)", cs: "C# (Java colours)", scala: "Scala (Java colours)", groovy: "Groovy (Java colours)", gradle: "Gradle (Java colours)", dart: "Dart (Java colours)", mdx: "MDX (Markdown colours)", toml: "TOML (YAML colours)", env: "Env (Shell colours)", json5: "JSON5 (JSON colours)" };
export const langName = (name) => NAMED[name.split(".").pop().toLowerCase()] ?? null;
export const langOf = (name) => FILENAMES[name.toLowerCase()] ?? (name.toLowerCase().startsWith(".env") ? "bash" : null) ?? LANG[name.split(".").pop().toLowerCase()] ?? "text";

export function indentOf(text) {
  if (/^\t/m.test(text)) return { size: 4, tabs: true };
  let min = 99;
  for (const l of text.split("\n", 400)) { const n = l.length - l.trimStart().length; if (n > 0 && l.trim()) min = Math.min(min, n); }
  return { size: min >= 8 && min < 99 ? 8 : min >= 4 && min < 99 ? 4 : 2, tabs: false };
}

// ---- which Herdr tab shows which file (shared between the explorer and the file tabs) ---------
const patch = (key, path, value) => {
  const cur = { ...(shared(key) ?? {}) };
  if (value === undefined || value === false) delete cur[path]; else cur[path] = value;
  const ks = Object.keys(cur); if (ks.length > 300) for (const k of ks.slice(0, ks.length - 300)) delete cur[k]; // keep the shared maps small
  setShared(key, cur);
};
export const setOpen = (path, tabId) => patch("code-editor.open", path, tabId);
export const setDirty = (path, dirty) => patch("code-editor.dirty", path, dirty);
export const openTabs = () => shared("code-editor.open") ?? {};
export const dirtyFiles = () => shared("code-editor.dirty") ?? {};

// A tab id is only trusted when that tab really holds one of our mod panes: never act on a
// terminal tab because of a stale or wrong id.
export const liveTab = (id, mod) => !!id && panes().some((p) => p.tab === id && p.mod === mod);

// The tab this mod copy lives in: by its pane id when Herdr gives one, else the one fresh tab that
// has the given name and holds only this mod's pane. null when it can't be told for sure.
export function findOwnTab(mod, paneId, name, taken) {
  const ps = panes();
  const own = paneId && ps.find((p) => p.pane === paneId && p.mod === mod);
  if (own) return own.tab;
  const cand = spaces().flatMap((s) => s.tabs ?? []).filter((t) => t.name === name && !taken.includes(t.id)
    && ps.some((p) => p.tab === t.id && p.mod === mod) && !ps.some((p) => p.tab === t.id && p.mod !== mod));
  return cand.length === 1 ? cand[0].id : null;
}

// Opens `path` as a Herdr tab, or selects the tab that already shows it.
// `line` (1-based) also moves the cursor there, in a tab that is already open too.
// sel: [from, to] columns on that line (a search hit) to select, so the eye finds it; gone at the next move.
export function openFile(root, on, path, line, space, sel = null) {
  const name = baseName(path), id = openTabs()[path];
  if (line) patch("code-editor.goto", path, { line, sel, n: Date.now() });
  setShared("code-editor.focus", { path, n: Date.now() });
  if (liveTab(id, "code-editor")) run("tab.select", { id });
  else run("tab.new", { name, mod: "code-editor", props: { file: path, root, on, line: line ?? null, sel }, ...(space ? { space } : {}) });
}

// Opens `path` and turns on its History panel ("hist") or Blame ("blame"); the file tab picks it up from
// shared "code-editor.act" (a tab already open too). See FileTab.checkAct.
export function openFileWith(root, on, path, act) {
  setShared("code-editor.act", { path, act, n: Date.now() });
  openFile(root, on, path);
}

// Shows the Explorer panel in its search mode (⌘⇧F), with `text` as the query when given.
export function searchInExplorer(text) {
  setShared("code-editor.find", { text: text ?? "", n: Date.now() });
  run("layout.select", { stack: "panel-body", child: "editor" });
  run("layout.show", { id: "panel" });
}

// Shows the Explorer panel and opens the tree at `path` (a folder, or a file to highlight).
export function revealInExplorer(path, on = null) {
  setShared("code-editor.reveal", { path, on, n: Date.now() });
  run("layout.select", { stack: "panel-body", child: "editor" });
  run("layout.show", { id: "panel" });
}

// keys.json "mod:code-editor" commands: the editor would eat these keys, so whichever copy of this mod
// hears one passes it to the file tab on screen.
export const FILE_KEYS = ["find-in-file", "replace-in-file", "outline", "preview"];
export function askFile(command) {
  if (FILE_KEYS.includes(command)) setShared("code-editor.key", { command, n: Date.now() });
}

// Closes the tabs for `path` (or everything under it), except ones with unsaved edits.
export function closeTabsFor(path) {
  for (const [p, id] of Object.entries(openTabs()))
    if ((p === path || p.startsWith(path + "/")) && !dirtyFiles()[p] && liveTab(id, "code-editor")) run("tab.close", { id, confirmed: true });
}

// Same as ui.js mix(); kept under the old name for the files that import it.
export { mix as tint } from "./ui.js";

export const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"]);
export const extOf = (name) => (name.includes(".") ? name.split(".").pop().toLowerCase() : "");
export const LABELS = { js: "JavaScript / TypeScript", json: "JSON", html: "HTML", xml: "XML", css: "CSS", markdown: "Markdown", rust: "Rust", python: "Python", go: "Go", c: "C", cpp: "C++", bash: "Shell", yaml: "YAML / TOML", sql: "SQL", java: "Java", ruby: "Ruby", php: "PHP", swift: "Swift", kotlin: "Kotlin", lua: "Lua", cmake: "CMake", dockerfile: "Dockerfile", makefile: "Makefile", text: "Plain Text" };
