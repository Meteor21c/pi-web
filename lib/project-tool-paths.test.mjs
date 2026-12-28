import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const {
  allowsProjectToolPath,
  collectSkillReadRoots,
  collectTempToolArtifactReadRoots,
} = await createJiti(import.meta.url).import("./project-tool-paths.ts");

test("allows read-only access to loaded skill files and companion docs while blocking writes and escapes", async () => {
  const root = await mkdtemp(join(tmpdir(), "magent-tool-paths-"));
  try {
    const projectDir = join(root, "project");
    const skillDir = join(root, "agent", "npm", "node_modules", "pi-docparser", "skills", "parse-document");
    const skillFile = join(skillDir, "SKILL.md");
    const skillRef = join(skillDir, "references", "usage.md");
    const looseSkillsDir = join(root, "agent", "skills");
    const looseSkill = join(looseSkillsDir, "single.md");
    const siblingLoose = join(looseSkillsDir, "other.md");
    const outsideSecret = join(root, "secret.txt");
    const escapeLink = join(skillDir, "escape.md");

    await mkdir(projectDir, { recursive: true });
    await mkdir(join(skillDir, "references"), { recursive: true });
    await mkdir(looseSkillsDir, { recursive: true });
    await writeFile(skillFile, "# Parse document");
    await writeFile(skillRef, "# Usage");
    await writeFile(looseSkill, "# Single");
    await writeFile(siblingLoose, "# Other");
    await writeFile(outsideSecret, "top-secret");
    await symlink(outsideSecret, escapeLink);

    const readOnlyRoots = collectSkillReadRoots([
      { filePath: skillFile, baseDir: skillDir },
      { filePath: looseSkill, baseDir: looseSkillsDir },
    ]);

    assert.equal(allowsProjectToolPath("read", { path: skillFile }, projectDir, [projectDir], { readOnlyRoots }), true);
    assert.equal(allowsProjectToolPath("read", { path: skillRef }, projectDir, [projectDir], { readOnlyRoots }), true);
    assert.equal(allowsProjectToolPath("read", { path: looseSkill }, projectDir, [projectDir], { readOnlyRoots }), true);
    // Sibling file next to a loose skill is NOT exposed.
    assert.equal(allowsProjectToolPath("read", { path: siblingLoose }, projectDir, [projectDir], { readOnlyRoots }), false);
    // Symlink escaping the skill directory is rejected by realpath containment.
    assert.equal(allowsProjectToolPath("read", { path: escapeLink }, projectDir, [projectDir], { readOnlyRoots }), false);
    // Arbitrary outside file stays blocked.
    assert.equal(allowsProjectToolPath("read", { path: outsideSecret }, projectDir, [projectDir], { readOnlyRoots }), false);
    // Mutating or directory-browsing tools are never granted access to skill dirs.
    for (const tool of ["write", "edit", "ls", "find", "grep"]) {
      assert.equal(allowsProjectToolPath(tool, { path: skillFile }, projectDir, [projectDir], { readOnlyRoots }), false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("collects and allows read-only temp tool artifacts while rejecting non-temp paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "magent-temp-artifacts-"));
  const fakeTemp = join(root, "tmp");
  const outside = join(root, "outside");
  const projectDir = join(root, "project");
  try {
    const parseDir = join(fakeTemp, "pi-document-parse-123");
    const parsedTxt = join(parseDir, "parsed.txt");
    const outsideFile = join(outside, "private.txt");
    await mkdir(parseDir, { recursive: true });
    await mkdir(outside, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(parsedTxt, "parsed thesis text");
    await writeFile(outsideFile, "private");

    const artifactRoots = collectTempToolArtifactReadRoots({
      outputDir: parseDir,
      outputPath: parsedTxt,
      filePath: outsideFile,
    }, fakeTemp);

    assert.equal(artifactRoots.includes(parsedTxt), true);
    assert.equal(artifactRoots.includes(parseDir), true);
    assert.equal(artifactRoots.includes(outsideFile), false);

    assert.equal(allowsProjectToolPath("read", { path: parsedTxt }, projectDir, [projectDir], { readOnlyRoots: artifactRoots }), true);
    assert.equal(allowsProjectToolPath("write", { path: parsedTxt }, projectDir, [projectDir], { readOnlyRoots: artifactRoots }), false);
    assert.equal(allowsProjectToolPath("read", { path: outsideFile }, projectDir, [projectDir], { readOnlyRoots: artifactRoots }), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("path security normalizes Windows extended-length \\\\?\\ drive prefixes", async () => {
  const { isPathWithinRoots } = await createJiti(import.meta.url).import("./path-security.ts");
  assert.equal(
    isPathWithinRoots("\\\\?\\E:\\毕业论文\\访谈.docx", new Set(["E:\\毕业论文"])),
    true,
  );
  assert.equal(
    isPathWithinRoots("e:/毕业论文/访谈.docx", new Set(["\\\\?\\E:\\毕业论文"])),
    true,
  );
  assert.equal(
    isPathWithinRoots("\\\\?\\D:\\other\\secret.docx", new Set(["E:\\毕业论文"])),
    false,
  );
});
