import assert from "node:assert";
import { readFileSync } from "node:fs";
// syntax.js imports Herdr's runtime; stub the two imports so it runs in plain node
const src = readFileSync(new URL("../mods/git-panel/syntax.js", import.meta.url), "utf8")
  .replace('import { settings } from "herdr";', "const settings = () => ({ dark: true });")
  .replace('import { mix, vivid } from "./ui.js";', "const mix = (a) => a, vivid = (c) => c;");
const { tokens, pieces, langOf } = await import(`data:text/javascript;base64,${Buffer.from(src).toString("base64")}`);
const j = (l, s) => tokens(l, s).map(([t, r]) => `${r ?? "-"}:${t}`).join("|");
assert.equal(langOf("internal/app/config.go"), "go"); assert.equal(langOf("README"), null); assert.equal(langOf("a/Makefile"), "sh");
assert.match(j("go", 'if err := f(x); err != nil {'), /kw:if/); assert.match(j("go", 'if err := f(x); err != nil {'), /fn:f/); assert.match(j("go", 'if err := f(x); err != nil {'), /num:nil/);
assert.match(j("go", '`mapstructure:"jwt_secret"`'), /str:`mapstructure:"jwt_secret"`/);
assert.match(j("go", 'x := 10 // ten'), /num:10/); assert.match(j("go", 'x := 10 // ten'), /com:\/\/ ten/);
assert.match(j("ts", 'const url = "http://a.b/c"; // ok'), /str:"http:\/\/a.b\/c"/); // // inside a string is not a comment
assert.match(j("ts", 'const url = "http://a.b/c"; // ok'), /com:\/\/ ok/);
assert.match(j("yaml", '  - name: RLS'), /prop:name/); assert.match(j("yaml", 'tag: v1.4.0 # c'), /com:# c/);
assert.match(j("json", '  "a": "b",'), /prop:"a"/); assert.match(j("json", '  "a": "b",'), /str:"b"/);
assert.match(j("py", 'def f(x): return None  # hi'), /kw:def/); assert.match(j("py", 'def f(x): return None  # hi'), /com:# hi/);
assert.match(j("rs", "let a = 'x';"), /kw:let/); // lifetimes/chars do not crash
assert.match(j("go", 'a.range(x)'), /fn:range/); // a keyword after "." is a method, not a keyword
// joined pieces always equal the line, with or without a changed-word range
for (const [l, s] of [["go", 'if err := f(x); err != nil { // c'], ["yaml", "  - name: a # b"], ["ts", "const s = `a ${b}`;"], ["json", '{"a": [1, 2, "x\\"y"]}']]) {
  const colors = { kw: "K", str: "S", com: "C", fn: "F", type: "T", num: "N", prop: "P" };
  assert.equal(pieces(l, s, null, colors).map((p) => p.text).join(""), s);
  assert.equal(pieces(l, s, [3, 9], colors).map((p) => p.text).join(""), s);
  assert.equal(pieces(l, s, [3, 9], colors).filter((p) => p.hot).map((p) => p.text).join(""), s.slice(3, 9));
}
assert.deepEqual(tokens("go", ""), [["", null]]);
console.log("syntax ok");
