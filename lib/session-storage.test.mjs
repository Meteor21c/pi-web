import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import storage from "../desktop/session-storage.cjs";

const jiti = createJiti(import.meta.url);
const { createSessionStorageDirectory, getSessionStorageRoot, openStoredSession, remapSessionStoragePath } = await jiti.import("./session-storage.ts");
const { listAllSessions, resolveSessionPath } = await jiti.import("./session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "meteoragent-storage-test-")));
  const agent = join(root, "agent");
  const sessions = join(agent, "sessions");
  const destination = join(root, "destination");
  const profile = join(root, "profile");
  const app = join(root, "app");
  await Promise.all([mkdir(sessions, { recursive: true }), mkdir(destination), mkdir(app)]);
  return { root, agent, sessions, destination, profile, app, storage: storage.createSessionStorage(profile, sessions, app) };
}

test("desktop storage copies history on restart, retaining file bytes and branch links", async (t) => {
  const { root, agent, sessions, destination, profile, app, storage: previous } = await fixture();
  const dir = join(sessions, "project");
  await mkdir(dir);
  const first = join(dir, "first.jsonl");
  const branch = join(dir, "branch.jsonl");
  const header = (id, parentSession) => JSON.stringify({ type: "session", version: 3, id, cwd: root, parentSession, timestamp: "2026-01-01T00:00:00Z" }) + "\n";
  const message = JSON.stringify({ type: "message", id: "message", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "text" } }) + "\n";
  await writeFile(first, header("first") + message);
  await writeFile(branch, header("branch", first) + message);
  const intended = join(destination, "sessions");
  assert.equal((await previous.choose(destination)).pending, intended);
  assert.equal((await previous.get()).directory, sessions);

  const afterRestart = storage.createSessionStorage(profile, sessions, app);
  const migrated = await afterRestart.prepare();
  assert.deepEqual(migrated, { directory: intended, previous: [sessions] });
  assert.equal(await readFile(join(intended, "project", "first.jsonl"), "utf8"), await readFile(first, "utf8"));
  assert.equal(await readFile(join(intended, "project", "branch.jsonl"), "utf8"), await readFile(branch, "utf8"));
  assert.deepEqual(await afterRestart.prepare(), migrated);

  const settings = {
    PI_CODING_AGENT_DIR: agent,
    METEORAGENT_DESKTOP_PLATFORM: process.platform === "win32" ? "windows-x64" : "macos-arm64",
    METEORAGENT_DESKTOP_SESSIONS_DIR: migrated.directory,
    METEORAGENT_DESKTOP_PREVIOUS_SESSIONS_DIRS: JSON.stringify(migrated.previous),
  };
  const priorEnv = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, settings);
  assert.equal(getSessionStorageRoot(), intended);
  assert.equal(remapSessionStoragePath(branch), join(intended, "project", "branch.jsonl"));
  assert.equal((await listAllSessions()).find(({ id }) => id === "branch").parentSessionId, "first");
  assert.equal(await resolveSessionPath("first"), join(intended, "project", "first.jsonl"));
  const resumed = openStoredSession(join(intended, "project", "branch.jsonl"));
  assert.equal(resumed.getCwd(), root);
  assert.equal(resumed.getSessionDir(), join(intended, "project"));
  assert.equal(dirname(resumed.createBranchedSession("message")), join(intended, "project"));
  const fresh = SessionManager.create(root, createSessionStorageDirectory(root));
  assert.equal(dirname(dirname(fresh.getSessionFile())), intended);
  fresh.appendMessage({ role: "user", content: "new chat", timestamp: Date.now() });
  assert.match(await readFile(fresh.getSessionFile(), "utf8"), /new chat/);
  assert.equal((await listAllSessions({ force: true })).length, 4);
  delete process.env.METEORAGENT_DESKTOP_PLATFORM;
  assert.equal(getSessionStorageRoot(), sessions);
  assert.equal(createSessionStorageDirectory(root), undefined);
});

test("a nonempty, changed, or cancelled destination does not switch the active store", async () => {
  const { root, agent, sessions, destination, storage } = await fixture();
  const other = join(root, "other");
  await mkdir(other);
  await writeFile(join(other, "exists.txt"), "existing file");
  assert.equal((await storage.choose(other)).issue, "not-empty");
  assert.equal((await storage.choose(sessions)).issue, "inside-app");
  const project = join(root, "project");
  const insideProject = join(project, "chosen");
  await mkdir(insideProject, { recursive: true });
  await writeFile(join(agent, "meteoragent-projects.json"), JSON.stringify({ projects: [{ directories: [project] }] }));
  assert.equal((await storage.choose(insideProject)).issue, "inside-project");
  await storage.choose(destination);
  assert.equal((await storage.cancel()).pending, null);
  assert.equal((await storage.prepare()).directory, undefined);

  await storage.choose(destination);
  await rename(destination, join(root, "original-destination"));
  await mkdir(destination);
  assert.equal((await storage.prepare()).directory, undefined);
  assert.equal((await storage.get()).issue, "unavailable");
  assert.equal((await storage.get()).directory, sessions);
});
