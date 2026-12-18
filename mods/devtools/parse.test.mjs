import assert from "node:assert/strict";
import { taskfileTasks, jsonScripts, rakeTasks, todoHits, cwds, packageScripts, packageManager, makeTargets, justRecipes, envPairs, listeners, winListeners, parseProblems, resolvePath } from "./parse.js";

assert.deepEqual(packageScripts('{"scripts":{"build":"vite build","prebuild":"x","dev":"vite","pretest":"y"}}'), [{ name: "build", cmd: "vite build" }, { name: "dev", cmd: "vite" }, { name: "pretest", cmd: "y" }]);
assert.deepEqual(packageScripts("not json"), []);
assert.equal(packageManager('{"packageManager":"pnpm@9.1.0"}', new Set()), "pnpm");
assert.equal(packageManager("{}", new Set(["yarn.lock"])), "yarn");
assert.equal(packageManager("{}", new Set()), "npm");

const mk = `CC := gcc\n.PHONY: all test\n# Build everything\nall: deps\n\tcc x\n\ntest: ## Run tests\n\tgo test\n%.o: %.c\n\tcc\nFOO = a:b\na b: c\n`;
assert.deepEqual(makeTargets(mk), [{ name: "all", doc: "Build everything" }, { name: "test", doc: "Run tests" }, { name: "a", doc: "" }, { name: "b", doc: "" }]);

const jf = `set shell := ["sh"]\nname := "x"\n# Build it\nbuild target="debug":\n  cargo build\n_hidden:\n  echo\n[private]\nsecret:\n  echo\ntest *args:\n  cargo test {{args}}\nalias b := build\n`;
assert.deepEqual(justRecipes(jf), [{ name: "build", doc: "Build it", params: 'target="debug"' }, { name: "test", doc: "", params: "*args" }]);

assert.deepEqual(envPairs('# c\nA=1\nexport B="two words"\nC=x # note\nbad line\nD=\n'), [{ key: "A", value: "1" }, { key: "B", value: "two words" }, { key: "C", value: "x" }, { key: "D", value: "" }]);

assert.deepEqual(listeners("p100\ncnode\nn*:3000\nn[::1]:3000\np200\ncpostgres\nn127.0.0.1:5432\n"), [
  { pid: 100, name: "node", port: 3000, addr: "all interfaces" }, { pid: 200, name: "postgres", port: 5432, addr: "127.0.0.1" }]);
assert.equal(cwds("p100\nfcwd\nn/Users/x/app\np200\nfcwd\nn/tmp\n").get(100), "/Users/x/app");
assert.deepEqual(taskfileTasks("version: '3'\ntasks:\n  build:\n    desc: Build it\n    cmds:\n      - go build\n  test:\n    cmds: [x]\nvars:\n  a: b\n"), [{ name: "build", doc: "Build it" }, { name: "test", doc: "" }]);
assert.deepEqual(jsonScripts('{"scripts":{"test":["a","b"],"post-install-cmd":"x","lint":"phpcs"}}', "scripts"), [{ name: "test", cmd: "a && b" }, { name: "lint", cmd: "phpcs" }]);
assert.deepEqual(rakeTasks('desc "Seed data"\ntask :seed => :environment do\nend\ntask "db:reset" do\nend\n'), [{ name: "seed", doc: "Seed data" }, { name: "db:reset", doc: "" }]);
assert.deepEqual(todoHits("./src/a.js:12:  // TODO: fix this\nb.go:3:x := 1 // FIXME(bob) later\nc.js:1:todolist\n"), [{ p: "src/a.js", line: 12, kind: "TODO", text: "fix this" }, { p: "b.go", line: 3, kind: "FIXME", text: "bob) later" }]);
console.log("parse ok");

// Windows: netstat + tasklist; a port on IPv4 and IPv6 by one pid shows once; pid 0 (system) is skipped.
assert.deepEqual(winListeners(
  "  Proto  Local Address  Foreign Address  State  PID\r\n  TCP    0.0.0.0:3000   0.0.0.0:0   LISTENING   4120\r\n  TCP    [::]:3000   [::]:0   LISTENING   4120\r\n  TCP    127.0.0.1:5432   0.0.0.0:0   LISTENING   900\r\n  TCP    0.0.0.0:135   0.0.0.0:0   LISTENING   0\r\n  TCP    10.0.0.2:50000   1.2.3.4:443   ESTABLISHED   4120\r\n",
  '"node.exe","4120","Console","1","50,000 K"\r\n"postgres.exe","900","Services","0","9,000 K"\r\n'),
  [{ pid: 4120, name: "node", port: 3000, addr: "all interfaces" }, { pid: 900, name: "postgres", port: 5432, addr: "127.0.0.1" }]);
console.log("winListeners ok");

// Windows: tsc, eslint unix and eslint stylish report C:\ paths; they resolve under a C:/ root.
const W = "C:/p";
assert.equal(resolvePath(W, "src\\..\\src/a.ts".replace(/\\/g, "/")), "C:/p/src/a.ts");
assert.equal(resolvePath("/r", "../x/./y.ts"), "/x/y.ts");
const wp = parseProblems("C:\\p\\src\\a.ts(3,5): error TS2322: bad\r\nC:\\p\\src\\b.ts:7:2: warning Unused (no-unused-vars)\r\nC:\\p\\src\\c.ts\r\n  4:1  error  Missing  semi\r\n", W);
assert.deepEqual(wp.map((x) => [x.rel, x.line, x.sev]), [["src/a.ts", 3, "error"], ["src/b.ts", 7, "warning"], ["src/c.ts", 4, "error"]]);
console.log("windows problems ok");
