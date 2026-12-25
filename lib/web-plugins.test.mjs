import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  WEB_CARD_CHANNEL,
  WEB_CLAIM_CHANNEL,
  WebPluginHost,
  parseClaimMessage,
  parseToolCardMessage,
  readWebCardModule,
  recalledWebCards,
  rememberWebCards,
  resolveWebCardModule,
  resolveWebCards,
  webCardRoot,
} = await jiti.import("./web-plugins.ts");
const {
  WEB_CARD_SHELL_CSP,
  parseWebCardFrameMessage,
  webCardShellHtml,
} = await jiti.import("./web-card-shell.ts");

function makeFakeBus() {
  const handlers = new Map();
  return {
    on(channel, handler) {
      const list = handlers.get(channel) ?? [];
      list.push(handler);
      handlers.set(channel, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    emit(channel, data) {
      for (const fn of handlers.get(channel) ?? []) fn(data);
    },
  };
}

test("WebPluginHost captures tool-card registrations and claim-ui messages", () => {
  const bus = makeFakeBus();
  const host = new WebPluginHost(bus);
  const claims = [];
  host.onClaim((claim) => claims.push(claim));

  bus.emit(WEB_CARD_CHANNEL, { tool: "custom_chart", entry: "web/chart.ts" });
  bus.emit(WEB_CARD_CHANNEL, { tool: "bad tool name!", entry: "web/x.js" });
  assert.equal(host.getRegistrations().get("custom_chart"), "web/chart.ts");
  assert.equal(host.getRegistrations().size, 1);

  bus.emit(WEB_CLAIM_CHANNEL, { toolCallId: "tc-1" });
  bus.emit(WEB_CLAIM_CHANNEL, { entry: "web/board.ts", placement: "panel", props: () => ({ turn: 1 }) });
  assert.equal(claims.length, 2);
  assert.deepEqual(claims[0], { toolCallId: "tc-1" });
  assert.equal(claims[1].entry, "web/board.ts");
  assert.equal(claims[1].placement, "panel");
  assert.equal(typeof claims[1].props, "function");
});

test("resolveWebCardModule and readWebCardModule enforce root boundaries and strip TypeScript", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "web-plugins-test-"));
  const outside = mkdtempSync(join(tmpdir(), "web-plugins-outside-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const extDir = join(dir, "my-ext");
  const webDir = join(extDir, "web");
  mkdirSync(webDir, { recursive: true });
  const extFile = join(extDir, "extension.ts");
  const cardFile = join(webDir, "card.ts");
  const outsideFile = join(outside, "escape.js");
  writeFileSync(extFile, "export default function() {}\n", "utf8");
  writeFileSync(cardFile, "export default function(card: { el: HTMLElement }): void { card.el.textContent = 'ok'; }\n", "utf8");
  writeFileSync(outsideFile, "export default function() {}\n", "utf8");
  symlinkSync(outsideFile, join(webDir, "symlink-escape.js"));

  const sourceInfo = { path: extFile, origin: "package", baseDir: extDir };
  assert.equal(webCardRoot(sourceInfo), extDir);
  assert.equal(webCardRoot({ path: "builtin:mcp" }), null);
  assert.equal(webCardRoot({ path: "<inline:pi-web-subagent>" }), null);

  // Path traversal & unsupported extensions rejected
  assert.equal(resolveWebCardModule(sourceInfo, "../outside.js"), null);
  assert.equal(resolveWebCardModule(sourceInfo, "/etc/passwd"), null);
  assert.equal(resolveWebCardModule(sourceInfo, "web/card.html"), null);

  const resolved = resolveWebCards(
    new Map([["my_tool", "web/card.ts"], ["unregistered_tool", "web/card.ts"]]),
    [{ name: "my_tool", sourceInfo }],
  );
  assert.equal(resolved.size, 1);

  const loaded = readWebCardModule(resolved.get("my_tool"));
  assert.equal(loaded.ok, true);
  assert.match(loaded.code, /card\.el\.textContent = 'ok'/);
  assert.doesNotMatch(loaded.code, /HTMLElement/);

  // Symlink pointing outside extension root is refused via realpath check
  const symlinkCard = resolveWebCardModule(sourceInfo, "web/symlink-escape.js");
  assert.ok(symlinkCard);
  const denied = readWebCardModule(symlinkCard);
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 404);

  // Remember/recall per workspace cwd
  rememberWebCards(dir, resolved);
  assert.equal(recalledWebCards(dir).has("my_tool"), true);
  rememberWebCards(dir, new Map());
  assert.equal(recalledWebCards(dir).size, 0);
});

test("webCardShellHtml enforces strict no-network CSP and parses frame protocol messages", () => {
  const html = webCardShellHtml({ fill: true });
  assert.match(html, /class="fill"/);
  assert.ok(html.includes(WEB_CARD_SHELL_CSP));
  assert.match(WEB_CARD_SHELL_CSP, /default-src 'none'/);
  assert.match(WEB_CARD_SHELL_CSP, /connect-src 'none'/);

  assert.deepEqual(parseWebCardFrameMessage({ type: "pi-web-card:ready" }), { type: "pi-web-card:ready" });
  assert.deepEqual(parseWebCardFrameMessage({ type: "pi-web-card:resize", height: 123.4 }), { type: "pi-web-card:resize", height: 124 });
  assert.deepEqual(parseWebCardFrameMessage({ type: "pi-web-card:answer", value: { choice: "A" } }), { type: "pi-web-card:answer", value: { choice: "A" } });
  assert.deepEqual(parseWebCardFrameMessage({ type: "pi-web-card:answer", cancelled: true }), { type: "pi-web-card:answer", cancelled: true });
  assert.deepEqual(parseWebCardFrameMessage({ type: "pi-web-card:message", message: { move: 4 } }), { type: "pi-web-card:message", message: { move: 4 } });
  assert.equal(parseWebCardFrameMessage({ type: "unknown" }), null);
  assert.equal(parseToolCardMessage({ tool: "ok_tool", entry: "a\0b.js" }), null);
  assert.equal(parseClaimMessage({ entry: "web/x.js", placement: "invalid" }), null);
});
