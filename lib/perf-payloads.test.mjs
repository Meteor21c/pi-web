import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { stripThinkingSignaturesFromMessage, toClientAgentEvent } = await jiti.import("./agent-event-wire.ts");
const { buildSessionContext, cacheSessionPath } = await jiti.import("./session-reader.ts");
const { loadHtmlParser, rehypeRawHtml } = await jiti.import("./markdown.ts");
const userImageRoute = await jiti.import("../app/api/sessions/[id]/entries/[entryId]/user-image/route.ts");

// 1x1 transparent PNG
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

test("strips thinkingSignature from browser-bound assistant messages and SSE events", () => {
  const assistant = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "step 1", thinkingSignature: "opaque-sig-abc" },
      { type: "text", text: "done" },
    ],
  };

  const cleaned = stripThinkingSignaturesFromMessage(assistant);
  assert.equal("thinkingSignature" in cleaned.content[0], false);
  assert.equal(cleaned.content[0].thinking, "step 1");

  const startEvent = toClientAgentEvent({ type: "message_start", message: assistant });
  assert.equal("thinkingSignature" in startEvent.message.content[0], false);

  const deltaEvent = toClientAgentEvent({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta: "more", thinkingSignature: "sig2", partial: {} },
  });
  assert.equal("thinkingSignature" in deltaEvent.assistantMessageEvent, false);
});

test("defers historical user base64 images to URLs and strips thinking signatures", () => {
  const entries = [
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "user",
        content: [
          { type: "text", text: "check this image" },
          { type: "image", data: PNG_BASE64, mimeType: "image/png" },
        ],
      },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "analyzing", thinkingSignature: "huge-signature-blob" },
          { type: "text", text: "looks good" },
        ],
      },
    },
  ];

  const context = buildSessionContext(entries, "a1", {
    deferToolResultImages: true,
    deferUserImages: true,
    sessionId: "sess-123",
  });

  const userImg = context.messages[0].content[1];
  assert.deepEqual(userImg, {
    type: "image",
    source: {
      type: "url",
      media_type: "image/png",
      url: "/api/sessions/sess-123/entries/u1/user-image?blockIndex=1",
    },
  });
  assert.equal("thinkingSignature" in context.messages[1].content[0], false);
});

test("user-image route serves bounded user message image bytes and rejects invalid requests", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-image-route-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  const sessionsDir = join(dir, "sessions", "proj");
  mkdirSync(sessionsDir, { recursive: true });
  const filePath = join(sessionsDir, "2026-01-01_user-img-sess.jsonl");
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "user-img-sess", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }),
    JSON.stringify({
      type: "message",
      id: "u-img",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "user",
        content: [
          { type: "text", text: "pic" },
          { type: "image", data: PNG_BASE64, mimeType: "image/png" },
        ],
      },
    }),
  ];
  writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
  cacheSessionPath("user-img-sess", filePath);

  const okRes = await userImageRoute.GET(
    new Request("http://localhost/api/sessions/user-img-sess/entries/u-img/user-image?blockIndex=1"),
    { params: Promise.resolve({ id: "user-img-sess", entryId: "u-img" }) },
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("content-type"), "image/png");
  const bytes = Buffer.from(await okRes.arrayBuffer());
  assert.equal(bytes.toString("base64"), PNG_BASE64);

  const badRes = await userImageRoute.GET(
    new Request("http://localhost/api/sessions/user-img-sess/entries/u-img/user-image?blockIndex=0"),
    { params: Promise.resolve({ id: "user-img-sess", entryId: "u-img" }) },
  );
  assert.equal(badRes.status, 404);
});

test("rehypeRawHtml skips parsing when no raw nodes exist and parses raw HTML once loaded", async () => {
  const plainTree = {
    type: "root",
    children: [{ type: "element", tagName: "p", properties: {}, children: [{ type: "text", value: "plain" }] }],
  };
  let loadedCalls = 0;
  const plugin = rehypeRawHtml({ onLoaded: () => { loadedCalls += 1; } });
  assert.equal(plugin(plainTree, {}), undefined);
  assert.equal(loadedCalls, 0);

  await loadHtmlParser();
  const rawTree = {
    type: "root",
    children: [{ type: "raw", value: "<kbd>Ctrl</kbd>" }],
  };
  const parsed = rehypeRawHtml()(rawTree, {});
  assert.equal(parsed?.children?.[0]?.tagName, "kbd");
});
