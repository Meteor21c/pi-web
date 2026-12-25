import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  codemodeCalls,
  codemodeScript,
  formatCodemodeCost,
  formatCodemodeDuration,
  stripCodemodeHeader,
} from "./codemode-view.ts";

describe("codemode-view helpers", () => {
  it("extracts script text from codemode tool input", () => {
    assert.equal(codemodeScript({ code: "return await mcp.list();" }), "return await mcp.list();");
    assert.equal(codemodeScript({ other: 123 }), null);
    assert.equal(codemodeScript(null), null);
  });

  it("parses nested tool calls and omitted count from details", () => {
    const parsed = codemodeCalls({
      calls: [
        { id: "c1", name: "mcp__github__search", args: '{"q":"pi"}', status: "ok", durationMs: 245, cost: 0.0023 },
        { id: "c2", name: "mcp__github__get", args: "{}", status: "error", error: "404 Not Found" },
        { invalid: true },
      ],
      omittedCalls: 3.9,
    });
    assert.equal(parsed.omitted, 3);
    assert.equal(parsed.calls.length, 2);
    assert.deepEqual(parsed.calls[0], {
      id: "c1",
      name: "mcp__github__search",
      args: '{"q":"pi"}',
      status: "ok",
      durationMs: 245,
      cost: 0.0023,
    });
    assert.equal(parsed.calls[1].status, "error");
    assert.equal(parsed.calls[1].error, "404 Not Found");
  });

  it("strips the redundant script header block from codemode results", () => {
    const blocks = [
      { type: "text", text: "Script completed\nWall time 0.42 seconds\nOutput:\n" },
      { type: "text", text: "Result payload" },
    ];
    assert.deepEqual(stripCodemodeHeader(blocks), [{ type: "text", text: "Result payload" }]);

    const untouched = [{ type: "text", text: "Regular output" }];
    assert.deepEqual(stripCodemodeHeader(untouched), untouched);
  });

  it("formats durations and costs cleanly", () => {
    assert.equal(formatCodemodeDuration(undefined), "");
    assert.equal(formatCodemodeDuration(320), "320ms");
    assert.equal(formatCodemodeDuration(1850), "1.9s");
    assert.equal(formatCodemodeCost(0.054), "$0.05");
    assert.equal(formatCodemodeCost(0.00123), "$0.0012");
  });
});
