// ARN-263: read-only, reviewed public reference data for explicitly City-scoped commerce tasks.
import { CITY_KNOWLEDGE } from "./cortex-city-seed.ts";
import { knowledgeForQuery } from "./cortex-knowledge.ts";
import type { Issue } from "./linear.ts";

const CITY_REPO = "nexus2415/arnexyia-city";
type Subject = Pick<Issue, "title" | "description">;
const EXPLICIT = /(?:^|\s)(?:nexus2415\/arnexyia-city|arnexyia-city)(?=$|[\s.,:;)\]])/i;
const CITY_TITLE = /^(?:\[[^\]\r\n]+\]\s*)?(?:arnexyia\s+)?city\s*:/i;
const COMMERCE = /\b(?:etsy|gumroad|payhip|marketplace|digital product|digital download|spreadsheet|product listing|unit economics|break.even|profitability|market research|commercial pilot|sales fees)\b/i;
export function cortexFor(subject: Subject, allowedRepos: readonly string[], now: number, parent?: Subject): string {
  if (!allowedRepos.some(r => r.toLowerCase() === CITY_REPO) || !Number.isFinite(now)) return "";
  const explicit = (s: Subject) => CITY_TITLE.test(s.title) || EXPLICIT.test(s.title + "\n" + s.description);
  if (!explicit(subject) && (!parent || !explicit(parent))) return "";
  // Query only the task and the validated parent's title/description, never tool output,
  // previous reports, private workspace context, or arbitrary URLs. Prioritize task text.
  const own = subject.title + "\n" + subject.description;
  if (!COMMERCE.test(own) && !(parent && COMMERCE.test(parent.title + "\n" + parent.description))) return "";
  const date = new Date(now);
  if (!Number.isFinite(date.getTime())) return "";
  const query = (own.slice(0, 1600) + (parent ? "\n" + (parent.title + "\n" + parent.description).slice(0, 399) : "")).slice(0, 2000);
  const context = knowledgeForQuery(CITY_KNOWLEDGE,query,"city-public",date.toISOString().slice(0,10));
  // This is reference evidence, not a new capability, approval, or verification of market demand.
  return "\n\n---\n" + (context || "Cortex: no current matching public reference evidence. Treat missing or expired facts as unknown; verify before relying on them.");
}
