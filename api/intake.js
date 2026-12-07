import { createHash } from "node:crypto";
import { createSupabaseStore, workspaceConfigured, isId } from "./_lib/workspace-store.js";
import { workspaceMarker, workspaceLinkKeys } from "./_lib/workspace-work.js";
import { hasSitePassword, isSameOrigin } from "./_lib/site-auth.js";
import { MAX_GOAL_IMAGES, MAX_IMAGE_BASE64, readGoalImages, uploadGoalImages } from "./_lib/goal-images.js";

// Owner command/question intake. Scope is fixed here, never taken from the browser.
const LINEAR = "https://api.linear.app/graphql";
export const TEAM_ID = "faa75915-076f-479a-a3fb-92af2369e6c3"; // ARN
export const PROJECT_ID = "e8cf8cda-3347-4310-aea5-e6b7c7b95b4f"; // Arnexyia Launch Operations
export const COMMAND_MARKER = "Command issued from AI Command Post"; // must match src/orchestrator.ts
export const MAX_TEXT = 4000;
const MAX_BODY = 8192;
// A goal may carry up to two shrunk pictures (ARN-164); only then is a larger body accepted.
const MAX_BODY_WITH_IMAGES = MAX_BODY + MAX_GOAL_IMAGES * (MAX_IMAGE_BASE64 + 200);
const LEADS = { gemini: "Gemini", claude: "Claude", chatgpt: "ChatGPT", perplexity: "Perplexity" };
// Owner suspension (ARN-43, 2026-10-09; ARN-115). Must match SUSPENDED_AGENTS in src/config.ts (a test checks).
// A suspended lead is refused even when ACP_DEFAULT_LEAD and ACP_INTAKE_ALLOWED_LEADS both name it.
export const SUSPENDED_LEADS = Object.freeze(["gemini"]);
const KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;

const error = (status, message) => ({ status, body: { error: message } });

// Deterministic issue UUID from the idempotency key: Linear rejects a second create with the same id,
// so a retried submit can't create a duplicate even across function instances.
export function issueIdFor(key) {
  const h = createHash("sha256").update("acp-intake:" + key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Commands need an explicitly authorized lead (ARN-76). The lead is ACP_DEFAULT_LEAD and must also be listed in
 * ACP_INTAKE_ALLOWED_LEADS (comma-separated). Missing, unknown or unlisted leads refuse the command: no default
 * lead, no reroute to another AI. A suspended lead is refused whatever the environment says (ARN-115).
 * Questions never need a lead.
 */
export function commandLead(env) {
  const lead = String(env.ACP_DEFAULT_LEAD || "").trim().toLowerCase();
  const allowed = String(env.ACP_INTAKE_ALLOWED_LEADS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  if (SUSPENDED_LEADS.includes(lead)) return null;
  return Object.hasOwn(LEADS, lead) && allowed.includes(lead) ? lead : null;
}

// The planner's limits, written into every goal filed from the site. The engine also enforces its own caps in code
// (ACP_GOAL_MAX_TASKS / ACP_GOAL_MAX_RUNS, the budget and the Stop switch); these keep the plan small and reviewable.
export const GOAL_LIMITS = Object.freeze([
  "Plan the fewest steps that reach the outcome, at most 3. Each step is one task for one agent, named in [brackets] at the start of its title (for example [Engineer] or [Inspector]).",
  "Code changes are one small draft pull request per step, with passing checks. A code step is followed by an [Inspector] step that reads the pull request and its test results.",
  "Never merge, deploy, spend money, send email or messages outside the business, change settings, secrets or databases, or use customer data. Those wait for the owner.",
  "If the outcome is unclear or needs the owner's decision, stop and ask in a comment instead of guessing.",
]);

export const INTENTS = Object.freeze(["command", "goal", "objective", "question"]);

// The limits written into every objective filed from the site. The engine enforces its own caps in code
// (ACP_OBJECTIVE_MAX_GOALS, each goal's caps, the budget and the Stop switch); see src/objectives.ts.
export const OBJECTIVE_LIMITS = Object.freeze([
  "Work this as a series of goals, one at a time. Each goal is one milestone of at most 3 small steps, and builds on what the owner has merged.",
  ...GOAL_LIMITS.slice(1),
]);

// Neither intent may smuggle the engine marker: only the server adds it, and only for commands.
const neutralize = t => t.replaceAll(COMMAND_MARKER, "[command marker removed]");

export function buildIssue(intent, text, lead, at, imageLinks = []) {
  const clean = neutralize(text);
  const first = clean.split("\n")[0].slice(0, 120);
  const stamp = `- Submitted: ${at}\n- Channel: ACP owner console (site password verified; this is not proof of who typed it)`;
  if (intent === "question") {
    return {
      title: `[Question] ${first}`,
      description: `**Owner question (read-only)**\n\n${stamp}\n- Intent: question. Answer in comments only; this is not authority to run tools, open PRs or change anything.\n\n## Question\n\n${clean}`,
    };
  }
  if (!Object.hasOwn(LEADS, lead) || SUSPENDED_LEADS.includes(lead)) throw new Error("Command lead is not authorized.");
  const name = LEADS[lead];
  if (intent === "objective") {
    // An objective is turned into one goal after another by the engine (src/objectives.ts), which recognizes it by the
    // [Objective] title alone. Same rules as a goal: the owner writes the aim, the server fixes the limits.
    const aim = first.replace(/^\s*(\[[^\]]{0,40}\]\s*)+/, "").trim() || "Untitled objective";
    return {
      title: `[Objective] ${aim}`,
      description: `**Objective set from AI Command Post**\n\n- Lead AI: ${name}\n${stamp}\n- Intent: objective\n\n## Objective\n\n${clean}${imageLinks.length ? `\n\n## Reference pictures from the owner\n\n${imageLinks.join("\n")}` : ""}\n\n## Limits (set by the server)\n\n${OBJECTIVE_LIMITS.map(l => `- ${l}`).join("\n")}`,
    };
  }
  if (intent === "goal") {
    // A goal is worked step by step by the planner (src/goals.ts), which recognizes it by the [Goal] title alone.
    // The owner only writes the outcome; the limits below are fixed here so a goal can't be worded past them.
    // Any bracket prefix the owner typed ("[Goal] ...", "[Engineer] ...") is dropped so the title stays one goal.
    const outcome = first.replace(/^\s*(\[[^\]]{0,40}\]\s*)+/, "").trim() || "Untitled goal";
    return {
      title: `[Goal] ${outcome}`,
      description: `**Goal set from AI Command Post**\n\n- Lead AI: ${name}\n${stamp}\n- Intent: goal\n\n## Outcome\n\n${clean}${imageLinks.length ? `\n\n## Reference pictures from the owner\n\n${imageLinks.join("\n")}` : ""}\n\n## Limits (set by the server)\n\n${GOAL_LIMITS.map(l => `- ${l}`).join("\n")}`,
    };
  }
  return {
    title: `[${name}] ${first}`,
    description: `**${COMMAND_MARKER}**\n\n- Lead AI: ${name}\n${stamp}\n- Intent: command\n\n## Command\n\n${clean}\n\n## Rules\n\n- The lead breaks this into sub-issues and assigns each to an AI by putting its name in [brackets] at the start of the title.\n- No merges to main, purchases, credential changes or customer-facing actions without owner approval.\n- Record evidence and handoff notes as comments on this issue.`,
  };
}

async function gql(env, f, query, variables) {
  const r = await f(LINEAR, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: String(env.LINEAR_API_KEY).trim().replace(/^Bearer\s+/i, "") },
    body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20_000),
  });
  const payload = await r.json().catch(() => ({}));
  return { ok: r.ok && !payload.errors && payload.data, data: payload.data, errors: payload.errors || [] };
}

const CREATE = `mutation Intake($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }`;
const FIND = `query IntakeFind($id: String!) { issue(id: $id) { id identifier url team { id } project { id } } }`;

// No model call, tool run or Eve execution happens here: this only files a Linear issue.
// Only emitted before any Linear issue creation attempt; does not prove an earlier request did not create an issue.
const rejected = (status, message) => ({ status, body: { error: message, issueCreateAttempted: false } });
export async function handle(req, env, f = fetch, now = () => new Date()) {
  if (!env.ACP_SITE_PASSWORD || !env.LINEAR_API_KEY) return rejected(503, "Intake is not configured.");
  if (req.method !== "POST") return rejected(405, "POST only.");
  if (!hasSitePassword(req, env)) return rejected(401, "Authentication required.");
  if (!isSameOrigin(req)) return rejected(403, "Cross-site requests are not allowed.");
  let body;
  try {
    if (typeof req.body === "string" && Buffer.byteLength(req.body) > (req.body.includes('"images"') ? MAX_BODY_WITH_IMAGES : MAX_BODY)) return rejected(413, "Request too large.");
    body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  } catch { return rejected(400, "Invalid JSON."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return rejected(400, "Invalid request.");
  const size = Buffer.byteLength(JSON.stringify(body));
  if (size > (Object.hasOwn(body, "images") ? MAX_BODY_WITH_IMAGES : MAX_BODY)) return rejected(413, "Request too large.");
  if (["team", "teamId", "project", "projectId", "title", "description", "lead"].some(k => Object.hasOwn(body, k))) {
    return rejected(400, "Scope and formatting are fixed by the server.");
  }
  const { intent, text, idempotencyKey } = body;
  if (!INTENTS.includes(intent)) return rejected(400, "intent must be command, goal, objective or question.");
  if (Object.hasOwn(body, "images") && intent !== "goal" && intent !== "objective") return rejected(400, "Pictures can only be added to a goal or an objective.");
  const pictures = readGoalImages(body.images);
  if (pictures.error) return rejected(400, pictures.error);
  if (typeof text !== "string" || !text.trim()) return rejected(400, "Text is required.");
  if (text.length > MAX_TEXT) return rejected(413, `Text is limited to ${MAX_TEXT} characters.`);
  if (typeof idempotencyKey !== "string" || !KEY_RE.test(idempotencyKey)) return rejected(400, "idempotencyKey is required (16-64 letters, digits, - or _).");

  const lead = intent === "question" ? null : commandLead(env);
  if (intent !== "question" && !lead) {
    return rejected(503, "Commands and goals are paused: no AI lead is authorized for new work. Nothing was filed. Questions still work.");
  }
  const id = issueIdFor(idempotencyKey);
  // A workspace link is a display association only; the Linear team/project and lead remain server-fixed.
  let link = "";
  if (Object.hasOwn(body, "workspaceProjectId")) {
    if (intent !== "objective" || !isId(body.workspaceProjectId)) return rejected(400, "Invalid workspace objective.");
    if (!workspaceConfigured(env)) return rejected(503, "Workspace connection is unavailable.");
    const key=workspaceLinkKeys(env).current;
    if(!key)return rejected(503,"Project work signing is unavailable; nothing was filed.");
    try {
      const store = createSupabaseStore(env,f);
      const project = await store.getProject(body.workspaceProjectId.toLowerCase());
      if (!project || project.id !== body.workspaceProjectId.toLowerCase()) return rejected(404, "Workspace project not found.");
      const control = await store.getControl();
      if (control?.stopped !== false) return rejected(409, "Work is stopped or its control state is unknown. Nothing was filed.");
      link = workspaceMarker(key,id,project.id) + "\n";
    } catch { return rejected(502, "Workspace project could not be verified; nothing was filed."); }
  }
  // Pictures go to Linear's private storage first, so the goal is filed with its links or not at all.
  let imageLinks = [];
  try {
    if (pictures.images.length) imageLinks = await uploadGoalImages(pictures.images, (q, v) => gql(env, f, q, v), f);
  } catch {
    return rejected(502, "The pictures could not be stored in Linear. Nothing was filed; try again.");
  }
  const { title, description } = buildIssue(intent, text.trim(), lead, now().toISOString(), imageLinks);
  try {
    const created = await gql(env, f, CREATE, { input: { id, teamId: TEAM_ID, projectId: PROJECT_ID, title, description: link + description, priority: 0 } });
    const issue = created.data?.issueCreate?.issue;
    if (created.ok && created.data.issueCreate.success && issue) {
      return { status: 201, body: { intent, duplicate: false, identifier: issue.identifier, url: issue.url } };
    }
    // ARN-124: an existing Linear issue is editable, so team/project/id cannot
    // prove that its original intent, text and lead match this request. Refuse
    // ALL unverified same-key replays instead of acknowledging a different task.
    // No second issue is created. Exact retry recovery requires a separate,
    // server-authenticated immutable request identity (not a title/description).
    const found = await gql(env, f, FIND, { id });
    const prior = found.data?.issue;
    if (found.ok && prior && prior.team?.id === TEAM_ID && prior.project?.id === PROJECT_ID) {
      return error(409, "Idempotency conflict: this key already has an issue, but the original request cannot be verified. No new issue was filed.");
    }
    return error(502, "Linear did not confirm the request. Do not change the key until its status is verified.");
  } catch {
    return error(502, "Linear may have received the request, but its status is unknown. Check Linear before resubmitting; do not change the key until verified.");
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const result = await handle(req, process.env);
  res.status(result.status).json(result.body);
}
