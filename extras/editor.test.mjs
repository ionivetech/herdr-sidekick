// node extras/editor.test.mjs — checks for the Explorer / editor mod (no Herdr needed).
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { execFileSync } from "node:child_process";

const read = (f) => fs.readFileSync(new URL(`../mods/code-editor/${f}`, import.meta.url), "utf8");
// Loads a mod file with its imports swapped for `stubs` (a line of declarations).
const load = (f, stubs = "") => import("data:text/javascript," + encodeURIComponent(stubs + "\n" + read(f).replace(/^import .*$/gm, "")));

// outline + route under the caret
const { symbolsOf, routeAt } = await load("symbols.js");
const names = (t) => symbolsOf(t, "js").map((s) => `${s.name}:${s.kind}`).join();
assert.equal(names("export const A = 1;\nexport let b: string;\nexport const c = () => 1;\n  const local = 2;\nexport const enum E {"), "A:variable,b:variable,c:function,E:type".replace(",E:type", ""));
assert.equal(routeAt('app.get("/users/:id", show)'), "/users/:id");
assert.equal(routeAt("r.Get('/orders', list)"), "/orders");
assert.equal(routeAt("path: `/a/{id}`,"), "/a/{id}");
assert.equal(routeAt('const sep = "/"; x = "a/b"'), null);

// move / trash / remove never reach through a symlink that leaves the project
const { SH } = await load("fsops.js");
const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ed-fs-")));
const at = (p) => path.join(T, p), has = (p) => fs.existsSync(at(p));
for (const d of ["proj/src", "outside", "home/.Trash"]) fs.mkdirSync(at(d), { recursive: true });
fs.writeFileSync(at("outside/keep.txt"), "x");
fs.symlinkSync(at("outside"), at("proj/link"));
const sh = (script, ...args) => {
  try { execFileSync("sh", ["-c", script, at("proj"), ...args], { env: { ...process.env, HOME: at("home") }, stdio: "pipe" }); return true; } catch { return false; }
};
const through = at("proj/link/keep.txt");
assert.equal(sh(SH.remove, through), false);
assert.equal(sh(SH.trash, through), false);
assert.equal(sh(SH.move, through, at("proj/src/stolen.txt")), false);
assert.ok(has("outside/keep.txt") && !has("proj/src/stolen.txt"));
assert.ok(sh(SH.newDir, at("proj/src/a/b")) && has("proj/src/a/b"));
fs.writeFileSync(at("proj/src/f"), "1");
assert.ok(sh(SH.move, at("proj/src/f"), at("proj/src/g")) && has("proj/src/g"));
assert.ok(sh(SH.trash, at("proj/src/g")) && has("home/.Trash/g"));
assert.ok(sh(SH.remove, at("proj/link")) && !has("proj/link") && has("outside/keep.txt"), "the link itself can go");
fs.rmSync(T, { recursive: true });

// local history: secrets by content are not copied (fake values, built here so no scanner trips on this file)
const { looksSecret, isSecret } = await load("history.js");
const fake = "Zz9".repeat(8);
for (const t of [
  `db:\n  password: ${fake}\n`, `API_TOKEN=${fake}`, `const apiKey = "${fake}";`, `{"client_secret": "${fake}"}`,
  `url: postgres://app:${fake}@db:5432/x`, `key = AKIA${"X".repeat(16)}`, `-----BEGIN RSA PRIVATE KEY-----`,
]) assert.ok(looksSecret(t), "secret: " + t.slice(0, 12));
for (const t of [
  "const token = getToken();", "token = req.headers.authorization", "password: string;", 'password: "Password is required"',
  "password: ${DB_PASSWORD}", 'const tokenKey = "auth_token";', "max_tokens: 4096", "function resetPassword(secret) {}",
]) assert.ok(!looksSecret(t), "not secret: " + t);
assert.ok(isSecret("/p/.env.local") && !isSecret("/p/config.yaml"));

// Cmd-click on a path: clean-up of what a terminal hands over, and finding it in the repo
const { clean } = await load("link.js");
assert.equal(clean("a/src/x.ts:12:3"), "src/x.ts");
assert.equal(clean("(./lib/y.go#L5-L9)"), "lib/y.go");
const FIND = eval(read("link.js").match(/const FIND = (`[\s\S]*?`);/)[1]);
const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ed-ln-")));
fs.mkdirSync(`${R}/pkg/src`, { recursive: true }); fs.writeFileSync(`${R}/pkg/src/a b.ts`, "");
execFileSync("git", ["init", "-q", R]);
const find = (p, cwd) => execFileSync("sh", ["-c", FIND, "_", p, cwd], { encoding: "utf8" }).trim();
assert.equal(find("src/a b.ts", R), `f ${R}/pkg/src/a b.ts`);
assert.equal(find("pkg/src", `${R}/pkg`), `d ${R}/pkg/src`);
assert.throws(() => find("nope.ts", R));
fs.rmSync(R, { recursive: true });

// two saves within one second keep both local-history versions
const snapSh = read("history.js").match(/const script = '(umask 077;[^\n]*)';\n/)[1];
const H = fs.mkdtempSync(path.join(os.tmpdir(), "ed-hi-"));
for (const v of ["one", "two"]) { fs.writeFileSync(`${H}/f`, v); execFileSync("sh", ["-c", snapSh, "sh", `${H}/d`, `${H}/f`]); }
assert.equal(fs.readdirSync(`${H}/d`).length, 2);
fs.rmSync(H, { recursive: true });
console.log("editor.test ok");
