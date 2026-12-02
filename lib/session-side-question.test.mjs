import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { groupSideQuestions, readSideQuestionMeta, readSideQuestionApproval,
  SESSION_SIDE_QUESTION_TYPE, SIDE_QUESTION_APPROVAL_TYPE } = await createJiti(import.meta.url).import("./session-side-question.ts");

test("persisted side-question records belong to one session even when SDK forks copy history", () => {
  const entries = [{ type: "custom", customType: SESSION_SIDE_QUESTION_TYPE, data: {
    sessionId: "side", parentSessionId: "main", approvalPolicy: "full",
  } }, { type: "custom", customType: SIDE_QUESTION_APPROVAL_TYPE, data: { sessionId: "main", approvalPolicy: "ask" } }];
  assert.deepEqual(readSideQuestionMeta(entries, "side"), { parentSessionId: "main", approvalPolicy: "full" });
  assert.equal(readSideQuestionMeta(entries, "ordinary-fork"), undefined);
  assert.equal(readSideQuestionApproval(entries, "main"), "ask");
  assert.equal(readSideQuestionApproval(entries, "side"), undefined);
});

test("sidebar groups side questions under visible parents without mistaking ordinary forks or dropping orphans", () => {
  const info = [
    { id: "main" },
    { id: "side", relation: { kind: "side-question", parentSessionId: "main" } },
    { id: "ordinary", relation: { kind: "fork", originSessionId: "main" } },
    { id: "legacy", relation: { kind: "fork", originSessionId: "main" } },
    { id: "orphan", relation: { kind: "side-question", parentSessionId: "deleted" } },
    { id: "cycle-a", relation: { kind: "side-question", parentSessionId: "cycle-b" } },
    { id: "cycle-b", relation: { kind: "side-question", parentSessionId: "cycle-a" } },
  ];
  const { children, nestedIds } = groupSideQuestions(info, new Set(["legacy"]));
  assert.deepEqual(children.get("main").map(({ id }) => id), ["side", "legacy"]);
  assert.deepEqual([...nestedIds], ["side", "legacy"]);
});
