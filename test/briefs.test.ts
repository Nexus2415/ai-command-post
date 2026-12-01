// Standing briefs (src/briefs.ts): every task that names a repo gets that repo's CLAUDE.md in front of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { briefsFor, MAX_BRIEF_CHARS, reposNamed } from "../src/briefs.ts";
import { prPath } from "../src/tools.ts";

const REPOS = ["Nexus2415/ai-command-post", "Nexus2415/arnexyia-city"];

test("a task names a repo by full name, short name or the owner's plain name", () => {
  assert.deepEqual(reposNamed("[Goal] City home page shows the four sections", REPOS), ["Nexus2415/arnexyia-city"]);
  assert.deepEqual(reposNamed("fix Nexus2415/arnexyia-city tests", REPOS), ["Nexus2415/arnexyia-city"]);
  assert.deepEqual(reposNamed("Command Post sign-in is slow", REPOS), ["Nexus2415/ai-command-post"]);
  assert.deepEqual(reposNamed("Write a Word document about pricing", REPOS), [], "no repo named: no brief");
  assert.deepEqual(reposNamed("arnexyia-city", []), [], "only allowed repos");
});

test("the brief is added for each named repo, cut when long, and left out when it can't be read", async () => {
  const read = async (repo: string) => (repo.endsWith("arnexyia-city") ? "# City charter\nCity is headquarters." : null);
  const block = await briefsFor("City page", REPOS, read);
  assert.match(block, /Standing brief from the owner/);
  assert.match(block, /### Nexus2415\/arnexyia-city \(CLAUDE\.md\)\n# City charter/);
  assert.equal(await briefsFor("Command Post page", REPOS, read), "", "unreadable brief is left out");
  assert.equal(await briefsFor("City page", REPOS, async () => { throw new Error("403"); }), "", "a failing read never breaks the task");
  assert.equal(await briefsFor("City page", REPOS, undefined), "");
  const long = await briefsFor("City", REPOS, async () => "x".repeat(MAX_BRIEF_CHARS + 50));
  assert.match(long, /\[cut\]$/);
});

test("agents can't rewrite a brief or the code that reads it", () => {
  assert.throws(() => prPath("CLAUDE.md"), /protected/);
  assert.throws(() => prPath("src/briefs.ts"), /protected/);
});
