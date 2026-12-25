import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  createSubagentController,
  parseSubagentModelSpec,
  serializeRecentParentContext,
} = await createJiti(import.meta.url).import("./subagent-runtime.ts");

function completedRun() {
  return {
    sessionId: "child-session",
    sessionPath: "/tmp/child.jsonl",
    parentSessionId: "parent-session",
    parentToolCallId: "tool-call",
    profile: "Explore",
    description: "Inspect parser",
    task: "Find the parser",
    runInBackground: true,
    status: "completed",
    createdAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    result: "Parser found",
  };
}

test("completion notification reopens an idle parent and uses its current session", async () => {
  const delivered = [];
  const reopened = [];
  let ready = false;
  let parent;
  const liveParent = {
    cwd: "/tmp",
    sessionFile: "/tmp/parent.jsonl",
    isAlive: () => true,
    isRunning: () => false,
    waitUntilReady: async () => { ready = true; },
    inner: {
      sendCustomMessage: async (message, options) => delivered.push({ message, options }),
    },
  };
  const controller = createSubagentController({
    getSession: () => parent,
    registerSession: () => {},
    reopenSession: async (sessionId, sessionFile) => {
      reopened.push([sessionId, sessionFile]);
      parent = liveParent;
      return liveParent;
    },
    resolveSessionPath: async () => "/tmp/parent.jsonl",
    invalidateSessionList: () => {},
  });

  await controller.extensionRuntime.notifyParent(completedRun());

  assert.deepEqual(reopened, [["parent-session", "/tmp/parent.jsonl"]]);
  assert.equal(ready, true);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].message.content, "Parser found");
  assert.equal(delivered[0].message.details.sessionId, "child-session");
  assert.deepEqual(delivered[0].options, { deliverAs: "followUp", triggerTurn: true });
});

test("disabled built-in subagents reject stale Agent calls before starting", async () => {
  const controller = createSubagentController({
    getSession: () => { throw new Error("must not inspect a parent"); },
    registerSession: () => {},
    reopenSession: async () => { throw new Error("unused"); },
    resolveSessionPath: async () => null,
    invalidateSessionList: () => {},
    isBuiltInSubagentsEnabled: () => false,
  });

  await assert.rejects(
    controller.extensionRuntime.start({
      parentContext: { sessionManager: { getSessionId: () => "parent" } },
      parentToolCallId: "call",
      profile: "explore",
      task: "Inspect",
      description: "Inspect",
    }),
    /built-in sub-agents are disabled/,
  );
});

test("resume reuses the persisted child session and keeps its session id", async () => {
  const calls = [];
  const entries = [
    { type: "custom", customType: "pi-web:subagent", data: {
      version: 1,
      parentSessionId: "parent",
      parentSessionPath: "/tmp/parent.jsonl",
      parentToolCallId: "old-call",
      profile: "explore",
      description: "old task",
      task: "old",
      runInBackground: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      resourceSnapshot: { version: 1, appendSystemPrompt: [], tools: [], loadSkills: false, loadExtensions: false },
    } },
    { type: "custom", customType: "pi-web:subagent-result", data: {
      version: 1, status: "completed", completedAt: "2026-01-01T00:01:00.000Z", result: "old result",
    } },
  ];
  const childInner = {
    sessionId: "child",
    sessionFile: "/tmp/child.jsonl",
    sessionManager: { getEntries: () => entries, appendCustomEntry: (type, data) => entries.push({ type: "custom", customType: type, data }) },
    prompt: async (task) => { calls.push(task); },
    getLastAssistantText: () => "new result",
    abort: async () => {},
  };
  const child = { inner: childInner, sessionFile: childInner.sessionFile, cwd: "/tmp", isAlive: () => true, isRunning: () => false, waitUntilReady: async () => {} };
  const parent = { inner: { sessionManager: { getSessionId: () => "parent" } }, sessionFile: "/tmp/parent.jsonl", cwd: "/tmp", isAlive: () => true, isRunning: () => false, waitUntilReady: async () => {} };
  const controller = createSubagentController({
    getSession: (id) => id === "child" ? child : parent,
    registerSession: () => {},
    reopenSession: async () => child,
    resolveSessionPath: async () => child.sessionFile,
    invalidateSessionList: () => {},
    isBuiltInSubagentsEnabled: () => true,
  });
  const execution = await controller.extensionRuntime.resume({
    parentContext: parent.inner,
    parentToolCallId: "new-call",
    sessionId: "child",
    task: "continue this",
    description: "Continue task",
  });
  const result = await execution.completion;
  assert.equal(execution.run.sessionId, "child");
  assert.equal(result.sessionId, "child");
  assert.equal(result.status, "completed");
  assert.deepEqual(calls, ["continue this"]);
  const saved = await controller.get("child");
  assert.equal(saved.parentToolCallId, "new-call");
  assert.equal(saved.description, "Continue task");
  assert.equal(saved.result, "new result");
});

test("resume rejects a child owned by another parent", async () => {
  const controller = createSubagentController({
    getSession: (id) => id === "parent" ? { inner: { sessionManager: { getSessionId: () => "parent" } }, sessionFile: "/tmp/parent.jsonl", cwd: "/tmp", isAlive: () => true, isRunning: () => false, waitUntilReady: async () => {} } : undefined,
    registerSession: () => {},
    reopenSession: async () => { throw new Error("unused"); },
    resolveSessionPath: async () => null,
    invalidateSessionList: () => {},
    isBuiltInSubagentsEnabled: () => true,
  });
  await assert.rejects(controller.extensionRuntime.resume({
    parentContext: { sessionManager: { getSessionId: () => "parent" } },
    parentToolCallId: "call",
    sessionId: "missing",
    task: "continue",
    description: "Continue",
  }), /Subagent not found/);
});

test("inherited parent context keeps the most recent messages when truncated", () => {
  const messages = [
    { role: "user", content: "oldest message " + "a".repeat(80) },
    { role: "assistant", content: "middle message " + "b".repeat(80) },
    { role: "user", content: "latest request" },
  ];
  const truncated = serializeRecentParentContext(messages, 160);
  assert.match(truncated, /^\[Earlier parent context truncated\]\n/);
  assert.match(truncated, /latest request/);
  assert.doesNotMatch(truncated, /oldest message/);
});

test("parseSubagentModelSpec splits valid :thinkingLevel suffixes without breaking model tags", () => {
  assert.deepEqual(parseSubagentModelSpec("anthropic/claude-opus-5-6:high"), {
    model: "anthropic/claude-opus-5-6",
    thinking: "high",
  });
  assert.deepEqual(parseSubagentModelSpec("ollama/qwen3:latest"), {
    model: "ollama/qwen3:latest",
  });
  assert.deepEqual(parseSubagentModelSpec("ollama/qwen3:latest:xhigh"), {
    model: "ollama/qwen3:latest",
    thinking: "xhigh",
  });
});

test("notifyParent steers completed background results directly into a running parent at turn_end", async () => {
  const listeners = new Set();
  const sent = [];
  const parent = {
    cwd: "/tmp",
    sessionFile: "/tmp/parent.jsonl",
    isAlive: () => true,
    isRunning: () => true,
    waitUntilReady: async () => {},
    inner: {
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      async sendCustomMessage(message, options) {
        sent.push({ message, options });
        for (const fn of [...listeners]) fn({ type: "message_end", message: { role: "custom", ...message } });
      },
    },
  };
  const controller = createSubagentController({
    getSession: () => parent,
    registerSession: () => {},
    reopenSession: async () => parent,
    resolveSessionPath: async () => "/tmp/parent.jsonl",
    invalidateSessionList: () => {},
  });

  const pending = controller.extensionRuntime.notifyParent(completedRun());
  await new Promise((resolve) => setImmediate(resolve));
  for (const fn of [...listeners]) fn({ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" } });
  await pending;

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { deliverAs: "steer" });
  assert.equal(sent[0].message.details.sessionId, "child-session");
});

test("stop_subagent aborts a running child owned by the parent and rejects unrelated children", async () => {
  let aborted = false;
  const controller = createSubagentController({
    getSession: (id) => id === "parent"
      ? { inner: { sessionManager: { getSessionId: () => "parent" } }, sessionFile: "/tmp/parent.jsonl", cwd: "/tmp", isAlive: () => true, isRunning: () => false, waitUntilReady: async () => {} }
      : id === "child"
        ? {
            inner: {
              sessionId: "child",
              sessionFile: "/tmp/child.jsonl",
              sessionManager: {
                getEntries: () => [{
                  type: "custom",
                  customType: "pi-web:subagent",
                  data: {
                    version: 1,
                    parentSessionId: "parent",
                    parentSessionPath: "/tmp/parent.jsonl",
                    parentToolCallId: "call-1",
                    profile: "explore",
                    description: "Inspect",
                    task: "Inspect",
                    runInBackground: true,
                    createdAt: "2026-01-01T00:00:00.000Z",
                    resourceSnapshot: { version: 1, appendSystemPrompt: [], tools: [], loadSkills: false, loadExtensions: false },
                  },
                }],
              },
              abort: async () => { aborted = true; },
            },
            sessionFile: "/tmp/child.jsonl",
            cwd: "/tmp",
            isAlive: () => true,
            isRunning: () => true,
            waitUntilReady: async () => {},
          }
        : undefined,
    registerSession: () => {},
    reopenSession: async () => { throw new Error("unused"); },
    resolveSessionPath: async () => null,
    invalidateSessionList: () => {},
  });

  await assert.rejects(controller.extensionRuntime.stop("child", "other-parent"), /Subagent not found/);
  const stopped = await controller.extensionRuntime.stop("child", "parent");
  assert.equal(aborted, true);
  assert.equal(stopped.sessionId, "child");
});
