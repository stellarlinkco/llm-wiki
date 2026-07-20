import {
  test,
  assert,
  readFile,
  writeFile,
  readdir,
  join,
  tempRoot,
  createKnowledgeBase,
  revisionSearch,
} from "./helpers.js";

test("batch ingest records malformed file in ChangeSet.failed while valid files succeed", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const validSource = join(sourceRoot, "valid.md");
  const brokenSource = join(sourceRoot, "broken.json");
  await writeFile(validSource, "# Valid\n\nBatch ingest success body.\n", "utf8");
  await writeFile(brokenSource, '{"owner": "growth"', "utf8");

  const kb = await createKnowledgeBase({ root });
  const changeSet = await kb.ingestMany({ paths: [validSource, brokenSource] });

  assert.equal(changeSet.operation, "ingest");
  assert.equal(changeSet.created.length, 1);
  assert.equal(changeSet.created[0], "sources/valid.md");
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].path, brokenSource);
  assert.equal(changeSet.failed[0].code, "PARSE_FAILED");

  const sourcesOnDisk = await readdir(join(root, "sources"));
  assert.deepEqual(sourcesOnDisk, ["valid.md"]);
});

test("ingestMany warns on empty paths array", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  const changeSet = await kb.ingestMany({ paths: [] });

  assert.deepEqual(changeSet.created, []);
  assert.deepEqual(changeSet.failed, []);
  assert.equal(changeSet.warnings.length, 1);
  assert.equal(changeSet.warnings[0].code, "empty_paths");
});

test("ingestMany reindexes once after a multi-file batch", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const first = join(sourceRoot, "one.md");
  const second = join(sourceRoot, "two.md");
  await writeFile(first, "# One\n\nFirst batch source.\n", "utf8");
  await writeFile(second, "# Two\n\nSecond batch source.\n", "utf8");
  const search = revisionSearch();

  const kb = await createKnowledgeBase({ root, search });
  const changeSet = await kb.ingestMany({ paths: [first, second] });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.created.sort(), ["sources/one.md", "sources/two.md"]);
  assert.equal(search.publications.length, 2);
});

test("ingestMany unions review-required paths when multiple changed sources share a dependent", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const first = join(sourceRoot, "review-one.md");
  const second = join(sourceRoot, "review-two.md");
  await writeFile(first, "# One\n\nFirst version.\n", "utf8");
  await writeFile(second, "# Two\n\nFirst version.\n", "utf8");
  const kb = await createKnowledgeBase({ root });
  const initial = await kb.ingestMany({ paths: [first, second] });
  await kb.writeConcept({
    path: "concepts/shared.md",
    title: "Shared",
    body: "Derived from both sources.",
    sourcePaths: initial.created,
  });
  await writeFile(first, "# One\n\nSecond version.\n", "utf8");
  await writeFile(second, "# Two\n\nSecond version.\n", "utf8");

  const changed = await kb.ingestMany({ paths: [first, second] });

  assert.deepEqual(changed.reviewRequired, ["concepts/shared.md"]);
  const shared = await readFile(join(root, "concepts", "shared.md"), "utf8");
  assert.match(shared, /^review_required_source_paths: \[sources\/review-one\.md, sources\/review-two\.md\]$/m);
});

test("ingestMany skips an unchanged batch without log or index churn", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const first = join(sourceRoot, "stable-one.md");
  const second = join(sourceRoot, "stable-two.md");
  await writeFile(first, "# Stable One\n\nFirst stable batch source.\n", "utf8");
  await writeFile(second, "# Stable Two\n\nSecond stable batch source.\n", "utf8");
  const search = revisionSearch();
  const kb = await createKnowledgeBase({ root, search });
  const initial = await kb.ingestMany({ paths: [first, second] });
  const sourceBytes = await Promise.all(initial.created.map(async (path) => await readFile(join(root, path), "utf8")));
  const logBefore = await readFile(join(root, "log.md"), "utf8");
  const indexCallsBefore = search.publications.length;

  const secondPass = await kb.ingestMany({ paths: [first, second] });

  assert.deepEqual(secondPass.created, []);
  assert.deepEqual(secondPass.updated, []);
  assert.deepEqual(secondPass.skipped.sort(), ["sources/stable-one.md", "sources/stable-two.md"]);
  assert.deepEqual(
    await Promise.all(initial.created.map(async (path) => await readFile(join(root, path), "utf8"))),
    sourceBytes,
  );
  assert.equal(await readFile(join(root, "log.md"), "utf8"), logBefore);
  assert.equal(search.publications.length, indexCallsBefore);
});

test("ingestMany allocates distinct paths for same-basename sources in one batch", async () => {
  const root = await tempRoot();
  const firstRoot = await tempRoot();
  const secondRoot = await tempRoot();
  const first = join(firstRoot, "home.md");
  const second = join(secondRoot, "home.md");
  await writeFile(first, "# First Home\n\nFirst independent source.", "utf8");
  await writeFile(second, "# Second Home\n\nSecond independent source.", "utf8");
  const kb = await createKnowledgeBase({ root });

  const changeSet = await kb.ingestMany({ paths: [first, second] });

  assert.equal(changeSet.created.length, 2);
  assert.equal(new Set(changeSet.created).size, 2);
  assert.ok(changeSet.created.includes("sources/home.md"));
  assert.ok(changeSet.warnings.some((warning) => warning.code === "source_output_collision"));
  assert.deepEqual((await kb.listSources()).map((source) => source.frontmatter.title).sort(), [
    "First Home",
    "Second Home",
  ]);
});

test("ingestMany deduplicates repeated paths", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "once.md");
  await writeFile(source, "# Once\n\nSingle batch source.\n", "utf8");
  const search = revisionSearch();

  const kb = await createKnowledgeBase({ root, search });
  const changeSet = await kb.ingestMany({ paths: [source, source] });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.created, ["sources/once.md"]);
  assert.equal(search.publications.length, 2);
});
