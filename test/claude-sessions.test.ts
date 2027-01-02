/**
 * @file Claude's saved sessions: archiving and the archived filter against the
 * fake SDK, and engines with config folders of their own against the real one.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ClaudeEngine, type ClaudeSdk } from "../src/claude/engine.ts";
import { UnsupportedFeatureError } from "../src/errors.ts";
import { fakeClaudeSdk } from "./fake-claude-sdk.ts";

test("archive and unarchive call the SDK, and the capability says so", async () => {
  const { sdk, calls } = fakeClaudeSdk();
  const engine = new ClaudeEngine({ sdk });
  assert.equal((await engine.capabilities()).archive, true);
  await engine.archiveThread("s1", { cwd: "/tmp" });
  await engine.unarchiveThread("s1", { cwd: "/tmp" });
  assert.deepEqual(calls, [
    { method: "archiveSession", args: ["s1", { dir: "/tmp" }] },
    { method: "unarchiveSession", args: ["s1", { dir: "/tmp" }] },
  ]);
  await engine.close();
});

test("an SDK given without the archive functions refuses rather than pretending", async () => {
  const { archiveSession: _archive, unarchiveSession: _unarchive, ...older } = fakeClaudeSdk().sdk;
  const engine = new ClaudeEngine({ sdk: older as ClaudeSdk });
  await assert.rejects(engine.archiveThread("s1", { cwd: "/tmp" }), UnsupportedFeatureError);
  await assert.rejects(engine.unarchiveThread("s1", { cwd: "/tmp" }), UnsupportedFeatureError);
  await engine.close();
});

/** `count` sessions, newest first, with the given ones archived. */
function sessions(count: number, archived: (index: number) => boolean) {
  return Array.from({ length: count }, (_, index) => ({
    sessionId: `s${index}`, summary: `Session ${index}`, lastModified: 1_790_000_000_000 - index * 1000, cwd: "/tmp", ...(archived(index) ? { archived: true } : {}),
  }));
}

test("listThreads leaves archived sessions out, and lists only them when asked", async () => {
  const { sdk } = fakeClaudeSdk({ sessions: sessions(6, (index) => index % 2 === 0) });
  const engine = new ClaudeEngine({ sdk });
  const ids = async (options = {}) => (await engine.listThreads(options)).map((thread) => thread.id);
  assert.deepEqual(await ids(), ["s1", "s3", "s5"]);
  assert.deepEqual(await ids({ archived: true }), ["s0", "s2", "s4"]);
  assert.deepEqual(await ids({ archived: true, search: "session 4" }), ["s4"]);
  assert.deepEqual(await ids({ search: "session 4" }), []);
  assert.equal((await engine.listThreads({ archived: true, limit: 1 }))[0]!.archived, true);
  await engine.close();
});

test("archived sessions don't use up a list's limit, and a list without them reads one page", async () => {
  // The newest eight are archived, so the first two pages of four have nothing to show.
  const { sdk, calls } = fakeClaudeSdk({ sessions: sessions(20, (index) => index < 8) });
  const engine = new ClaudeEngine({ sdk });
  assert.deepEqual((await engine.listThreads({ limit: 4 })).map((thread) => thread.id), ["s8", "s9", "s10", "s11"]);
  assert.deepEqual(calls.map((call) => call.args[0]), [{ limit: 4 }, { limit: 4, offset: 4 }, { limit: 4, offset: 8 }]);
  await engine.close();

  const plain = fakeClaudeSdk({ sessions: sessions(20, () => false) });
  const other = new ClaudeEngine({ sdk: plain.sdk });
  assert.equal((await other.listThreads({ limit: 4 })).length, 4);
  assert.equal(plain.calls.length, 1);
  await other.close();
});

test("a list ends even when the SDK ignores the offset", async () => {
  const { sdk } = fakeClaudeSdk();
  const same = sessions(3, (index) => index === 0);
  const engine = new ClaudeEngine({ sdk: { ...sdk, listSessions: async () => same } as unknown as ClaudeSdk });
  assert.deepEqual((await engine.listThreads({ limit: 3 })).map((thread) => thread.id), ["s1", "s2"]);
  await engine.close();
});

/** A Claude config folder holding one short session, as Claude Code writes it, and a settings file. */
async function configFolder(root: string, name: string, id: string, cwd: string) {
  const home = join(root, name);
  const project = join(home, "projects", cwd.replace(/[^A-Za-z0-9]/gu, "-"));
  await mkdir(project, { recursive: true });
  const line = (type: string, uuid: string, parentUuid: string | null, content: unknown) => ({
    type, uuid, parentUuid, sessionId: id, cwd, isSidechain: false, userType: "external", timestamp: "2027-01-02T10:00:00.000Z", version: "2.1.319", message: { role: type, content },
  });
  const lines = [
    line("user", "11111111-1111-4111-8111-111111111111", null, `Hello from ${name}`),
    line("assistant", "22222222-2222-4222-8222-222222222222", "11111111-1111-4111-8111-111111111111", [{ type: "text", text: `Reply in ${name}` }]),
  ];
  const file = join(project, `${id}.jsonl`);
  await writeFile(file, lines.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  await writeFile(join(home, "settings.json"), JSON.stringify({ model: `model-${name}` }));
  return { home, file };
}

test("two engines with config folders of their own each see only their own sessions and settings, at the same time", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ae-homes-")));
  const before = process.env.CLAUDE_CONFIG_DIR;
  const engines: ClaudeEngine[] = [];
  try {
    const cwd = join(root, "project");
    await mkdir(cwd);
    const ids = { work: "aaaaaaaa-0000-4000-8000-000000000001", personal: "bbbbbbbb-0000-4000-8000-000000000002" };
    const work = await configFolder(root, "work", ids.work, cwd);
    const personal = await configFolder(root, "personal", ids.personal, cwd);
    const a = new ClaudeEngine({ configDir: work.home });
    // The same through the environment the engine is given.
    const b = new ClaudeEngine({ env: { ...process.env, CLAUDE_CONFIG_DIR: personal.home } });
    engines.push(a, b);

    const list = async (engine: ClaudeEngine) => (await engine.listThreads({ cwd })).map((thread) => thread.id);
    const lists = await Promise.all([list(a), list(b), list(a), list(b)]);
    assert.deepEqual(lists, [[ids.work], [ids.personal], [ids.work], [ids.personal]]);

    const [readA, readB, missing] = await Promise.all([a.readThread(ids.work, { cwd }), b.readThread(ids.personal, { cwd }), a.readThread(ids.personal, { cwd })]);
    assert.equal(readA.preview, "Hello from work");
    assert.equal(readB.turns[0]!.entries.at(-1)!.kind, "message");
    assert.equal((readB.turns[0]!.entries.at(-1) as { text: string }).text, "Reply in personal");
    assert.deepEqual(missing.turns, []);

    const [settingsA, settingsB] = await Promise.all([a.config({ cwd }), b.config({ cwd })]);
    assert.equal(settingsA.values.model, "model-work");
    assert.equal(settingsB.values.model, "model-personal");

    await Promise.all([a.renameThread(ids.work, "Work title", { cwd }), b.archiveThread(ids.personal, { cwd })]);
    assert.equal((await a.listThreads({ cwd }))[0]!.title, "Work title");
    assert.deepEqual(await b.listThreads({ cwd }), []);
    assert.deepEqual((await b.listThreads({ cwd, archived: true })).map((thread) => thread.id), [ids.personal]);
    await b.unarchiveThread(ids.personal, { cwd });
    assert.deepEqual(await list(b), [ids.personal]);

    // An error in the worker reaches the caller, and the next call still works.
    await assert.rejects(a.renameThread(ids.personal, "Not here", { cwd }));
    await a.deleteThread(ids.work, { cwd });
    await assert.rejects(readFile(work.file), { code: "ENOENT" });
    assert.deepEqual(await list(a), []);
    assert.match(await readFile(personal.file, "utf8"), /Hello from personal/u);
    assert.equal(process.env.CLAUDE_CONFIG_DIR, before);
  } finally {
    for (const engine of engines) await engine.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an engine for this process's own config folder reads it without a worker", async () => {
  const root = await mkdtemp(join(tmpdir(), "ae-home-"));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = root;
  try {
    const own = new ClaudeEngine({ configDir: `${root}/` });
    assert.equal(own.sessions, (own as unknown as { sdk: unknown }).sdk);
    const other = new ClaudeEngine({ configDir: join(root, "other") });
    assert.notEqual(other.sessions, (other as unknown as { sdk: unknown }).sdk);
    await own.close();
    await other.close();
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
    await rm(root, { recursive: true, force: true });
  }
});
