// node extras/dev.test.mjs — the Dev panel's own checks: the pure helpers, and the view's actions
// against stand-ins for Herdr (nothing is run, killed or put on the clipboard for real).
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";

const mod = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "mods", "devtools");
const P = await import(pathToFileURL(path.join(mod, "parse.js")));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dev-test-"));

// a task records its exit code and time; the poll reads each result once
const sh = (script, ...args) => execFileSync("sh", ["-c", script, "_", ...args], { env: { ...process.env, HOME: tmp }, encoding: "utf8" });
sh(P.taskScript("(exit 3)", "it's", "a1", "true"));
sh(P.taskScript("true", "ok", "a2", "true"));
const runs = P.parseRuns(sh(P.RUN_POLL, "a1", "a2", "none"));
assert.equal(runs.get("a1").code, 3);
assert.equal(runs.get("a2").code, 0);
assert.ok(runs.get("a1").secs >= 0 && !runs.has("none"));
assert.equal(P.parseRuns(sh(P.RUN_POLL, "a1", "a2")).size, 0);
assert.equal(P.duration(5) + " " + P.duration(125), "5s 2m 5s");

// a report keeps the end of the output, where the error is
const report = P.taskReport("t", 2, `${Array.from({ length: 80 }, (_, i) => `line ${i} ${"x".repeat(100)}`).join("\n")}\n\x1b[31mBOOM\x1b[0m\n\n\n`);
assert.ok(report.endsWith("BOOM") && report.length < 4000 && report.includes("exit code 2") && !report.includes("line 29 "));
assert.equal(P.problemReport({ sev: "error", tool: "tsc", rel: "a.ts", line: 3, col: 5, msg: "bad" }), "Fix this error from tsc:\na.ts:3:5\nbad");

// ---- the view -----------------------------------------------------------------------------------
const stub = (name, code) => { const d = path.join(tmp, "node_modules", name); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, "package.json"), '{"type":"module","exports":"./index.js"}'); fs.writeFileSync(path.join(d, "index.js"), code); };
stub("gpui-kit", "export class View {} export const div = () => {}, svg = () => {};");
stub("gpui-base", "export const v_flex = 0, h_flex = 0, InputState = 0, Input = 0, Popover = 0;");
const names = ["spaces", "panes", "focused", "exec", "hc", "home", "readTextFile", "run", "theme", "window", "notify", "props", "layout", "settings", "shared", "setShared", "keys"];
stub("herdr", names.map((n) => `export const ${n} = (...a) => globalThis.herdr.${n}?.(...a);`).join("\n"));
for (const f of ["main.js", "parse.js", "ui.js"]) fs.copyFileSync(path.join(mod, f), path.join(tmp, f));
fs.writeFileSync(path.join(tmp, "package.json"), '{"type":"module"}');

const mem = {}, shared = {}, calls = [];
globalThis.localStorage = { getItem: (k) => mem[k] ?? null, setItem: (k, v) => { mem[k] = String(v); }, removeItem: (k) => { delete mem[k]; } };
let lsof = "p4242\ncnode\nn*:3000\n", tabs = [{ id: "t1" }], hcOut = "";
globalThis.herdr = {
  spaces: () => [{ id: "s1", active: true, tabs }],
  panes: () => [{ tab: "t1", terminal: "term1" }],
  window: () => ({ platform: "macos" }),
  home: () => "/home/u",
  shared: (k) => shared[k],
  setShared: (k, v) => { shared[k] = v; },
  exec: async (cmd, args, opts) => { const script = args[1]; calls.push({ script, on: opts?.on }); return { code: 0, stderr: "", stdout: /iTCP/.test(script) ? lsof : "" }; },
  hc: async () => ({ code: 0, stdout: hcOut, stderr: "" }),
};
const { default: Dev } = await import(pathToFileURL(path.join(tmp, "main.js")));
const jobs = [], cx = { spawn: (f) => jobs.push(f(cx)), notify() {}, clip: "", read_from_clipboard() { return this.clip; }, write_to_clipboard(t) { this.clip = t; } };
const done = () => Promise.all(jobs.splice(0));
const view = () => Object.assign(new Dev(), { runs: new Map(), ports: [], cwdOf: new Map(), loc: () => ({ cwd: "/w/app", on: null }), tasksDir: "/w/app", store: globalThis.localStorage });
const kills = () => calls.filter((c) => c.script.startsWith("kill "));

// Stop: only a pid that still holds the listed port, on the machine it was listed on
let v = view(); v.portsOn = "vps";
v.stop({ pid: 4242, port: 3000, name: "node" }, "TERM", cx); await done();
assert.deepEqual(kills(), [{ script: "kill -TERM 4242", on: "vps" }]);
calls.length = 0; lsof = "p4242\ncother\nn*:9999\n"; v.portsOn = null;
v.stop({ pid: 4242, port: 3000, name: "node" }, "KILL", cx); await done();
assert.equal(kills().length, 0); assert.match(v.error, /Nothing was stopped/);

// Ports: this project only by default
v = view(); v.onlyHere = true; v.portsRoot = "/w/app"; v.ports = [{ pid: 1 }, { pid: 2 }]; v.cwdOf = new Map([[1, "/w/app/api"], [2, "/w/app-old"]]);
assert.deepEqual(v.shownPorts().map((p) => p.pid), [1]);
v.onlyHere = false; assert.deepEqual(v.shownPorts().map((p) => p.pid), [1, 2]);

// a copied value is cleared after 30 s, anything copied since is left alone
v = view(); v.copy("v4lue", cx, "KEY value");
v.clearSecret(cx); assert.equal(cx.clip, "v4lue");
v.secret.at -= 31000; v.clearSecret(cx); assert.equal(cx.clip, "");
v.copy("v4lue", cx, "KEY value"); cx.clip = "something of mine"; v.secret.at -= 31000; v.clearSecret(cx);
assert.equal(cx.clip, "something of mine");
v.copy("localhost:3000", cx); assert.equal(v.secret, null);

// the active env file is shared with the API Client and saved, also when the client sets it
v = view(); v.envTop = v.envDir = "/w/app"; v.envPrefix = ""; shared["env.selected"] = { "/w/other": ".env" };
v.useEnv(".env.local", cx);
assert.deepEqual(shared["env.selected"], { "/w/other": ".env", "/w/app": ".env.local" });
assert.deepEqual(JSON.parse(mem["env.selected"]), shared["env.selected"]);
v.envDir = "/w/app/services/api"; v.envPrefix = "services/api/"; v.useEnv(".env", cx);
assert.equal(shared["env.selected"]["/w/app"], "services/api/.env"); // same key as the API Client's repo top
shared["env.selected"] = { "/w/app": ".env" }; v.keepEnv(); assert.equal(JSON.parse(mem["env.selected"])["/w/app"], ".env");

// failed runs: listed for "Run failed again", stopped and passed ones are not; send masks secrets
v = view();
v.runs.set("/w/app|npm|a", { code: 3, tab: "t1", item: { name: "a" } });
v.runs.set("/w/app|npm|b", { code: 0 }).set("/w/app|npm|c", { code: 130, stopped: true }).set("/x|npm|d", { code: 1 });
assert.equal(v.failedRuns().length, 1);
hcOut = "password=hunter2secret\nError: boom\n";
await v.sendTask("/w/app|npm|a", cx);
assert.ok(shared["notes.add"].t.includes("Error: boom") && !shared["notes.add"].t.includes("hunter2secret") && shared["notes.add"].space === "s1");

// a run whose tab was closed before it ended is forgotten
v = view(); v.runs.set("k", { id: "z", tab: "gone", on: null, code: null });
v.pollRuns(cx); await done(); assert.equal(v.runs.size, 0);

// revoking trust forgets the folder
v = view(); v.probRoot = "/w/app"; mem["dev.trust:/w/app"] = "1";
v.revokeTrust(cx); assert.equal(mem["dev.trust:/w/app"], undefined);

fs.rmSync(tmp, { recursive: true, force: true });
console.log("dev.test ok");
