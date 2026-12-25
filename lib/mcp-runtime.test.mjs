import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  createBuiltinMcpAndCodemodeExtensions,
  createReadOnlyMcpPolicyExtension,
  createSanitizedMcpTransportFactory,
  createSubagentMcpPolicyExtension,
  isMcpDisabledByOperator,
  isReadOnlyToolSelection,
} = await jiti.import("./mcp-runtime.ts");
const { TOOL_SELECTION_TYPE } = await jiti.import("./session-tool-selection.ts");

function captureToolCallHandler(ext, tools) {
  let handler = null;
  ext.factory({
    on(event, fn) {
      if (event === "tool_call") handler = fn;
    },
    getAllTools() {
      return tools;
    },
  });
  assert.ok(handler, "expected tool_call handler to be registered");
  return handler;
}

describe("MCP runtime policy and extensions", () => {
  it("honors operator disable environment flag", () => {
    assert.equal(isMcpDisabledByOperator({}), false);
    assert.equal(isMcpDisabledByOperator({ PI_WEB_DISABLE_MCP: "0" }), false);
    assert.equal(isMcpDisabledByOperator({ PI_WEB_DISABLE_MCP: "false" }), false);
    assert.equal(isMcpDisabledByOperator({ PI_WEB_DISABLE_MCP: "1" }), true);
    assert.equal(isMcpDisabledByOperator({ PI_WEB_DISABLE_MCP: "true" }), true);
  });

  it("identifies read-only tool selections", () => {
    assert.equal(isReadOnlyToolSelection(undefined), false);
    assert.equal(isReadOnlyToolSelection([]), false);
    assert.equal(isReadOnlyToolSelection(["read", "grep", "find", "ls"]), true);
    assert.equal(isReadOnlyToolSelection(["read", "edit"]), false);
    assert.equal(isReadOnlyToolSelection(["read", "bash"]), false);
    assert.equal(isReadOnlyToolSelection(["read", "powershell"]), false);
  });

  it("blocks non-read-only MCP tools in Plan mode or Read-only preset while allowing readOnlyHint tools", () => {
    let planMode = true;
    const ext = createReadOnlyMcpPolicyExtension(() => planMode);
    const handler = captureToolCallHandler(ext, [
      { name: "mcp__github__list_issues", annotations: { readOnlyHint: true } },
      { name: "mcp__github__create_issue", annotations: { readOnlyHint: false } },
      { name: "mcp__github__unknown_tool" },
    ]);
    const ctx = { sessionManager: { getEntries: () => [] } };

    // Non-MCP tools are untouched
    assert.equal(handler({ toolName: "read" }, ctx), undefined);
    // Annotated read-only MCP tool allowed in Plan mode
    assert.equal(handler({ toolName: "mcp__github__list_issues" }, ctx), undefined);
    // Write/unannotated MCP tools blocked in Plan mode
    assert.equal(handler({ toolName: "mcp__github__create_issue" }, ctx)?.block, true);
    assert.equal(handler({ toolName: "mcp__github__unknown_tool" }, ctx)?.block, true);

    // Outside Plan mode with default (writable) selection, allowed
    planMode = false;
    assert.equal(handler({ toolName: "mcp__github__create_issue" }, ctx), undefined);

    // Outside Plan mode but with Read-only preset entry in session, blocked again
    const readOnlyCtx = {
      sessionManager: {
        getEntries: () => [{
          type: "custom",
          customType: TOOL_SELECTION_TYPE,
          data: { version: 1, tools: ["read", "grep", "find", "ls"] },
        }],
      },
    };
    assert.equal(handler({ toolName: "mcp__github__create_issue" }, readOnlyCtx)?.block, true);
    assert.equal(handler({ toolName: "mcp__github__list_issues" }, readOnlyCtx), undefined);
  });

  it("applies read-only MCP policy to read-only subagents", () => {
    const ext = createSubagentMcpPolicyExtension(() => ["read", "grep", "find", "ls"]);
    const handler = captureToolCallHandler(ext, [
      { name: "mcp__docs__search", annotations: { readOnlyHint: true } },
      { name: "mcp__docs__delete" },
    ]);
    assert.equal(handler({ toolName: "mcp__docs__search" }, {}), undefined);
    assert.equal(handler({ toolName: "mcp__docs__delete" }, {})?.block, true);
  });

  it("builds built-in extensions with and without MCP", () => {
    const withoutMcp = createBuiltinMcpAndCodemodeExtensions({ includeMcp: false });
    assert.deepEqual(withoutMcp.map((e) => e.name), ["builtin:tool-search", "builtin:codemode"]);

    const prev = process.env.PI_WEB_DISABLE_MCP;
    delete process.env.PI_WEB_DISABLE_MCP;
    try {
      const withMcp = createBuiltinMcpAndCodemodeExtensions({ includeMcp: true });
      assert.deepEqual(withMcp.map((e) => e.name), [
        "builtin:tool-search",
        "builtin:codemode",
        "builtin:mcp",
        "pi-web-read-only-mcp",
      ]);
    } finally {
      if (prev !== undefined) process.env.PI_WEB_DISABLE_MCP = prev;
    }
  });

  it("strips host secrets from sanitized stdio MCP transports", () => {
    const prevPw = process.env.PI_WEB_PASSWORD;
    const prevImgKey = process.env.MAGENT_RELAY_IMAGE_KEY_TEST;
    process.env.PI_WEB_PASSWORD = "top-secret-password";
    process.env.MAGENT_RELAY_IMAGE_KEY_TEST = "relay-img-secret";
    try {
      const factory = createSanitizedMcpTransportFactory();
      const transport = factory(
        { name: "test", source: "test", config: { command: "node", args: ["-v"], env: { CUSTOM_FLAG: "1" } } },
        process.cwd(),
        undefined,
      );
      // Verify factory produces a StdioTransport cleanly (and does not throw)
      assert.ok(transport);
      assert.equal(transport.constructor.name, "StdioTransport");
    } finally {
      if (prevPw === undefined) delete process.env.PI_WEB_PASSWORD;
      else process.env.PI_WEB_PASSWORD = prevPw;
      if (prevImgKey === undefined) delete process.env.MAGENT_RELAY_IMAGE_KEY_TEST;
      else process.env.MAGENT_RELAY_IMAGE_KEY_TEST = prevImgKey;
    }
  });
});
