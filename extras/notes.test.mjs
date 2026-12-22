// node extras/notes.test.mjs — Notes and Scratch logic (no Herdr needed).
import fs from "fs"; import os from "os"; import path from "path"; import assert from "assert";
import { execFileSync } from "child_process";
import * as L from "../mods/notes/lib.js";

// closed (or offline) spaces are archived, never dropped
const all = { live: [{ t: "a", d: false }], gone: [{ t: "old", d: true, b: "feat", r: 5 }], empty: [] };
assert.deepStrictEqual(L.archived(all, new Set(["live"])), ["gone"]);
L.restore(all, "gone", "live");
assert.deepStrictEqual(all.live, [{ t: "a", d: false }, { t: "old", d: true, r: 5 }]); // branch tag dropped, reminder kept
assert.ok(!("gone" in all));
L.restore(all, "live", "live"); assert.strictEqual(all.live.length, 2);

// Undo keeps notes added after the delete
const [a, b, c, late] = ["a", "b", "c", "late"].map((t) => ({ t }));
assert.deepStrictEqual(L.putBack([b, late], [[a, 0], [c, 2]]), [a, b, c, late]);

// shared("notes.add")
const now = 1e12, msg = { n: now - 10, space: "s", t: "-x\r\ny\x1b[201~\u009b", ask: true };
assert.deepStrictEqual(L.incoming(msg, 0, now), { n: now - 10, items: [{ space: "s", note: { t: "-x\ny[201~", d: false, ask: true } }] });
assert.strictEqual(L.incoming(msg, msg.n, now), null); // taken once
assert.strictEqual(L.incoming({ ...msg, n: now - 2 * 86400000 }, 0, now), null); // stale
assert.strictEqual(L.incoming(null, 0, now), null);
assert.strictEqual(L.incoming({ ...msg, t: "z".repeat(5000) }, 0, now).items[0].note.t.length, 4000);
assert.strictEqual(L.incoming({ n: now, space: "s", t: "z".repeat(900) }, 0, now).items[0].note.t.length, 500);
const q = [{ n: now - 2, space: "s", t: "one", ask: true }, { n: now - 1, space: "s", t: "two", ask: true }];
assert.deepStrictEqual(L.incoming({ ...q[1], q }, 0, now).items.map((x) => x.note.t), ["one", "two"]);

assert.ok(L.isLong("1\n2\n3\n4") && !L.isLong("1\n2\n3") && L.preview("1\n2\n3\n4") === "1\n2\n3…");
assert.strictEqual(L.toMarkdown({ s: [{ t: "x\ny", d: true, b: "main" }], e: [] }, () => "App"), "## App\n\n- [x] x\n  y (main)");
assert.strictEqual(L.draftText([{ t: "one" }]), "one");
assert.strictEqual(L.draftText([{ t: "one" }, { t: "two" }]), "- one\n- two");
assert.ok(L.expiring(now - 6 * 86400000, now) && !L.expiring(now - 86400000, now));

// both mods carry the same Trash scripts, and they move instead of deleting
const scratch = fs.readFileSync(new URL("../mods/scratch/lib.js", import.meta.url), "utf8");
const libSrc = fs.readFileSync(new URL("../mods/notes/lib.js", import.meta.url), "utf8");
assert.ok(scratch.includes(libSrc.slice(libSrc.indexOf("export const SWEEP_SH")).trim()), "scratch/lib.js scripts differ from notes/lib.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "notes-")), dir = `${tmp}/my scratch`, trash = `${dir}-trash`;
const sh = (...args) => execFileSync("sh", ["-c", ...args], { encoding: "utf8" });
const age = (f, days) => { const t = new Date(Date.now() - days * 86400000); fs.utimesSync(f, t, t); };
fs.mkdirSync(dir); fs.writeFileSync(`${dir}/old.md`, "o"); age(`${dir}/old.md`, 9); fs.writeFileSync(`${dir}/new.md`, "n");
assert.strictEqual(sh(L.SWEEP_SH, "_", dir).trim(), "moved");
assert.deepStrictEqual(fs.readdirSync(dir), ["new.md"]);
let kept = fs.readdirSync(trash);
assert.ok(kept.length === 1 && kept[0].endsWith("-old.md") && fs.readFileSync(`${trash}/${kept[0]}`, "utf8") === "o");
assert.strictEqual(sh(L.SWEEP_SH, "_", dir).trim(), ""); // just trashed: its 30 days start now
assert.strictEqual(fs.readdirSync(trash).length, 1);
sh(L.TRASH_SH, "_", dir, `${dir}/new.md`);
assert.ok(!fs.readdirSync(dir).length && fs.readdirSync(trash).length === 2);
age(`${trash}/${kept[0]}`, 40); sh(L.SWEEP_SH, "_", dir);
assert.strictEqual(fs.readdirSync(trash).length, 1);
fs.rmSync(tmp, { recursive: true });
console.log("notes: ok");
