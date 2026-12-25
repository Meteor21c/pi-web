import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const {
  deleteMcpServer,
  listMcpConfiguration,
  parseMcpImportInput,
  patchMcpServer,
  readCodemodeSettings,
  readRawMcpServerConfig,
  redactMcpServerConfig,
  saveCodemodeSettings,
  upsertMcpServer,
} = await createJiti(import.meta.url).import("./mcp-config.ts");

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "mcp-config-test-"));
}

describe("parseMcpImportInput", () => {
  it("parses mcpServers JSON blocks", () => {
    const parsed = parseMcpImportInput(JSON.stringify({
      mcpServers: {
        filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] },
        docs: { url: "https://docs.example.com/mcp" },
      },
    }));
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].name, "filesystem");
    assert.equal(parsed[0].config.command, "npx");
    assert.equal(parsed[1].name, "docs");
    assert.equal(parsed[1].config.url, "https://docs.example.com/mcp");
  });

  it("parses pi/claude mcp add CLI commands with env, headers, and --", () => {
    const stdio = parseMcpImportInput('claude mcp add linear -e API_KEY=secret123 -- npx -y @linear/mcp');
    assert.equal(stdio.length, 1);
    assert.equal(stdio[0].name, "linear");
    assert.equal(stdio[0].config.command, "npx");
    assert.deepEqual(stdio[0].config.args, ["-y", "@linear/mcp"]);
    assert.deepEqual(stdio[0].config.env, { API_KEY: "secret123" });

    const http = parseMcpImportInput('pi mcp add sentry --exposure deferred -H "Authorization: Bearer tok" https://mcp.sentry.dev/mcp');
    assert.equal(http.length, 1);
    assert.equal(http[0].name, "sentry");
    assert.equal(http[0].config.url, "https://mcp.sentry.dev/mcp");
    assert.equal(http[0].config.exposure, "deferred");
    assert.deepEqual(http[0].config.headers, { Authorization: "Bearer tok" });
  });

  it("parses bare URLs and npx commands", () => {
    const byUrl = parseMcpImportInput("https://api.github.com/mcp");
    assert.equal(byUrl[0].name, "api");
    assert.equal(byUrl[0].config.url, "https://api.github.com/mcp");

    const byCmd = parseMcpImportInput("TOKEN=abc npx -y @modelcontextprotocol/server-memory");
    assert.equal(byCmd[0].name, "memory");
    assert.equal(byCmd[0].config.command, "npx");
    assert.deepEqual(byCmd[0].config.env, { TOKEN: "abc" });
  });
});

describe("MCP config CRUD, secret redaction, and scoping", () => {
  it("redacts secret env/header keys while preserving env references and existing secrets on update", () => {
    const redacted = redactMcpServerConfig({
      command: "node",
      args: ["srv.js"],
      env: { API_TOKEN: "super-secret", PUBLIC_URL: "https://example.com", REF_KEY: "$MY_KEY" },
      headers: { Authorization: "Bearer xyz", "X-Client": "web" },
    });
    assert.equal(redacted.env.API_TOKEN, "••••••••");
    assert.equal(redacted.env.PUBLIC_URL, "https://example.com");
    assert.equal(redacted.env.REF_KEY, "$MY_KEY");
    assert.equal(redacted.headers.Authorization, "••••••••");
    assert.equal(redacted.headers["X-Client"], "web");

    const agentDir = makeTempDir();
    try {
      upsertMcpServer("demo", {
        command: "node",
        args: ["srv.js"],
        env: { API_TOKEN: "real-secret-value", MODE: "prod" },
      }, "global", { agentDir });

      // Saving back the redacted config keeps the real secret on disk.
      upsertMcpServer("demo", {
        command: "node",
        args: ["srv.js", "--fast"],
        env: { API_TOKEN: "••••••••", MODE: "prod" },
      }, "global", { agentDir });

      const raw = readRawMcpServerConfig("demo", "global", { agentDir });
      assert.equal(raw?.env?.API_TOKEN, "real-secret-value");
      assert.deepEqual(raw?.args, ["srv.js", "--fast"]);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("rejects auth in project .pi/mcp.json and supports project overrides of global servers", () => {
    const agentDir = makeTempDir();
    const projectDir = makeTempDir();
    try {
      assert.throws(() => {
        upsertMcpServer("remote", {
          url: "https://example.com/mcp",
          auth: { type: "oauth" },
        }, "project", { agentDir, cwd: projectDir });
      }, /cannot set "auth"/i);

      upsertMcpServer("shared", { command: "node", args: ["mcp.js"] }, "global", { agentDir });
      patchMcpServer("shared", "global", { enabled: false, projectOverride: true }, { agentDir, cwd: projectDir });

      const listed = listMcpConfiguration({ agentDir, cwd: projectDir });
      assert.equal(listed.servers.length, 1);
      assert.equal(listed.servers[0].scope, "global");
      assert.equal(listed.servers[0].enabled, true);
      assert.equal(listed.servers[0].hasProjectOverride, true);
      assert.equal(listed.servers[0].projectEnabled, false);

      const removed = deleteMcpServer("shared", "global", { agentDir });
      assert.equal(removed?.name, "shared");
      assert.equal(readRawMcpServerConfig("shared", "global", { agentDir }), null);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("reads and persists Code Mode settings in agent settings.json", () => {
    const agentDir = makeTempDir();
    try {
      assert.deepEqual(readCodemodeSettings(agentDir), { mode: "auto", inlineBudget: 0 });
      saveCodemodeSettings({ mode: "only", inlineBudget: 4000 }, agentDir);
      assert.deepEqual(readCodemodeSettings(agentDir), { mode: "only", inlineBudget: 4000 });
      saveCodemodeSettings({ mode: "off", inlineBudget: 0 }, agentDir);
      assert.deepEqual(readCodemodeSettings(agentDir), { mode: "off", inlineBudget: 0 });
      saveCodemodeSettings({ mode: "auto", inlineBudget: 0 }, agentDir);
      assert.deepEqual(readCodemodeSettings(agentDir), { mode: "auto", inlineBudget: 0 });
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
