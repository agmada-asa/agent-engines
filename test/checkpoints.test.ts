/** @file File rewind for Codex: git snapshots in real temporary repositories, and undoing recorded edits. */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CheckpointStore, gitRepository, restoreTree, reverseChanges, reverseDiff, snapshotTree } from "../src/checkpoints.ts";
import { CodexResponseTooLargeError } from "../src/codex/client.ts";
import { CodexEngine } from "../src/codex/engine.ts";
import { ConversationRevertError } from "../src/errors.ts";
import { unifiedDiff, wholeFileDiff } from "../src/diff.ts";
import { FakeAppServer, fakeSpawner, until } from "./fake-app-server.ts";

const folders: string[] = [];
after(async () => {
  for (const folder of folders) await rm(folder, { recursive: true, force: true });
});

async function folder(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `checkpoints-${name}-`));
  folders.push(dir);
  return dir;
}

/** A repository with one commit: tracked.txt and an ignored file. */
async function repository(): Promise<string> {
  const dir = await folder("repo");
  const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  run("init", "-q");
  run("config", "user.email", "test@example.com");
  run("config", "user.name", "Test");
  await writeFile(join(dir, "tracked.txt"), "one\ntwo\n");
  await writeFile(join(dir, ".gitignore"), "ignored.log\n");
  run("add", ".");
  run("commit", "-qm", "start");
  return dir;
}

const exists = (path: string) => stat(path).then(() => true, () => false);

test("a snapshot restores changed, deleted and added files, and leaves ignored files and the index alone", async () => {
  const dir = await repository();
  await writeFile(join(dir, "draft.txt"), "untracked but kept\n");
  const tree = await snapshotTree(dir);
  assert.match(tree, /^[0-9a-f]{40}$/u);
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }), "?? draft.txt\n", "the snapshot staged nothing");

  await writeFile(join(dir, "tracked.txt"), "one\nTWO\nthree\n");
  await rm(join(dir, "draft.txt"));
  await writeFile(join(dir, "new.txt"), "made by the agent\n");
  await writeFile(join(dir, "ignored.log"), "noise\n");

  const restored = await restoreTree(dir, tree);
  assert.deepEqual(restored.paths, [join(dir, "draft.txt"), join(dir, "new.txt"), join(dir, "tracked.txt")].sort());
  assert.equal(await readFile(join(dir, "tracked.txt"), "utf8"), "one\ntwo\n");
  assert.equal(await readFile(join(dir, "draft.txt"), "utf8"), "untracked but kept\n");
  assert.equal(await exists(join(dir, "new.txt")), false);
  assert.equal(await readFile(join(dir, "ignored.log"), "utf8"), "noise\n", "ignored files are not touched");
  assert.ok(restored.insertions >= 1 && restored.deletions >= 1);
});

test("a restore only touches the thread's folder", async () => {
  const dir = await repository();
  await mkdir(join(dir, "app"));
  await writeFile(join(dir, "app", "a.txt"), "a\n");
  const tree = await snapshotTree(join(dir, "app"));
  await writeFile(join(dir, "app", "a.txt"), "changed\n");
  await writeFile(join(dir, "elsewhere.txt"), "someone else's work\n");
  await restoreTree(join(dir, "app"), tree);
  assert.equal(await readFile(join(dir, "app", "a.txt"), "utf8"), "a\n");
  assert.equal(await readFile(join(dir, "elsewhere.txt"), "utf8"), "someone else's work\n");
});

test("a snapshot reads only the files that changed, not the whole repository", async () => {
  const dir = await repository();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  // Git runs a clean filter on each file it reads into the object store, so this one counts them.
  const log = join(await folder("log"), "read.log");
  await writeFile(log, "");
  git("config", "filter.count.clean", `echo %f >> '${log}'; cat`);
  await writeFile(join(dir, ".gitattributes"), "*.src filter=count\n");
  const past = new Date(Date.now() - 60_000);
  for (let index = 0; index < 40; index += 1) {
    await writeFile(join(dir, `${index}.src`), `${index}\n`);
    // Files written in the same moment as the index are always read again; these weren't.
    await utimes(join(dir, `${index}.src`), past, past);
  }
  git("add", ".");
  git("commit", "-qm", "sources");
  /** The files git read during `work`; it may read one more than once. */
  const read = async (work: () => Promise<unknown>) => {
    await writeFile(log, "");
    await work();
    return [...new Set((await readFile(log, "utf8")).split("\n").filter(Boolean))];
  };
  assert.deepEqual(await read(() => snapshotTree(dir)), []);
  await writeFile(join(dir, "7.src"), "seven\n");
  assert.deepEqual(await read(() => snapshotTree(dir)), ["7.src"]);
  // Staging it is the user's business: the snapshot is of the folder, whatever the index says.
  const unstaged = await snapshotTree(dir);
  git("add", "7.src");
  assert.equal(await snapshotTree(dir), unstaged);
});

test("a snapshot has every change in the folder, including the ones git was told to overlook", async () => {
  const dir = await repository();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const files = ["assumed.txt", "skipped.txt", "[both].txt", "staged.txt", "same-size.txt"];
  for (const file of files) await writeFile(join(dir, file), "before\n");
  git("add", ".");
  git("commit", "-qm", "files");
  git("update-index", "--assume-unchanged", "assumed.txt");
  git("update-index", "--skip-worktree", "skipped.txt");
  git("update-index", "--assume-unchanged", "[both].txt");
  git("update-index", "--skip-worktree", "[both].txt");
  await writeFile(join(dir, "staged.txt"), "in the index\n");
  git("add", "staged.txt");
  // The same length in the same moment as the commit, so only the content tells them apart.
  for (const file of files) await writeFile(join(dir, file), "after!\n");
  await writeFile(join(dir, "new.txt"), "after!\n");
  git("add", "-N", "new.txt");
  const index = await readFile(join(dir, ".git", "index"));

  const tree = await snapshotTree(dir);
  for (const file of [...files, "new.txt"]) assert.equal(git("cat-file", "blob", `${tree}:${file}`), "after!\n", file);
  assert.deepEqual(await readFile(join(dir, ".git", "index")), index, "the repository's own index is as it was");
});

test("a snapshot has an edit made in the same second as the commit, at the same length", async () => {
  const dir = await repository();
  // Early in a second, so the commit and the edit fall in the same one.
  await new Promise((resolve) => setTimeout(resolve, 1_010 - (Date.now() % 1_000)));
  await writeFile(join(dir, "tracked.txt"), "before\n");
  execFileSync("git", ["commit", "-qam", "same second"], { cwd: dir });
  await writeFile(join(dir, "tracked.txt"), "after!\n");
  // Git tells the two apart only by the index being no newer than the file, which a copy made later has to keep.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const tree = await snapshotTree(dir);
  assert.equal(execFileSync("git", ["cat-file", "blob", `${tree}:tracked.txt`], { cwd: dir, encoding: "utf8" }), "after!\n");
});

test("a snapshot has a flagged file's edit even when git has since recorded the file as up to date", async () => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const dir = await repository();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    await new Promise((resolve) => setTimeout(resolve, 1_010 - (Date.now() % 1_000)));
    for (const file of ["tracked.txt", "other.txt"]) await writeFile(join(dir, file), "before\n");
    git("add", ".");
    git("commit", "-qm", "same second");
    git("update-index", flag, "tracked.txt");
    await writeFile(join(dir, "tracked.txt"), "after!\n");
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    // A new time on another file has git write the index again, now later than the edit.
    await writeFile(join(dir, "other.txt"), "before\n");
    git("status");
    assert.equal(git("cat-file", "blob", `${await snapshotTree(dir)}:tracked.txt`), "after!\n", flag);
  }
});

test("a snapshot has the change to a flagged file whose name isn't UTF-8", async () => {
  const dir = await repository();
  const git = (args: string[], input?: Buffer) => execFileSync("git", args, { cwd: dir, encoding: "latin1", ...(input ? { input } : {}) });
  // Written straight into the index, since macOS can't hold such a file. Being gone from the folder is the change.
  const blob = git(["rev-parse", "HEAD:tracked.txt"]).trim();
  git(["update-index", "-z", "--index-info"], Buffer.from(`100644 ${blob} 0\tcaf\xe9.txt\0`, "latin1"));
  git(["commit", "-qm", "a Latin-1 name"]);
  git(["update-index", "--assume-unchanged", "-z", "--stdin"], Buffer.from("caf\xe9.txt\0", "latin1"));
  assert.match(git(["ls-files", "-v", "-z"]), /h caf\xe9\.txt/u, "the file is flagged");
  assert.equal(git(["ls-tree", "--name-only", "-z", await snapshotTree(dir)]), ".gitignore\0tracked.txt\0");
});

test("snapshots leave a split index's shared part alone, so the repository's own index can still be read", async () => {
  const dir = await repository();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  for (let index = 0; index < 50; index += 1) await writeFile(join(dir, `file-${index}.txt`), "x\n");
  git("add", ".");
  git("commit", "-qm", "files");
  git("config", "splitIndex.sharedIndexExpire", "now");
  git("update-index", "--split-index");
  const shared = async () => (await readdir(join(dir, ".git"))).filter((name) => name.startsWith("sharedindex."));
  const before = await shared();
  assert.equal(before.length, 1);
  // Enough new files for git to write the shared part afresh.
  for (let index = 0; index < 25; index += 1) await writeFile(join(dir, `new-${index}.txt`), "x\n");
  for (let count = 0; count < 3; count += 1) await snapshotTree(dir);
  assert.deepEqual(await shared(), before);
  assert.equal(git("ls-files").trim().split("\n").includes("file-49.txt"), true);
});

test("a snapshot of a sparse checkout keeps the files it leaves out, and has the changes to a file the user marked", async () => {
  const dir = await repository();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  for (const folder of ["in", "out"]) {
    await mkdir(join(dir, folder));
    for (const file of ["kept.txt", "marked.txt"]) await writeFile(join(dir, folder, file), "before\n");
  }
  git("add", ".");
  git("commit", "-qm", "files");
  git("sparse-checkout", "set", "--cone", "in");
  git("update-index", "--skip-worktree", "in/marked.txt");
  await rm(join(dir, "in", "marked.txt"));
  const files = git("ls-tree", "-r", "--name-only", await snapshotTree(dir)).split("\n").filter((path) => path.includes("/"));
  assert.deepEqual(files, ["in/kept.txt", "out/kept.txt", "out/marked.txt"]);
});

test("a snapshot is still taken when the repository's index can't be read, or is in the middle of a merge", async () => {
  const dir = await repository();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const branch = git("symbolic-ref", "--short", "HEAD").trim();
  git("checkout", "-qb", "theirs");
  await writeFile(join(dir, "tracked.txt"), "theirs\n");
  git("commit", "-qam", "theirs");
  git("checkout", "-q", branch);
  await writeFile(join(dir, "tracked.txt"), "ours\n");
  git("commit", "-qam", "ours");
  assert.throws(() => git("merge", "theirs"));
  const conflicted = await readFile(join(dir, "tracked.txt"), "utf8");
  assert.match(conflicted, /<<<<<<</u);
  assert.equal(git("cat-file", "blob", `${await snapshotTree(dir)}:tracked.txt`), conflicted);

  await writeFile(join(dir, ".git", "index"), "not an index");
  assert.equal(git("cat-file", "blob", `${await snapshotTree(dir)}:tracked.txt`), conflicted);
  await rm(join(dir, ".git", "index"));
  assert.equal(git("cat-file", "blob", `${await snapshotTree(dir)}:tracked.txt`), conflicted);
});

test("snapshots work in a repository with no commits yet", async () => {
  const dir = await folder("fresh");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  await writeFile(join(dir, "a.txt"), "a\n");
  const tree = await snapshotTree(dir);
  await writeFile(join(dir, "a.txt"), "b\n");
  await restoreTree(dir, tree);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "a\n");
});

test("the checkpoint store keeps tree IDs in the git folder across opens", async () => {
  const dir = await repository();
  const store = (await CheckpointStore.open(dir, "thread-1"))!;
  await store.set("turn-1", "abc");
  assert.equal((await CheckpointStore.open(dir, "thread-1"))!.get("turn-1"), "abc");
  await store.forget(["turn-1"]);
  assert.equal((await CheckpointStore.open(dir, "thread-1"))!.get("turn-1"), undefined);
  assert.equal(await CheckpointStore.open(await folder("plain"), "thread-1"), undefined, "no store outside a repository");
  assert.equal(await gitRepository(await folder("plain2")), undefined);
});

test("reverseDiff undoes what unifiedDiff describes", () => {
  const cases: Array<[string, string]> = [
    ["a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n", "a\nB\nc\nd\ne\nf\ng\nh\nI\nj\nk\n"],
    ["one\ntwo\n", "zero\none\ntwo\n"],
    ["one\ntwo\nthree\n", "one\nthree\n"],
    ["x\n", "x\ny\nz\n"],
  ];
  for (const [before, after] of cases) assert.equal(reverseDiff(after, unifiedDiff(before, after)), before, JSON.stringify([before, after]));
});

test("reverseDiff takes Codex's diffs, which end in a newline, including a hunk at the end of the file", () => {
  assert.equal(reverseDiff("a\nb\nC\n", "@@ -2,2 +2,2 @@\n b\n-c\n+C\n"), "a\nb\nc\n");
  assert.equal(reverseDiff("x\nC\ny\n", "@@ -1,2 +1,2 @@\n x\n-c\n+C\n"), "x\nc\ny\n");
  // An empty context line written without its leading space still counts.
  assert.equal(reverseDiff("a\n\nB\n", "@@ -1,3 +1,3 @@\n a\n\n-b\n+B\n"), "a\n\nb\n");
});

test("reverseDiff gives back the original's final newline, or its absence", () => {
  for (const [before, after] of [
    ["a\nb", "a\nB\n"], // the edit added a final newline
    ["a\nb\n", "a\nB"], // the edit removed it
    ["a\nb", "a\nB"], // neither side has one
    ["a\nb\n", "a\nb\nc"], // a line added at the end, without one
    ["a\nb", "a\nb\nc\n"],
  ]) {
    assert.equal(reverseDiff(after!, unifiedDiff(before!, after!)), before, `${JSON.stringify(after)} back to ${JSON.stringify(before)}`);
  }
  // Every pair of short random texts, with and without a final newline on either side.
  let seed = 7;
  const random = (below: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % below);
  const text = () => {
    const lines = Array.from({ length: 1 + random(12) }, () => "abcde"[random(5)]!);
    return lines.join("\n") + (random(3) ? "\n" : "");
  };
  let wrong = 0;
  let cases = 0;
  for (let index = 0; index < 400; index += 1) {
    const before = text();
    const after = text();
    if (before === after) continue;
    cases += 1;
    if (reverseDiff(after, unifiedDiff(before, after)) !== before) wrong += 1;
  }
  assert.equal(wrong, 0, `${wrong} of ${cases} random edits did not reverse exactly`);
});

test("reverseDiff finds a hunk that moved, and refuses one that no longer matches", () => {
  const diff = unifiedDiff("a\nb\nc\n", "a\nB\nc\n");
  assert.equal(reverseDiff("header\nextra\na\nB\nc\n", diff), "header\nextra\na\nb\nc\n");
  assert.equal(reverseDiff("a\nsomething else\nc\n", diff), undefined);
});

test("reverseChanges undoes adds, deletes, updates and moves, newest first, and reports what it could not", async () => {
  const dir = await folder("edits");
  const added = join(dir, "added.txt");
  const deleted = join(dir, "deleted.txt");
  const updated = join(dir, "updated.txt");
  const moved = join(dir, "moved-from.txt");
  const movedTo = join(dir, "moved-to.txt");
  const drifted = join(dir, "drifted.txt");
  await writeFile(added, "new\n");
  await writeFile(updated, "a\nB\nc\n");
  await writeFile(movedTo, "x\nY\n");
  await writeFile(drifted, "rewritten by hand\n");
  const result = await reverseChanges([
    { path: added, kind: "add", diff: wholeFileDiff("+", "new\n") },
    { path: deleted, kind: "delete", diff: wholeFileDiff("-", "gone\nback\n") },
    { path: updated, kind: "update", diff: unifiedDiff("a\nb\nc\n", "a\nB\nc\n") },
    { path: moved, kind: "update", movedTo, diff: unifiedDiff("x\ny\n", "x\nY\n") },
    { path: drifted, kind: "update", diff: unifiedDiff("old\n", "agent text\n") },
  ]);
  assert.equal(await exists(added), false);
  assert.equal(await readFile(deleted, "utf8"), "gone\nback\n");
  assert.equal(await readFile(updated, "utf8"), "a\nb\nc\n");
  assert.equal(await readFile(moved, "utf8"), "x\ny\n");
  assert.equal(await exists(movedTo), false);
  assert.deepEqual(result.skipped, [drifted]);
  assert.deepEqual(result.paths, [added, deleted, moved, updated].sort());
});

test("a restore finishes when the turn made a repository of its own inside the folder, and leaves that repository", async () => {
  const dir = await repository();
  const tree = await snapshotTree(dir);
  // During the turn: an edit, a new file, and a cloned or newly made repository, which git records as one entry.
  await writeFile(join(dir, "tracked.txt"), "one\nTWO\n");
  await writeFile(join(dir, "new.txt"), "made by the agent\n");
  await mkdir(join(dir, "vendor"));
  const nested = (...args: string[]) => execFileSync("git", args, { cwd: join(dir, "vendor"), stdio: "ignore" });
  nested("init", "-q");
  nested("config", "user.email", "test@example.com");
  nested("config", "user.name", "Test");
  await writeFile(join(dir, "vendor", "lib.txt"), "theirs\n");
  nested("add", ".");
  nested("commit", "-qm", "vendored");

  const restored = await restoreTree(dir, tree);
  assert.equal(await readFile(join(dir, "tracked.txt"), "utf8"), "one\ntwo\n");
  assert.equal(await exists(join(dir, "new.txt")), false);
  assert.equal(await readFile(join(dir, "vendor", "lib.txt"), "utf8"), "theirs\n", "a whole repository is not deleted as if it were a file");
  assert.deepEqual(restored.paths, [join(dir, "new.txt"), join(dir, "tracked.txt")]);
  assert.deepEqual(restored.skipped, [join(dir, "vendor")]);
});

test("reverseChanges leaves alone a file the user changed after the turn added or deleted it", async () => {
  const dir = await folder("edits-drift");
  const rewritten = join(dir, "notes.md");
  const recreated = join(dir, "old.txt");
  const untouched = join(dir, "scratch.txt");
  const alreadyGone = join(dir, "gone.txt");
  const filledIn = join(dir, "__init__.py");
  const stillEmpty = join(dir, "empty.txt");
  // The turn added notes.md and scratch.txt and deleted old.txt. Since then the user rewrote
  // notes.md and made a new old.txt of their own. It also added two empty files, which carry no
  // diff, and the user has since written in one of them.
  await writeFile(rewritten, "my own notes, written after the turn\n");
  await writeFile(recreated, "a new file of mine\n");
  await writeFile(untouched, "draft\n");
  await writeFile(filledIn, "from .core import run\n");
  await writeFile(stillEmpty, "");
  const result = await reverseChanges([
    { path: rewritten, kind: "add", diff: wholeFileDiff("+", "agent draft\n") },
    { path: recreated, kind: "delete", diff: wholeFileDiff("-", "a\nb\n") },
    { path: untouched, kind: "add", diff: wholeFileDiff("+", "draft\n") },
    { path: alreadyGone, kind: "add", diff: wholeFileDiff("+", "x\n") },
    { path: filledIn, kind: "add" },
    { path: stillEmpty, kind: "add" },
  ]);
  assert.equal(await readFile(rewritten, "utf8"), "my own notes, written after the turn\n");
  assert.equal(await readFile(recreated, "utf8"), "a new file of mine\n");
  assert.equal(await readFile(filledIn, "utf8"), "from .core import run\n");
  assert.equal(await exists(untouched), false);
  assert.equal(await exists(stillEmpty), false);
  assert.deepEqual(result.skipped, [filledIn, rewritten, recreated].sort());
  assert.deepEqual(result.paths, [alreadyGone, stillEmpty, untouched].sort());
});

test("reverseChanges removes a file the turn added and then edited, undoing the edit first", async () => {
  const dir = await folder("edits-add-then-update");
  const file = join(dir, "new.txt");
  await writeFile(file, "one\nTWO\n");
  const result = await reverseChanges([
    { path: file, kind: "update", diff: unifiedDiff("one\ntwo\n", "one\nTWO\n") },
    { path: file, kind: "add", diff: wholeFileDiff("+", "one\ntwo\n") },
  ]);
  assert.equal(await exists(file), false);
  assert.deepEqual(result, { paths: [file], skipped: [] });
});

/** A fake app-server whose turns the test finishes, with a turn history for rewind. */
function codexHandlers(history: () => unknown[]) {
  let turns = 0;
  return {
    "thread/start": () => ({ thread: { id: "t1" }, model: "gpt-6-luna" }),
    "thread/turns/list": () => ({ data: history(), nextCursor: null }),
    "thread/revert": () => ({}),
    "turn/start": (_params: any, server: FakeAppServer) => {
      turns += 1;
      const id = `turn-${turns}`;
      queueMicrotask(() => {
        server.notify("turn/started", { threadId: "t1", turn: { id, items: [], status: "inProgress" } });
        server.notify("turn/completed", { threadId: "t1", turn: { id, status: "completed", items: [], error: null } });
      });
      return { turn: { id, items: [], status: "inProgress" } };
    },
  };
}

test("Codex rewind with files restores the snapshot taken before the turn", async () => {
  const dir = await repository();
  const turnRecord = (id: string) => ({ id, status: "completed", items: [] });
  const { spawn } = fakeSpawner(codexHandlers(() => [turnRecord("turn-1"), turnRecord("turn-2")]));
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: dir, fileCheckpoints: true });
  await thread.run("first").result;
  // What the second turn did, by any means (a shell command, say).
  const second = thread.run("second");
  await second.id;
  await until(() => true);
  await second.result;
  await writeFile(join(dir, "tracked.txt"), "rewritten\n");
  await writeFile(join(dir, "made.txt"), "by a shell command\n");
  const result = await thread.rewind("turn-2", { files: true });
  assert.equal(result.droppedTurns, 1);
  assert.equal(result.files?.method, "checkpoint");
  assert.equal(await readFile(join(dir, "tracked.txt"), "utf8"), "one\ntwo\n");
  assert.equal(await exists(join(dir, "made.txt")), false);
  assert.equal((await CheckpointStore.open(dir, "t1"))!.get("turn-2"), undefined, "the dropped turn's snapshot is forgotten");
  await engine.close();
});

test("Codex rewind puts the files back even when the conversation does not rewind, and the error says so", async () => {
  const dir = await repository();
  const turnRecord = (id: string) => ({ id, status: "completed", items: [] });
  const { spawn } = fakeSpawner({
    ...codexHandlers(() => [turnRecord("turn-1"), turnRecord("turn-2")]),
    "thread/revert": () => {
      throw new Error("revert refused");
    },
  });
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: dir, fileCheckpoints: true });
  await thread.run("first").result;
  await thread.run("second").result;
  await writeFile(join(dir, "tracked.txt"), "rewritten\n");
  const error = await thread.rewind("turn-2", { files: true }).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ConversationRevertError, String(error));
  assert.match(error.message, /files were put back, but the conversation was not rewound: .*revert refused/u);
  assert.equal(error.files.method, "checkpoint");
  assert.deepEqual(error.files.paths, [join(dir, "tracked.txt")]);
  assert.equal(await readFile(join(dir, "tracked.txt"), "utf8"), "one\ntwo\n");
  // The turns are still there, so their snapshots are kept.
  assert.ok((await CheckpointStore.open(dir, "t1"))!.get("turn-2"));
  await engine.close();
});

test("Codex rewind with files undoes recorded edits when there is no snapshot", async () => {
  const dir = await folder("codex-edits");
  const file = join(dir, "notes.txt");
  await writeFile(file, "a\nB\nc\n");
  await writeFile(join(dir, "new.txt"), "hello\n");
  const history = () => [
    { id: "turn-1", status: "completed", items: [] },
    { id: "turn-2", status: "completed", items: [
      { type: "fileChange", id: "f1", status: "completed", changes: [{ path: file, kind: { type: "update", move_path: null }, diff: unifiedDiff("a\nb\nc\n", "a\nB\nc\n") }] },
      { type: "fileChange", id: "f2", status: "completed", changes: [{ path: join(dir, "new.txt"), kind: { type: "add" }, diff: "hello\n" }] },
    ] },
  ];
  const { spawn } = fakeSpawner(codexHandlers(history));
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: dir });
  const result = await thread.rewind("turn-2", { files: true });
  assert.deepEqual(result.files, { paths: [join(dir, "new.txt"), file].sort(), method: "edits" });
  assert.equal(await readFile(file, "utf8"), "a\nb\nc\n");
  assert.equal(await exists(join(dir, "new.txt")), false);
  await engine.close();
});

/** A Codex thread whose turns each edited the one line of `file`, served a page at a time; `turns` is what is left of it. */
function editedThread(file: string, turns: number[], options: { characters?: (turn: number) => number; read?: (turns: number[]) => void } = {}) {
  const text = (turn: number) => `edited by turn ${turn}\n`;
  return ({ sortDirection, itemsView, limit = 25, cursor }: any) => {
    const order = sortDirection === "desc" ? [...turns].reverse() : [...turns];
    const from = Number(cursor ?? 0);
    const page = order.slice(from, from + limit);
    if (itemsView === "full") options.read?.(page);
    return {
      data: page.map((n) => ({
        id: `turn-${n}`, status: "completed",
        items: itemsView === "full" ? [
          { type: "fileChange", id: `f${n}`, status: "completed", changes: [{ path: file, kind: { type: "update", move_path: null }, diff: unifiedDiff(text(n - 1), text(n)) }] },
          { type: "agentMessage", id: `m${n}`, text: "x".repeat(options.characters?.(n) ?? 1) },
        ] : [],
      })),
      nextCursor: from + limit < order.length ? String(from + limit) : null,
    };
  };
}

test("a second Codex rewind that overlaps the first undoes no more than it was asked to", async () => {
  const dir = await folder("codex-edits");
  const file = join(dir, "notes.txt");
  await writeFile(file, "edited by turn 8\n");
  const turns = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const list = editedThread(file, turns);
  let reads = 0;
  const { spawn } = fakeSpawner({
    ...codexHandlers(() => []),
    "thread/turns/list": (params: any) => {
      // The other rewind finishes between this one's two reads: its turns are gone, and its files were already back.
      if (params.itemsView === "full" && (reads += 1) === 1) {
        turns.splice(8);
      }
      return list(params);
    },
  });
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: dir });
  await assert.rejects(thread.rewind("turn-9", { files: true }), /turn-9 is no longer on this thread/u);
  assert.equal(await readFile(file, "utf8"), "edited by turn 8\n");
  await engine.close();
});

const lines = (count: number) => "same line\n".repeat(count);

/** A Codex thread of 30 turns that each append the same line to `file`, so undoing one twice takes a kept turn's line away. */
function sameLineThread(file: string) {
  const turns = Array.from({ length: 30 }, (_, at) => at + 1);
  return {
    ...codexHandlers(() => []),
    "thread/resume": () => ({ thread: { id: "t1" }, model: "gpt-6-luna" }),
    "thread/turns/list": ({ sortDirection, itemsView, limit = 25, cursor }: any) => {
      const from = Number(cursor ?? 0);
      const page = (sortDirection === "desc" ? [...turns].reverse() : turns).slice(from, from + limit);
      const edit = (n: number) => ({ type: "fileChange", id: `f${n}`, status: "completed", changes: [{ path: file, kind: { type: "update", move_path: null }, diff: unifiedDiff(lines(n), lines(n + 1)) }] });
      return { data: page.map((n) => ({ id: `turn-${n}`, status: "completed", items: itemsView === "full" ? [edit(n)] : [] })), nextCursor: from + limit < turns.length ? String(from + limit) : null };
    },
    "thread/revert": ({ beforeTurnId }: any) => {
      turns.splice(turns.indexOf(Number(beforeTurnId.slice(5))));
      return {};
    },
  };
}

test("a Codex rewind asked for before a turn started doesn't drop that turn", async () => {
  const dir = await folder("codex-edits");
  const file = join(dir, "notes.txt");
  await writeFile(file, lines(31));
  const reverts: unknown[] = [];
  const { spawn } = fakeSpawner({
    ...sameLineThread(file),
    "thread/revert": (params: unknown) => (reverts.push(params), {}),
    "turn/start": () => ({ turn: { id: "turn-31", items: [], status: "inProgress" } }),
  });
  const engine = new CodexEngine({ spawnProcess: spawn });
  const [thread, other] = [await engine.resumeThread("t1", { cwd: dir }), await engine.resumeThread("t1", { cwd: dir })];
  // The prompt goes through the second handle, which the rewinds have to ask about too.
  const rewinds = Promise.allSettled([thread.rewind("turn-28", { files: true }), thread.rewind("turn-20"), other.rewind("turn-25")]);
  const turn = other.run("a new prompt");
  for (const rewind of await rewinds) assert.match(String((rewind as PromiseRejectedResult).reason), /A turn is running/u);
  await assert.rejects(thread.rewind("turn-28"), /A turn is running/u);
  assert.deepEqual(reverts, []);
  assert.equal(await readFile(file, "utf8"), lines(31));
  assert.equal(await turn.id, "turn-31");
  await engine.close();
});

test("when Codex keeps the turns of a rewind that put files back, the ones waiting don't undo those edits again", async () => {
  const dir = await folder("codex-edits");
  const file = join(dir, "notes.txt");
  await writeFile(file, lines(31));
  const handlers = sameLineThread(file);
  let refused = false;
  const { spawn } = fakeSpawner({
    ...handlers,
    "thread/revert": (params: any) => {
      if (refused) return handlers["thread/revert"](params);
      refused = true;
      throw new Error("revert refused");
    },
  });
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.resumeThread("t1", { cwd: dir });
  const [first, second, chat, third, dropped, last] = await Promise.allSettled([
    thread.rewind("turn-28", { files: true }), thread.rewind("turn-10", { files: true }),
    thread.rewind("turn-29"), thread.rewind("turn-5", { files: true }),
    thread.rewind("turn-28"), thread.rewind("turn-20", { files: true }),
  ]);
  assert.ok((first as PromiseRejectedResult).reason instanceof ConversationRevertError);
  for (const waiting of [second, third]) assert.match(String((waiting as PromiseRejectedResult).reason), /its turns are still on the thread, so this one changed nothing/u);
  assert.deepEqual([chat.status, dropped.status], ["fulfilled", "fulfilled"], "rewinds of the conversation alone still go ahead");
  assert.equal(last.status, "fulfilled", "once the undone turns are gone, files can be put back again");
  assert.equal(await readFile(file, "utf8"), lines(20), "every dropped turn is undone, and once");
  await engine.close();
});

test("Codex rewinds asked for together on one thread undo each dropped turn once, through either handle", async () => {
  const dir = await folder("codex-edits");
  const file = join(dir, "notes.txt");
  await writeFile(file, lines(31));
  const { spawn } = fakeSpawner(sameLineThread(file));
  const engine = new CodexEngine({ spawnProcess: spawn });
  const [one, other] = [await engine.resumeThread("t1", { cwd: dir }), await engine.resumeThread("t1", { cwd: dir })];
  const [late, early, gone] = await Promise.allSettled([one.rewind("turn-28", { files: true }), other.rewind("turn-10", { files: true }), one.rewind("turn-20", { files: true })]);
  assert.deepEqual([late.status, early.status], ["fulfilled", "fulfilled"]);
  assert.match(String((gone as PromiseRejectedResult).reason), /No turn turn-20/u, "the rewind before it had dropped that turn");
  assert.equal(await readFile(file, "utf8"), lines(10));
  await engine.close();
});

test("Codex rewinds a thread that keeps a turn too large to read, and shrinks its pages to undo large ones", async () => {
  const dir = await folder("codex-edits");
  const file = join(dir, "notes.txt");
  await writeFile(file, "edited by turn 6\n");
  // Turn 2 alone is over the 32 MB limit. Turns 4 to 6 are over it together.
  const list = editedThread(file, [1, 2, 3, 4, 5, 6], { characters: (turn) => (turn === 2 ? 33_000_000 : turn > 3 ? 12_000_000 : 1) });
  const { spawn } = fakeSpawner({ ...codexHandlers(() => []), "thread/turns/list": list });
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: dir });
  const result = await thread.rewind("turn-4", { files: true });
  assert.equal(result.droppedTurns, 3);
  assert.equal(await readFile(file, "utf8"), "edited by turn 3\n");
  await assert.rejects(thread.rewind("turn-2", { files: true }), CodexResponseTooLargeError);
  assert.equal(await readFile(file, "utf8"), "edited by turn 3\n", "a turn that can't be read leaves the files alone");
  await engine.close();
});

test("Codex rewind reads what the dropped turns did, newest first, and nothing before them", async () => {
  const dir = await folder("codex-edits");
  const file = join(dir, "notes.txt");
  const text = (turn: number) => `edited by turn ${turn}\n`;
  const count = 40;
  await writeFile(file, text(count));
  const readInFull: number[] = [];
  const list = editedThread(file, Array.from({ length: count }, (_, at) => at + 1), { read: (page) => readInFull.push(...page) });
  const { spawn } = fakeSpawner({ ...codexHandlers(() => []), "thread/turns/list": list });
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: dir });
  assert.equal((await thread.rewind(`turn-${count - 2}`)).droppedTurns, 3);
  assert.deepEqual(readInFull, [], "a rewind of the conversation alone needs only the turns' IDs");
  const result = await thread.rewind(`turn-${count - 2}`, { files: true });
  assert.deepEqual(result, { droppedTurns: 3, files: { paths: [file], method: "edits" } });
  assert.deepEqual(readInFull, [40, 39, 38]);
  assert.equal(await readFile(file, "utf8"), text(count - 3));
  // More turns than one page holds: the edits undo only if every page is read, in order.
  await writeFile(file, text(count));
  await thread.rewind("turn-16", { files: true });
  assert.equal(await readFile(file, "utf8"), text(15));
  await engine.close();
});
