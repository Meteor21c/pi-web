import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const page = await read("../app/page.tsx");
const notice = await read("./WebMaintenanceNotice.tsx");

test("branded Web shows the notice before authentication and outside session navigation", () => {
  assert.match(page, /await connection\(\);[\s\S]*NEXT_PUBLIC_AUTH_GATE === "1" && !process.env.METEORAGENT_DESKTOP_PLATFORM/);
  assert.match(page, /<I18nProvider>\s*\{showNotice && <WebMaintenanceNotice \/>\}\s*<AuthGate>/);
  assert.match(notice, /dialog\.showModal\(\);[\s\S]*?\}, \[\]\);/);
  assert.doesNotMatch(notice, /localStorage|sessionStorage|document\.cookie/);
  assert.match(notice, /onClick=\{\(\) => ref.current\?\.close\(\)\}/);
  assert.match(notice, /https:\/\/dl\.meteor21c\.fun\/#desktop-download-title/);
});

test("the backup guidance is available in every supported language", async () => {
  const keys = Array.from(notice.matchAll(/t\("(webNotice\.\w+)"/g), match => match[1]);
  assert.ok(keys.includes("webNotice.backup") && keys.includes("webNotice.export"));
  for (const locale of ["zh-CN", "zh-TW", "en"]) {
    const messages = await read(`../lib/i18n/messages/${locale}.ts`);
    for (const key of keys) assert.ok(messages.includes(`"${key}": "`), `${locale} is missing ${key}`);
  }
  assert.ok(notice.includes(String.raw`%USERPROFILE%\.pi\agent\sessions`));
  assert.ok(notice.includes("~/.pi/agent/sessions"));
});
