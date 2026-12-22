// node extras/self-check.mjs — pure-logic checks for the mods (no Herdr needed).
import fs from "fs"; import os from "os"; import path from "path"; import { execFileSync } from "child_process"; import { fileURLToPath } from "url";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "mods");
const part = (f, from, to) => { const s = fs.readFileSync(path.join(root, f), "utf8"); return s.slice(s.indexOf(from), to ? s.indexOf(to) : undefined); };
const load = (code) => import("data:text/javascript," + encodeURIComponent(code));
const ok = (c, m) => { if (!c) { console.error("FAIL", m); process.exitCode = 1; } };

const pal = await load(part("git-panel/ui.js", "const lum", "// Components bound"));
// roles come from the theme (state hues saturated by vivid); text on a filled button is whichever of white/ink reads better
const T = { surface: "#17191c", accent: "#3b82f6", ansi1: "#e06c75", ansi2: "#98c379", ansi3: "#e5c07b", ansi5: "#c678dd", ansi6: "#56b6c2" };
const P = pal.palette(T);
ok(P.primary === T.accent && P.success === pal.vivid(T.ansi2, true, T.surface) && P.danger === pal.vivid(T.ansi1, true, T.surface), "roles follow the theme (state colours: the theme hue, saturated)");
for (const f of ["#3b82f6", "#e5c07b", "#e06c75", "#ffffff", "#111111"]) ok(pal.contrast(pal.onColor(f), f) >= Math.max(pal.contrast("#ffffff", f), pal.contrast("#0b1220", f)) - 1e-9, `on-colour for ${f}`);
const { gitPath } = await load(part("git-panel/review.js", "export function gitPath", "// Splits `git diff`"));
ok(gitPath("b/my file.txt\t") === "b/my file.txt", "diff path with space");
ok(gitPath('"b/a\\"b.txt"') === 'b/a"b.txt', "C-quoted diff path");
ok(gitPath('"b/caf\\303\\251.txt"') === "b/café.txt", "octal UTF-8 diff path");
const { parseStatus } = await load(part("git-panel/lib.js", "export function parseStatus", "// Commit graph lanes"));
ok(parseStatus("# branch.oid a\0# branch.head x\0# branch.upstream origin/x\0").gone, "upstream gone");
const { jsonRows } = await load(part("code-editor/json.js", "export function jsonRows", "// self-check"));
ok(jsonRows({ a: 1, b: [1, 2] }, new Set(), new Set()).rows.length === 3, "json tree depth 1");
// partial staging and conflict blocks (git-panel/patch.js; the live copy until sync-from-live brings it here)
const patchSrc = [path.join(root, "git-panel/patch.js"), path.join(process.env.HERDR_APP_HOME ?? path.join(os.homedir(), ".config/herdr-app"), "mods/git-panel/patch.js")].find((f) => fs.existsSync(f));
const pt = await load(fs.readFileSync(patchSrc, "utf8"));
const src = (f, from, to) => { const c = [path.join(root, f), path.join(process.env.HERDR_APP_HOME ?? path.join(os.homedir(), ".config/herdr-app"), "mods", f)].map((x) => (fs.existsSync(x) ? fs.readFileSync(x, "utf8") : "")).find((x) => x.includes(from)) ?? ""; return c.slice(c.indexOf(from), c.indexOf(to)); };
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gp-check-")), sh = (...a) => execFileSync("git", a, { cwd: tmp, encoding: "utf8" });
  const write = (t) => fs.writeFileSync(path.join(tmp, "f.txt"), t), index = () => sh("show", ":f.txt");
  // stage (or unstage) the changed lines `pick` chooses, from a fresh index `base` and worktree `work`
  const run = (base, work, pick, reverse = false) => {
    write(base); sh("add", "f.txt");
    if (reverse) { write(work); sh("add", "f.txt"); }
    write(work);
    const diff = sh("-c", "core.quotepath=false", "diff", "--no-color", ...(reverse ? ["--cached"] : []), "--", "f.txt"), L = diff.split("\n");
    const sel = new Set(L.map((l, k) => [l, k]).filter(([l], k) => k > L.findIndex((x) => x.startsWith("@@")) && /^[-+]/.test(l) && pick(l)).map(([, k]) => k));
    fs.writeFileSync(path.join(tmp, "p.patch"), pt.partialPatch(diff, sel, reverse));
    sh("apply", "--cached", ...(reverse ? ["-R"] : []), "p.patch");
    return index();
  };
  try {
    sh("init", "-q");
    ok(run("a\nb\nc\n", "a\nX\nb\nY\nc\nZ\n", (l) => l === "+Y") === "a\nb\nY\nc\n", "stage one '+' of many");
    ok(run("a\nb\nc\nd\n", "a\nd\n", (l) => l === "-c") === "a\nb\nd\n", "stage one '-' of many");
    ok(run("a\nb\nc\n", "a\nB\nc\nD\n", (l) => l === "-b" || l === "+D") === "a\nc\nD\n", "stage mixed lines");
    ok(run("a\nb\nc\n", "a\nX\nb\nY\nc\n", (l) => l === "+X", true) === "a\nb\nY\nc\n", "unstage one line");
    ok(run("a\r\nb\r\n", "a\r\nX\r\nb\r\nY\r\n", (l) => l === "+Y\r") === "a\r\nb\r\nY\r\n", "CRLF lines");
    ok(run("a\nb", "a\nb\nc", (l) => l === "+c") === "a\nb\nc", "no newline at end");
    ok(pt.partialPatch("@@ -1 +1 @@\n-a\n+b\n", new Set()) === null, "nothing selected");
  } catch (e) { ok(false, `partial patch with git: ${e.stderr ?? e.message}`); }
  fs.rmSync(tmp, { recursive: true, force: true });

  const c = "x\r\n<<<<<<< HEAD\r\nours\r\n||||||| base\r\nold\r\n=======\r\ntheirs\r\n>>>>>>> feature\r\ny\r\n<<<<<<<< not a marker\r\n<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> topic\n";
  const { blocks } = pt.parseConflicts(c);
  ok(blocks.length === 2 && blocks[0].ours.label === "HEAD" && blocks[0].theirs.label === "feature" && blocks[0].base?.label === "base", "conflict labels, diff3 base");
  ok(pt.resolveConflict(c, 0, "theirs").startsWith("x\r\ntheirs\r\ny\r\n"), "accept incoming keeps CRLF");
  ok(pt.resolveConflict(pt.resolveConflict(c, 1, "both"), 0, "ours") === "x\r\nours\r\ny\r\n<<<<<<<< not a marker\r\nA\nB\n", "accept both / current");
  ok(pt.parseConflicts("<<<<<<< HEAD\na\n=======\nb\n").blocks.length === 0, "unclosed block is text");
}
const { parseProblems } = await load(part("devtools/parse.js", "// Joins a checker's relative path"));
{ // Dev → Problems: checker output -> [{file, line, col, sev, msg}]
  const R = "/w/app", one = (txt, sev) => parseProblems(txt, R, sev);
  const v = one("# x\n./pkg/a.go:12:3: printf: bad verb\n", "error");
  ok(v.length === 1 && v[0].file === "/w/app/pkg/a.go" && v[0].line === 12 && v[0].col === 3 && v[0].sev === "error", "go vet line");
  const ts = one("src/b.ts(3,5): error TS2322: Type 'x' is bad.\nsrc/c.ts(1,1): warning TS6133: unused");
  ok(ts.length === 2 && ts[0].file === "/w/app/src/b.ts" && ts[0].msg.startsWith("TS2322") && ts[1].sev === "warning", "tsc lines");
  const es = one("/w/app/d.js:2:1: Missing semicolon. [Warning/semi]\n/w/app/d.js:1:7: unused [Error/no-unused-vars]", "warning");
  ok(es.length === 2 && es[0].sev === "warning" && es[1].sev === "error" && es[0].rel === "d.js", "eslint unix");
  const st = one("/w/app/e.js\n  1:7  error  'x' is unused  no-unused-vars\n  2:1  warning  Missing semicolon  semi\n\n✖ 2 problems");
  ok(st.length === 2 && st[0].file === "/w/app/e.js" && st[0].sev === "error" && st[1].line === 2, "eslint stylish");
  const rf = one("lib/../py/f.py:1:8: F401 [*] `os` imported but unused\nFound 1 error.", "warning");
  ok(rf.length === 1 && rf[0].file === "/w/app/py/f.py" && rf[0].sev === "warning", "ruff concise, relative path resolved");
  { const w = one("C:\\x\\y.ts:1:2: bad\nC:/x/y.ts:1:2: bad\nD:\\a.ts(1,2): error TS1: x"); ok(w.length === 2 && w[0].file === "C:/x/y.ts" && w[1].file === "D:/a.ts", "Windows paths read with forward slashes, deduped"); }
  ok(one("./a.go:1:1: x\n./a.go:1:1: x").length === 1, "duplicates folded");
}
// code-editor: project search, outline symbols, git porcelain, agent files (live copy until synced)
{
  const S = await load(src("code-editor/search.js", "export const LIMIT", "// ---- end pure"));
  const rx = S.buildRegex("a.b", { cs: false, word: false, re: false });
  ok(S.rangesIn("xA.B a.b axb", rx).length === 2, "literal search escapes regex chars, ignores case");
  ok(S.rangesIn("foo foobar", S.buildRegex("foo", { cs: true, word: true, re: false })).length === 1, "whole word");
  let bad = false; try { S.buildRegex("(", { re: true }); } catch { bad = true; } ok(bad, "invalid regex throws");
  const rg = '{"type":"begin","data":{"path":{"text":"./my f.txt"}}}\n{"type":"match","data":{"path":{"text":"./my f.txt"},"lines":{"text":"a foo b\\n"},"line_number":3}}\n';
  const h = S.parseHits("rg", rg, S.buildRegex("foo", { re: false }));
  ok(h.files[0]?.path === "my f.txt" && h.files[0].lines[0].n === 3 && h.matches === 1, "rg --json parse, path with space");
  const g = S.parseHits("git", "x:y.txt\x002\x00foo:x\nz.txt\x0010:foo\n", S.buildRegex("foo", {}));
  ok(g.files.length === 2 && g.files[0].path === "x:y.txt" && g.files[1].lines[0].n === 10, "git grep -z / grep --null parse");
  ok(S.replaceIn("a1 a2", S.buildRegex("a(\\d)", { re: true, cs: true }), "b$1", true).out === "b1 b2", "regex replace with $1");
  ok(S.replaceIn("x.x", S.buildRegex(".", {}), "$&", false).out === "x$&x", "literal replace keeps $");
  const Y = await load(src("code-editor/symbols.js", "const ID", "// ---- end pure"));
  const js = Y.symbolsOf("export function a() {}\nclass B {\n  async m(x) {\n  if (x) {\n}\nconst c = (y) => y;\n", "js").map((s) => s.name).join();
  ok(js === "a,B,m,c", "js symbols: " + js);
  ok(Y.symbolsOf("# T\n```\n# no\n```\n## U", "markdown").map((s) => s.name + s.depth).join() === "T0,U1", "md headings skip fences");
  ok(Y.symbolsOf("func (r *R) Get() {}\nfunc main() {}\ntype R struct{}", "go").map((s) => s.kind).join() === "method,function,type", "go symbols");
  ok(Y.symbolsOf("class A:\n    def b(self):", "python").map((s) => s.name + s.depth).join() === "A0,b1", "py symbols");
  const E = await load(src("code-editor/explorer.js", "export function parsePorcelain", "// ---- end pure"));
  const st = E.parsePorcelain(" M src/a.js\0?? new/\0UU c.js\0", "/r", "/r");
  const ig = E.parsePorcelain("!! dist/\0!! .env\0", "/r", "/r");
  ok(ig.ignored.has("/r/dist") && ig.ignored.has("/r/.env") && !ig.status.size && !ig.dirty.size, "ignored entries are not changes");
  ok(st.status.get("/r/src/a.js") === "M" && st.status.get("/r/new") === "U" && st.status.get("/r/c.js") === "!" && st.dirty.has("/r/src"), "porcelain parse");
}
{ // code-editor find view: syntax tokens cut at the matches
  const F = await load(src("code-editor/file.js", "export function markLine", "// ---- end pure"));
  const out = F.markLine([["const ", "kw"], ["needle", "var"]], [[0, 6, 9]]);
  ok(out.map((p) => `${p.text}:${p.hit}`).join("|") === "const :null|nee:0|dle:null", "markLine cuts at a match");
  ok(F.markLine([["abcdef", null]], [[3, 1, 3]], 2).map((p) => `${p.text}:${p.hit}`).join("|") === "c:3|def:null", "markLine skips the front");
}
{ // code-editor "Run tests for this file": project root + runner per file type (DRY=1 prints the command)
  const { execFileSync } = await import("node:child_process"), fs = await import("node:fs"), os = await import("node:os");
  const sh = eval(fs.readFileSync(new URL("../mods/code-editor/tests.js", import.meta.url), "utf8").match(/export const TEST_SH = (`[\s\S]*?`);/)[1]);
  const T = fs.mkdtempSync(`${os.tmpdir()}/tst-`), mk = (f, c = "") => { fs.mkdirSync(`${T}/${f}`.replace(/\/[^/]*$/, ""), { recursive: true }); fs.writeFileSync(`${T}/${f}`, c); };
  ["g/go.mod", "g/pkg/a.go", "r/Gemfile", "r/app/models/user.rb", "r/spec/models/user_spec.rb", "p/pyproject.toml", "p/tests/test_x.py"].forEach((f) => mk(f));
  mk("n/package.json", '{"devDependencies":{"jest":"1"}}'); mk("n/src/a b.ts");
  const cmd = (f) => execFileSync("sh", ["-c", sh, "_", `${T}/${f}`], { env: { ...process.env, DRY: "1" } }).toString().trim();
  ok(cmd("g/pkg/a.go") === "go test ./pkg/", "go test package");
  ok(cmd("n/src/a b.ts") === "npx jest --findRelatedTests src/a b.ts", "jest related");
  ok(cmd("r/app/models/user.rb") === "bundle exec rspec spec/models/user_spec.rb", "rspec maps app file to spec");
  ok(cmd("p/tests/test_x.py") === "python -m pytest tests/test_x.py", "pytest");
  fs.rmSync(T, { recursive: true });
}
{ // Dev env vault: shared prefix dropped, 3+ keys with the same next segment become a sub-group
  const D = await load(part("devtools/parse.js", "export function groupEnv"));
  const keys = ["VITE_APP_URL", "VITE_DATADOG_A", "VITE_DATADOG_B", "VITE_DATADOG_C", "VITE_X", "OTHER"];
  const r = D.groupEnv(keys);
  ok(r.prefix === "VITE_", "env prefix");
  const dd = r.groups.find((g) => g.name === "DATADOG_");
  ok(dd && dd.items.map((i) => i.short).join() === "A,B,C", "env sub-group short names");
  ok(r.groups.map((g) => `${g.name}:${g.items.map((i) => i.short).join("+")}`).join("|") === "null:APP_URL|DATADOG_:A+B+C|null:X+OTHER", "env groups stay in file order; non-prefixed key whole");
  ok(D.groupEnv(["A_1", "B_2"]).prefix === null, "few keys: no prefix");
}
// API panel: the YAML reader and the OpenAPI model on a small spec with the awkward bits.
{
  const { parseYaml } = await import(new URL("../mods/api-docs/yaml.js", import.meta.url));
  const { model, params, requestBodies, responses, typeLabel, children, lineOf } = await import(new URL("../mods/api-docs/model.js", import.meta.url));
  const text = [
    "openapi: 3.0.1 # comment", "info:", "  title: 'It''s an API'", "  version: 1.0", "  description: |", "    one", "      two", "", "  summary: >-", "    folded", "    text",
    "paths:", "  '/users/{id}':", "    parameters:", "      - $ref: '#/components/parameters/Id'", "    get:", "      tags: [users, \"a, b\"]", "      responses:",
    "        '200':", "          description: ok", "          content:", "            application/json:", "              schema:", "                $ref: '#/components/schemas/User'",
    "        default: &err", "          description: \"bad\\tthing\"", "    post:", "      requestBody:", "        required: true", "        content:", "          application/json:",
    "            schema: {type: object, required: [name], properties: {name: {type: string}, tags: {type: array, items: {type: string, format: uuid}}}}", "      responses:", "        '500': *err",
    "components:", "  parameters:", "    Id: {name: id, in: path, required: true, schema: {type: string}}", "  schemas:", "    Base: &base", "      type: object",
    "      properties:", "        id: {type: integer}", "    User:", "      allOf:", "        - $ref: '#/components/schemas/Base'", "        - type: object", "          properties:",
    "            friend:", "              $ref: '#/components/schemas/User'", "            nums: [1, 1.5, 007]", "list:", "- a", "- - b", "  - c", "- k: v", "  w: 2",
  ].join("\n");
  const y = parseYaml(text), m = model(y), get = m.ops.find((o) => o.method === "get"), post = m.ops.find((o) => o.method === "post");
  const eq = (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) { console.log(`api-docs: ${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); process.exitCode = 1; } };
  eq([y.openapi, y.info.title, y.info.version, y.info.description, y.info.summary], ["3.0.1", "It's an API", "1.0", "one\n  two\n", "folded text"], "scalars");
  eq(y.paths["/users/{id}"].get.tags, ["users", "a, b"], "flow list");
  eq(y.paths["/users/{id}"].post.responses["500"].description, "bad\tthing", "alias + escapes");
  eq(y.list, ["a", ["b", "c"], { k: "v", w: 2 }], "sequences");
  eq(y.components.schemas.User.allOf[1].properties.nums, [1, 1.5, "007"], "numbers as written");
  eq([m.title, m.version, m.ops.length, m.tags, m.schemas], ["It's an API", "1.0", 2, ["users", "default"], ["Base", "User"]], "model");
  eq(params(y, get).map((p) => p.name), ["id"], "path-level $ref parameter");
  eq(typeLabel(y, responses(y, get)[0].contents[0].schema), "User", "ref label");
  eq(children(y, { $ref: "#/components/schemas/User" }).map((c) => `${c.name}:${typeLabel(y, c.schema)}`), ["id:integer", "friend:User", "nums:"], "allOf merged");
  const rb = requestBodies(y, post);
  eq([rb.required, children(y, rb.contents[0].schema).map((c) => `${c.name}${c.required ? "*" : ""}:${typeLabel(y, c.schema)}`)], [true, ["name*:string", "tags:string<uuid>[]"]], "request body");
  eq(lineOf(text, "/users/{id}", "post"), 27, "line of an operation");
}

// Every mod file parses as an ES module (Herdr refuses to load a mod with a syntax error).
for (const m of fs.readdirSync(root)) for (const f of fs.readdirSync(path.join(root, m)).filter((f) => f.endsWith(".js"))) {
  try { execFileSync(process.execPath, ["--input-type=module", "--check"], { input: fs.readFileSync(path.join(root, m, f)), stdio: ["pipe", "ignore", "pipe"] }); }
  catch (e) { console.log(`syntax error: mods/${m}/${f}\n${String(e.stderr).split("\n").slice(0, 5).join("\n")}`); process.exitCode = 1; }
}
// state colours: vivid, yet readable (≥ 4.5:1) on dark and light backgrounds
{
  const src = (await import("node:fs")).readFileSync(new URL("../mods/git-panel/ui.js", import.meta.url), "utf8").replace(/^import .*(gpui|herdr).*$/gm, "");
  const { vivid, contrast } = await load(src);
  for (const c of ["#e06c75", "#98c379", "#e5c07b", "#61afef", "#56b6c2", "#c678dd", "#808080"])
    for (const bg of ["#21252b", "#1e1e1e", "#ffffff", "#f6f8fa"]) ok(contrast(vivid(c, bg !== "#ffffff" && bg !== "#f6f8fa", bg), bg) >= 4.5, `vivid ${c} on ${bg}`);
}
// word-level diff: pairing removed/added lines and the changed middle
{
  const dt = await import(new URL("../mods/git-panel/difftext.js", import.meta.url));
  try { dt.selfTest(); } catch (e) { ok(false, `difftext: ${e.message}`); }
}
console.log(process.exitCode ? "self-check FAILED" : "self-check ok");
