import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { clearDraft, getDraft, rekeyDraft, restoreDraftSubmission, setDraft } = await jiti.import("./draft-store.ts");

test("attachment-only drafts survive rekeying and keep independent snapshots", (t) => {
  const previousKey = "attachment-only-new-chat";
  const nextKey = "attachment-only-saved-chat";
  t.after(() => {
    clearDraft(previousKey);
    clearDraft(nextKey);
  });

  const filePaths = ["/project/notes.pdf"];
  setDraft(previousKey, { value: "", images: [], filePaths });
  filePaths.pop();
  const moved = rekeyDraft(previousKey, nextKey);
  assert.deepEqual(moved, { value: "", images: [], filePaths: ["/project/notes.pdf"] });
  assert.equal(getDraft(previousKey), null);
  moved.filePaths.pop();
  assert.deepEqual(getDraft(nextKey)?.filePaths, ["/project/notes.pdf"]);
});

test("restoring an attachment submission keeps existing draft text and dedupes file paths", (t) => {
  const key = "restore-file-attachments";
  t.after(() => clearDraft(key));

  setDraft(key, { value: "New text", images: [], filePaths: ["/project/notes.pdf", "/project/data.csv"] });
  const snapshot = restoreDraftSubmission(key, "", undefined, ["/project/draft.docx", "/project/notes.pdf"]);
  assert.deepEqual(snapshot, {
    value: "New text",
    images: [],
    filePaths: ["/project/draft.docx", "/project/notes.pdf", "/project/data.csv"],
  });
  assert.deepEqual(getDraft(key), snapshot);
});
