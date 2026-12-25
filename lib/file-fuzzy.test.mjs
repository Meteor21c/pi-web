import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./file-fuzzy.ts");
}

test("builds closed plain-path file mentions and quotes paths containing spaces or command prefixes", async () => {
  const { buildAtInsertText, buildAtMentionText, buildFileAtMentionsText, nextAtQuery } = await loadSubject();

  assert.equal(buildAtMentionText("notes/todo.md", false), "notes/todo.md ");
  assert.equal(buildAtMentionText("project files/design brief.md", false), "\"project files/design brief.md\" ");
  assert.equal(buildAtMentionText("!date", false), "./!date ");
  assert.equal(buildAtMentionText("/export", false), "\"/export\" ");
  assert.equal(
    buildFileAtMentionsText(["notes/todo.md", "project files/design brief.md"]),
    "notes/todo.md \"project files/design brief.md\" ",
  );

  // Folder completion drops `@` while keeping drill-down active via nextAtQuery.
  const folderInsert = buildAtInsertText("src/components", true);
  assert.deepEqual(folderInsert, { text: "src/components/", cursorOffset: 15 });
  const active = nextAtQuery(
    { start: 5, query: "src", quoted: false, folder: { before: "open ", inserted: folderInsert.text } },
    "open src/components/Chat",
    24,
  );
  assert.equal(active?.start, 5);
  assert.equal(active?.query, "src/components/Chat");
  assert.equal(nextAtQuery(active, "open src/components/Chat ", 25), null);
});

test("builds line-scoped plain-path file mentions", async () => {
  const { buildFileLineMentionText } = await loadSubject();

  assert.equal(buildFileLineMentionText("src/app.ts", 12, 12), "src/app.ts:12 ");
  assert.equal(buildFileLineMentionText("src/app.ts", 18, 12), "src/app.ts:12-18 ");
  assert.equal(
    buildFileLineMentionText("project files/app.ts", 3, 9),
    "\"project files/app.ts\":3-9 ",
  );
  assert.equal(buildFileLineMentionText("src/app.ts", 0, 0), "src/app.ts:1 ");
});

test("carries the stored original paths alongside image messages without leading @", async () => {
  const { appendImageAttachmentPaths } = await loadSubject();
  const original = "/Users/me/App Support/meteoragent-attachments/image-abc/金丝熊.png";
  const other = "C:\\Users\\me\\meteoragent-attachments\\image-def\\icon.png";
  assert.equal(appendImageAttachmentPaths("Replace the icon", [{ filePath: original }, {}, { filePath: other }]),
    `Replace the icon\n\n"${original}" ${other}`);
  assert.equal(appendImageAttachmentPaths("", [{ filePath: original }]), `"${original}"`);
  assert.equal(appendImageAttachmentPaths("Legacy attachment", [{}]), "Legacy attachment");
});
