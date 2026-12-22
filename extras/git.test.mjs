// node extras/git.test.mjs — the git panel's safety checks (mods/git-panel/guard.js) against a throwaway repo.
import assert from "node:assert";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const load = (src) => import(`data:text/javascript,${encodeURIComponent(src)}`);
const read = (f) => fs.readFileSync(new URL(`../mods/git-panel/${f}`, import.meta.url), "utf8");
const g = await load(read("guard.js"));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sidekick-git-"));
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const exec = (cmd, args) => new Promise((done) => execFile(cmd, args, { cwd: dir, env, maxBuffer: 64 << 20 }, (e, stdout, stderr) => done({ code: e ? e.code ?? 1 : 0, stdout, stderr })));
const git = (args) => exec("git", args);
const sh = (script, args = []) => exec("sh", ["-c", script, "_", ...args]);
const ok = async (args) => { const r = await git(args); assert.equal(r.code, 0, `git ${args.join(" ")}: ${r.stderr}`); return r.stdout; };
const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); };
const cat = (f) => fs.readFileSync(path.join(dir, f), "utf8");
const status = async () => (await ok(["status", "--porcelain", "--untracked-files=all"])).split("\n").filter(Boolean);
const files = async () => (await status()).map((l) => ({ x: l[0], y: l[1], path: l.slice(3) }));
const staged = async () => (await ok(["diff", "--cached", "--name-only"])).split("\n").filter(Boolean);

try {
  // secret file names: the real ones, never source code that only sounds like one
  for (const f of [".env", "a/.env.local", ".envrc", ".npmrc", "id_rsa", "keys/id_ed25519", "server.pem", "x.key", "prod.tfvars", "secrets.yaml", "credentials.json", "password.txt", "token.json", "kubeconfig", "gcp-service-account-key.json"]) assert.ok(g.isSecretFile(f), f);
  for (const f of ["src/tokenizer.ts", "src/password-reset.ts", "src/secretSanta.ts", "credentials.ts", "secrets/readme.md", "design/tokens.json", ".env.example", ".env.sample", "id_rsa.pub", "keyboard.js"]) assert.ok(!g.isSecretFile(f), f);

  await ok(["init", "-q", "-b", "main"]);
  put("f.txt", "one\n"); await ok(["add", "-A"]); await ok(["commit", "-qm", "init"]);

  // B1: conflict markers block staging
  await ok(["switch", "-qc", "other"]); put("f.txt", "theirs\n"); await ok(["commit", "-qam", "theirs"]);
  await ok(["switch", "-q", "main"]); put("f.txt", "ours\n"); await ok(["commit", "-qam", "ours"]);
  assert.notEqual((await git(["merge", "other"])).code, 0);
  assert.deepEqual(await g.markerFiles(sh, ["f.txt", "gone.txt"]), ["f.txt"]);
  assert.deepEqual((await g.stageAllPlan(sh, await files())).marked, ["f.txt"]);
  put("f.txt", cat("f.txt").replace(/\n/g, "\r\n")); // CRLF markers count too
  assert.deepEqual(await g.markerFiles(sh, ["f.txt"]), ["f.txt"]);
  put("f.txt", "resolved\n");
  assert.deepEqual((await g.stageAllPlan(sh, await files())).marked, undefined);
  await ok(["add", "f.txt"]); await ok(["commit", "-qm", "merged"]);

  // stage all leaves secret-looking new files out, keeps everything else (deletions included)
  put(".env", "A=1\n"); put("cfg/server.pem", "x\n"); put("src/tokenizer.ts", "export {};\n"); put(".env.example", "A=\n"); fs.rmSync(path.join(dir, "f.txt"));
  const plan = await g.stageAllPlan(sh, await files());
  assert.deepEqual(plan.skipped.sort(), [".env", "cfg/server.pem"]);
  await ok(plan.args);
  assert.deepEqual((await staged()).sort(), [".env.example", "f.txt", "src/tokenizer.ts"]);
  await ok(["commit", "-qm", "x"]);

  // pre-commit check: markers, secrets, large and secret-named files; values never appear in the result
  await ok(["clean", "-qfd"]); // the files stage all left out above
  const fake = ["AKIA", "ABCDEFGHIJKLMNOP"].join(""), pass = ["hunter2", "hunter2"].join("");
  put("leak.js", `const a = 1;\nconst key = "${fake}";\nconst password = "${pass}";\nconst token = "\${TOKEN}";\n`);
  put("mark.txt", "ok\n<<<<<<< HEAD\n");
  put("big.bin", "z".repeat(3000));
  put(".env", "A=2\n");
  await ok(["add", "-A"]);
  const found = await g.precheck(git, sh, 2000);
  assert.deepEqual(found.map((f) => `${f.path}:${f.line ?? ""} ${f.kind}`).sort(), [
    ".env: secret-looking file", "big.bin: large file (0.0 MB)", "leak.js:2 AWS access key", "leak.js:3 hard-coded secret", "mark.txt:2 conflict marker"]);
  assert.ok(!JSON.stringify(found).includes(fake) && !JSON.stringify(found).includes(pass));
  await ok(["reset", "-q"]);
  assert.deepEqual(await g.precheck(git, sh), [], "nothing staged, nothing found");
  await ok(["clean", "-qfd"]);

  // undo after discard: worktree copy comes back, the index is untouched, later work is never overwritten
  put("u.txt", "base\n"); await ok(["add", "u.txt"]); await ok(["commit", "-qm", "u"]);
  put("u.txt", "staged\n"); await ok(["add", "u.txt"]); put("u.txt", "edited\n");
  const discard = async (f, args) => { const id = String(Math.random()).slice(2); await g.saveForUndo(sh, f, id); await ok(args); return { path: f, id, after: await g.stateOf(sh, f) }; };
  let u = await discard("u.txt", ["restore", "--", "u.txt"]);
  assert.equal(cat("u.txt"), "staged\n");
  assert.equal(await g.undoDiscard(sh, u), null);
  assert.equal(cat("u.txt"), "edited\n");
  assert.equal(await ok(["show", ":u.txt"]), "staged\n");
  put("new dir/n file.txt", "new\n"); // untracked, in a folder that goes with it
  u = await discard("new dir/n file.txt", ["clean", "-fdq", "--", "new dir/n file.txt"]);
  assert.equal(await g.undoDiscard(sh, u), null);
  assert.equal(cat("new dir/n file.txt"), "new\n");
  fs.rmSync(path.join(dir, "u.txt")); // a discarded deletion: undo deletes again
  u = await discard("u.txt", ["restore", "--", "u.txt"]);
  assert.equal(await g.undoDiscard(sh, u), null);
  assert.ok(!fs.existsSync(path.join(dir, "u.txt")));
  await ok(["restore", "u.txt"]); put("u.txt", "edited\n");
  u = await discard("u.txt", ["restore", "--", "u.txt"]);
  put("u.txt", "newer work\n");
  assert.match(await g.undoDiscard(sh, u), /changed after/);
  assert.equal(cat("u.txt"), "newer work\n");

  // one sentence for git errors, no credentials echoed
  assert.match(g.friendly(await git(["switch", "-c", "bad name..x"])), /not a valid branch name/);
  assert.match(g.friendly(await git(["branch", "other"])), /already exists/);
  const unknown = g.friendly({ code: 1, stderr: "hint: x\nfatal: odd thing at https://user:pw@host/r\n" });
  assert.equal(unknown, "odd thing at https://***@host/r");

  // review comments become one prompt that fits
  const c = [{ path: "a.js", from: 3, to: 5, code: "x\ny", text: "rename" }];
  assert.match(g.commentPrompt(c), /1\. a\.js:3-5\n {3}> x\n {3}> y\n\n? {3}rename/);
  assert.ok(!g.commentPrompt(Array(30).fill({ ...c[0], code: "q".repeat(120) })).includes("> q"));

  // Review's snapshot keeps source files and leaves only the secret ones out
  const review = read("review.js");
  const SNAP = new Function(`return ${/^const SNAP = ('.*');$/m.exec(review)[1]}`)();
  put("src/password-reset.ts", "x\n"); put(".env", "B=1\n");
  const tree = (await sh(SNAP, [dir, ":(exclude,literal).env"])).stdout.trim();
  const inTree = (await ok(["ls-tree", "-r", "--name-only", tree])).split("\n");
  assert.ok(inTree.includes("src/password-reset.ts") && !inTree.includes(".env"));
  console.log("git.test ok");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
