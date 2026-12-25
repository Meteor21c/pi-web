import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  createSideBlockedToolsExtension,
  createSideChatToolPolicyExtension,
} = await createJiti(import.meta.url).import("./side-tool-policy.ts");

async function loadToolCallHandler(extension) {
  let handler;
  await extension.factory({
    on(eventName, fn) {
      if (eventName === "tool_call") handler = fn;
    },
  });
  return handler;
}

test("side chat tool policy allows listed tools and blocks others without removing declarations", async () => {
  const handler = await loadToolCallHandler(createSideChatToolPolicyExtension(["read", "grep"]));
  assert.equal(handler({ toolName: "read" }), undefined);
  assert.equal(handler({ toolName: "grep" }), undefined);
  const blocked = handler({ toolName: "write" });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /"write" was blocked/);
  assert.match(blocked.reason, /read, grep/);
});

test("side blocked-tools extension blocks only listed delegation tools", async () => {
  const handler = await loadToolCallHandler(createSideBlockedToolsExtension(["Agent", "stop_subagent"]));
  assert.equal(handler({ toolName: "read" }), undefined);
  assert.equal(handler({ toolName: "bash" }), undefined);
  assert.equal(handler({ toolName: "Agent" }).block, true);
  assert.equal(handler({ toolName: "stop_subagent" }).block, true);
});
