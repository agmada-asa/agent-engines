/** @file The ACP client's reading of the agent's stdout: messages split, joined and too long. */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { AcpClient, type AcpChildProcess } from "../src/acp/client.ts";

/** A client on a child whose stdout the test writes by hand. */
function connect() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { write: () => true, end: () => undefined }),
    kill: () => true,
  });
  const client = AcpClient.connect({ command: "fake", cwd: "/tmp", env: {}, spawnProcess: () => child as unknown as AcpChildProcess, onRequest: async () => null });
  const heard: string[] = [];
  client.onNotification((_method, params) => heard.push((params as { text: string }).text));
  return { client, heard, write: (chunk: Buffer | string) => child.stdout.emit("data", chunk) };
}

const message = (text: string) => `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { text } })}\n`;

test("messages are read whole however the pipe cuts them", () => {
  const texts = ["one", "é😀 across a cut", "", "last"];
  const bytes = Buffer.from(texts.map(message).join("\r\n\n"));
  for (const size of [1, 3, 7, 50, bytes.length]) {
    const { heard, write } = connect();
    for (let start = 0; start < bytes.length; start += size) write(bytes.subarray(start, start + size));
    assert.deepEqual(heard, texts, `in pieces of ${size}`);
  }
});

test("a line that isn't JSON is passed over, whether alone or cut in two", () => {
  const { heard, write } = connect();
  write("Loading mod");
  write(`els...\n${message("still read")}half`);
  write(` a log line\n${message("and this")}`);
  assert.deepEqual(heard, ["still read", "and this"]);
});

test("a message past the size limit closes the connection, and one just under it is read", async () => {
  const piece = "x".repeat(1_000_000);
  const fits = connect();
  fits.write('{"jsonrpc":"2.0","method":"session/update","params":{"text":"');
  for (let count = 0; count < 15; count += 1) fits.write(piece);
  fits.write('"}}\n');
  assert.equal(fits.heard[0]?.length, 15_000_000);
  assert.equal(fits.client.isClosed, false);

  const over = connect();
  const waiting = over.client.request("session/prompt", {});
  for (let count = 0; count < 17; count += 1) over.write(piece);
  assert.equal(over.client.isClosed, true);
  await assert.rejects(waiting, /larger than the limit/u);
});
