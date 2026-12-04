// City self-merge (ARN-232). The owner's decision, 2026-12-04 ("Agreed" to the split-merge rule): the engine may merge
// pull requests in Nexus2415/arnexyia-city ONLY, and only after the checks pass and the Inspector's verdict is PASS.
// Every other repository, Nexus2415/ai-command-post above all, stays the owner's click: Command Post holds the caps, the
// Stop switch, the safety rules and the keys, and Nexia must never be able to change what restrains Nexia.
//
// How the wall is built, so no agent can talk its way past it:
// - The one repository is this constant, written here. It is not a variable, setting, task text or model output, and
//   this file is on the PROTECTED list (src/tools.ts), so an agent's pull request can't change it. A person changes it
//   only through a pull request the owner merges, and test/self-merge.test.ts fails if the list grows by even one name.
// - No agent holds a merge tool. The engine itself merges, in code, after a review task whose signed link
//   (src/review-loop.ts) names the pull request ends with "Verdict: PASS" from the Inspector. The final checks are in
//   tools.ts selfMergeCityPullRequest: fresh facts from GitHub, at the exact head the Inspector read.
// - ACP_CITY_SELF_MERGE=false switches it off. A setting can only turn this off; nothing turns it on for another repo.

/** The ONLY repository the engine may merge into. Exact name, compared exactly. Never add to it. */
export const SELF_MERGE_REPO = "Nexus2415/arnexyia-city";

/** True only for exactly SELF_MERGE_REPO. Any other spelling, case or repository is false. */
export function maySelfMerge(repo: unknown): boolean {
  return typeof repo === "string" && repo === SELF_MERGE_REPO;
}
