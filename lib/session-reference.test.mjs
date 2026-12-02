import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { projectSessionReferences, referencedSessionIds } = await createJiti(import.meta.url).import("./session-reference.ts");
const copiedLink = "http://127.0.0.1:30341/?session=Old-chat_123";

test("only a valid local desktop session link identifies a conversation", () => {
  assert.deepEqual(referencedSessionIds(`[chat](${copiedLink}) and ${copiedLink}。`), ["Old-chat_123"]);
  assert.deepEqual(referencedSessionIds("https://example.test/?session=Old-chat_123 http://127.0.0.1:30341/?session=../../private"), []);
});

test("a desktop link injects only the saved branch's visible conversation for this model request", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "meteoragent-reference-test-"));
  const project = join(root, "project");
  const storage = join(root, "sessions");
  const sessionDir = join(storage, "project");
  await mkdir(project);
  await mkdir(sessionDir, { recursive: true });
  const prior = Object.fromEntries(["PI_CODING_AGENT_DIR", "METEORAGENT_DESKTOP_PLATFORM", "METEORAGENT_DESKTOP_SESSIONS_DIR"].map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const timestamp = "2026-12-02T00:00:00.000Z";
  const file = join(sessionDir, "2026-12-02T00-00-00-000Z_Old-chat_123.jsonl");
  await writeFile(file, [
    { type: "session", version: 3, id: "Old-chat_123", cwd: project, timestamp },
    { type: "message", id: "a", parentId: null, timestamp, message: { role: "user", content: "original question" } },
    { type: "message", id: "b", parentId: "a", timestamp, message: { role: "assistant", content: [{ type: "text", text: "inactive branch" }] } },
    { type: "message", id: "c", parentId: "a", timestamp, message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden thoughts" }, { type: "text", text: "active reply" }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const input = [{ role: "user", content: `Summarize ${copiedLink}`, timestamp: Date.now() }];
  process.env.PI_CODING_AGENT_DIR = root;
  delete process.env.METEORAGENT_DESKTOP_PLATFORM;
  assert.equal(await projectSessionReferences(input, "another-chat"), input);
  process.env.METEORAGENT_DESKTOP_PLATFORM = "macos-arm64";
  process.env.METEORAGENT_DESKTOP_SESSIONS_DIR = storage;
  const output = await projectSessionReferences(input, "another-chat");
  const projected = output[0].content[1].text;
  assert.match(projected, /original question/);
  assert.match(projected, /active reply/);
  assert.doesNotMatch(projected, /inactive branch|hidden thoughts/);
  assert.equal(input[0].content, `Summarize ${copiedLink}`);
  assert.equal(await projectSessionReferences(input, "Old-chat_123"), input);
});
