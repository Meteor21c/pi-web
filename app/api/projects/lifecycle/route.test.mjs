import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { POST } = await jiti.import("./route.ts");
const { GET: getProjects } = await jiti.import("../route.ts");
const { POST: migrateProjects } = await jiti.import("../migrate/route.ts");
const { createNamedProject, setSessionProjects } = await jiti.import("@/lib/project-store");
const { invalidateSessionListCache } = await jiti.import("@/lib/session-reader");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

function request(action, id, origin = "http://localhost") {
  return new Request("http://localhost/api/projects/lifecycle", {
    method: "POST",
    headers: { host: "localhost", origin, "content-type": "application/json" },
    body: JSON.stringify({ action, id }),
  });
}

test("desktop lifecycle permanently deletes only active chat data and keeps archived histories", async (t) => {
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  const priorPlatform = process.env.METEORAGENT_DESKTOP_PLATFORM;
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "magent-lifecycle-route-")));
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.METEORAGENT_DESKTOP_PLATFORM;
  invalidateSessionListCache();
  t.after(() => {
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
    if (priorPlatform === undefined) delete process.env.METEORAGENT_DESKTOP_PLATFORM;
    else process.env.METEORAGENT_DESKTOP_PLATFORM = priorPlatform;
    invalidateSessionListCache();
  });

  const workspace = join(dir, "project");
  mkdirSync(workspace);
  const document = join(workspace, "project-file.txt");
  writeFileSync(document, "A project file has a lifecycle separate from its chats.\n");
  const makeChat = (message) => {
    const manager = SessionManager.create(workspace);
    manager.appendMessage({ role: "user", content: message, timestamp: Date.now() });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Complete" }], timestamp: Date.now() });
    return { id: manager.getSessionId(), file: manager.getSessionFile() };
  };
  const archivedChat = makeChat("Archived chat");
  const activeChat = makeChat("Active chat");
  const archivedTranscript = readFileSync(archivedChat.file, "utf8");
  const { project } = await createNamedProject({ name: "Original", defaultDirectory: workspace });
  await setSessionProjects([archivedChat.id, activeChat.id], project.id);

  assert.equal(Object.hasOwn(await getProjects().json(), "archivedSessions"), false);
  assert.equal((await POST(request("archive-session", archivedChat.id))).status, 404);
  process.env.METEORAGENT_DESKTOP_PLATFORM = "macos-arm64";
  const initial = await getProjects().json();
  assert.deepEqual(initial.archivedSessions, {});
  assert.deepEqual(initial.archivedProjects, []);
  const migration = await migrateProjects(request("migrate", ""));
  assert.equal(migration.status, 200);
  assert.deepEqual((await migration.json()).archivedSessions, {});
  assert.equal((await POST(request("archive-session", archivedChat.id, "https://example.com"))).status, 403);
  assert.equal((await POST(request("archive-session", archivedChat.id))).status, 200);

  const deletion = await POST(request("delete-project", project.id));
  assert.equal(deletion.status, 200);
  const deleted = await deletion.json();
  assert.deepEqual(deleted.deletedSessionIds, [activeChat.id]);
  assert.equal(existsSync(activeChat.file), false);
  assert.equal(readFileSync(archivedChat.file, "utf8"), archivedTranscript);
  assert.equal(deleted.archivedSessions[archivedChat.id].project.name, "Original");
  assert.equal(existsSync(document), true);

  const restoration = await POST(request("restore-session", archivedChat.id));
  assert.equal(restoration.status, 200);
  const restored = await restoration.json();
  assert.equal(restored.restoredProjectId, project.id);
  assert.equal(restored.assignments[archivedChat.id], project.id);
  assert.deepEqual(restored.archivedSessions, {});
  assert.deepEqual(restored.archivedProjects, []);
  assert.equal(readFileSync(archivedChat.file, "utf8"), archivedTranscript);
});
