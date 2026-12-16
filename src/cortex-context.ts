// ARN-263: read-only, reviewed public reference data for explicitly City-scoped commerce tasks.
import { CITY_KNOWLEDGE } from "./cortex-city-seed.ts";
import { knowledgeForQuery } from "./cortex-knowledge.ts";
import type { Issue } from "./linear.ts";

const CITY_REPO = "nexus2415/arnexyia-city";
type Subject = Pick<Issue, "title" | "description">;
const EXPLICIT = /(?:^|\s)(?:nexus2415\/arnexyia-city|arnexyia-city)(?=$|[\s.,:;)\]])/i;
const CITY_TITLE = /^(?:\[[^\]\r\n]+\]\s*)?(?:arnexyia\s+)?city\s*:/i;
const COMMERCE = /\b(?:etsy|gumroad|payhip|marketplace|digital product|digital download|spreadsheet|product listing|unit economics|break.even|profitability|market research|commercial pilot|sales fees)\b/i;
export function cortexFor(subject: Subject, allowedRepos: readonly string[], now: number, parent?: Subject, objective?: Subject): string {
  if (!allowedRepos.some(r => r.toLowerCase() === CITY_REPO) || !Number.isFinite(now)) return "";
  const explicit = (s: Subject) => CITY_TITLE.test(s.title) || EXPLICIT.test(s.title + "\n" + s.description);
  const lineage = [subject, ...(parent ? [parent] : []), ...(objective ? [objective] : [])];
  if (!lineage.some(explicit)) return "";
  // Only current task text and its validated lineage; never tools, reports or private workspace memory.
  const textOf = (s: Subject) => s.title + "\n" + s.description;
  if (!lineage.some(s => COMMERCE.test(textOf(s)))) return "";
  const date = new Date(now);
  if (!Number.isFinite(date.getTime())) return "";
  // Reserve a query share for the root so long worker descriptions cannot crowd out the original objective.
  const query = lineage.map((s,i) => textOf(s).slice(0, lineage.length === 3 ? (i === 0 ? 1000 : 499) :
    lineage.length === 2 ? (i === 0 ? 1400 : 599) : 2000)).join("\n");
  const context = knowledgeForQuery(CITY_KNOWLEDGE,query,"city-public",date.toISOString().slice(0,10));
  // Reference evidence, not a new capability, approval, or verification of demand.
  return "\n\n---\n" + (context || "Cortex: no current matching public reference evidence. Treat missing or expired facts as unknown; verify before relying on them.");
}
