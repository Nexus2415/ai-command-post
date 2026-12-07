import { TEAM_ID, PROJECT_ID, overviewOf, projectIssue, safeLinearUrl } from "./_lib/console-state.js";
import { lifecycleOf } from "./_lib/command-lifecycle.js";
import { engineStatusRead } from "./_lib/engine-status.js";
import { activityReport, readSnapshot } from "./_lib/worker-activity.js";
import { hasSitePassword, isCrossSite } from "./_lib/site-auth.js";
import { reviewStatuses } from "./_lib/review-status.js";
import { workspaceRoot, workspaceLinkKeys } from "./_lib/workspace-work.js";
import { issueIdFor } from "./intake.js";
import { isId } from "./_lib/workspace-store.js";

const LINEAR = "https://api.linear.app/graphql";
const FIELDS = `id identifier title url priority updatedAt completedAt
  team { id } project { id } parent { identifier }
  state { name type } labels { nodes { name } } assignee { name }`;
const OVERVIEW = `query ConsoleOverview($team: ID!, $project: ID!) {
  issues(first: 250, orderBy: updatedAt, filter: {
    team: { id: { eq: $team } }, project: { id: { eq: $project } }
  }) { nodes { ${FIELDS} description } pageInfo { hasNextPage } }
}`;
// ARN-145: "done" result comments, read only for tasks with no single AI owner, so the board can say who reported
// finishing them. One extra read, capped; if it fails the board still loads and the result reads "not recorded".
const RESULTS = `query ConsoleResults($team: ID!, $project: ID!, $ids: [ID!]) {
  issues(first: 50, filter: { id: { in: $ids }, team: { id: { eq: $team } }, project: { id: { eq: $project } } }) {
    nodes { id comments(first: 50, filter: { body: { containsIgnoreCase: "result (" } }) { nodes { body } } }
  }
}`;
const RESULT_LIMIT = 50;
async function readResults(env, f, nodes) {
  const want = nodes.filter(n => !projectIssue(n).owner || projectIssue(n).owner === "shared").map(n => n.id).slice(0, RESULT_LIMIT);
  if (!want.length) return new Map();
  const d = await gql(env, f, RESULTS, { team: TEAM_ID, project: PROJECT_ID, ids: want });
  if (!Array.isArray(d.issues?.nodes)) return new Map();
  return new Map(d.issues.nodes.filter(n => n && want.includes(n.id) && Array.isArray(n.comments?.nodes)).map(n => [n.id, n.comments.nodes]));
}

// The engine's status document lives in the same fixed project; it is read separately so a failure here never
// hides the task board. Pages are followed up to STATUS_PAGES; a list still incomplete after that is unavailable.
const STATUS = `query ConsoleEngineStatus($project: String!, $after: String) {
  project(id: $project) { documents(first: 50, after: $after) { nodes { title content updatedAt } pageInfo { hasNextPage endCursor } } }
}`;
const STATUS_PAGES = 4;
const THREAD = `query ConsoleThread($identifier: String!) {
  issue(id: $identifier) { ${FIELDS} description
    children(first: 50) { nodes { identifier state { type } } pageInfo { hasNextPage } }
    comments(last: 100, orderBy: createdAt) {
      nodes { id body createdAt updatedAt url user { name } }
      pageInfo { hasPreviousPage }
    }
  }
}`;
const error = (status, message) => ({ status, body: { error: message } });
const inScope = n => n?.team?.id === TEAM_ID && n?.project?.id === PROJECT_ID;

async function gql(env, f, query, variables) {
  const r = await f(LINEAR, {
    method: "POST", headers: {
      "content-type": "application/json",
      authorization: String(env.LINEAR_API_KEY).trim().replace(/^Bearer\s+/i, ""),
    },
    body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20_000),
  });
  const payload = await r.json();
  if (!r.ok || payload.errors || !payload.data) throw new Error("Linear request failed");
  return payload.data;
}

const isCommentNode = c => !!c && typeof c.id === "string" && c.id !== "" && typeof c.body === "string" &&
  typeof c.createdAt === "string" && Number.isFinite(Date.parse(c.createdAt));

async function readEngineStatus(env, f) {
  // Every page must say plainly whether another follows, and each promised page needs a fresh cursor;
  // anything else means the list can't be trusted to be complete, so the report is unavailable.
  const docs = [], seen = new Set();
  let after = null, more = true;
  for (let page = 0; page < STATUS_PAGES && more; page++) {
    const d = (await gql(env, f, STATUS, { project: PROJECT_ID, after })).project?.documents;
    if (!Array.isArray(d?.nodes) || typeof d.pageInfo?.hasNextPage !== "boolean") return engineStatusRead(null, false);
    docs.push(...d.nodes);
    more = d.pageInfo.hasNextPage;
    if (!more) break;
    after = d.pageInfo.endCursor;
    if (typeof after !== "string" || !after || seen.has(after)) return engineStatusRead(null, false);
    seen.add(after);
  }
  return engineStatusRead(docs, more);
}

// No issue mutation, comment mutation, model call or Eve execution exists in this endpoint.
export async function handle(req, env, f = fetch, now = () => new Date()) {
  if (!env.ACP_SITE_PASSWORD || !env.LINEAR_API_KEY) return error(503, "Console connection is not configured.");
  if (!hasSitePassword(req, env)) return error(401, "Authentication required.");
  if (isCrossSite(req)) return error(403, "Cross-site requests are not allowed.");
  if (req.method !== "POST") return error(405, "POST only.");
  let body;
  try {
    if (typeof req.body === "string" && Buffer.byteLength(req.body) > 8192) return error(413, "Request too large.");
    body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "Invalid request.");
    if (Buffer.byteLength(JSON.stringify(body)) > 8192) return error(413, "Request too large.");
  } catch { return error(400, "Invalid JSON."); }
  if (!["overview", "thread", "workspace_submission"].includes(body.action)) return error(400, "Unsupported read action.");
  // Scope is never accepted from the browser, even if the supplied ID happens to be valid.
  if (["team", "teamId", "project", "projectId", "url"].some(k => Object.hasOwn(body, k))) {
    return error(400, "Scope is fixed by the server.");
  }
  if (body.action === "thread" && (typeof body.identifier !== "string" || !/^ARN-[1-9]\d{0,8}$/.test(body.identifier))) {
    return error(400, "Invalid issue identifier.");
  }
  try {
    const linkKeys=workspaceLinkKeys(env);
    if(body.action==="workspace_submission"){
      if(!isId(body.workspaceProjectId)||typeof body.idempotencyKey!=="string"||!/^[A-Za-z0-9_-]{16,64}$/.test(body.idempotencyKey))return error(400,"Invalid submission reference.");
      if(!linkKeys.verify.length)return error(503,"Project work verification unavailable.");
      const id=issueIdFor(body.idempotencyKey);
      const data=await gql(env,f,`query WorkspaceSubmission($id: String!){issue(id:$id){id identifier title description team{id} project{id} parent{identifier}}}`,{id});
      const row=data.issue;
      if(!row||row.id!==id||!inScope(row)||workspaceRoot(row,linkKeys.verify)!==body.workspaceProjectId.toLowerCase()||!/^ARN-[1-9]\d{0,8}$/.test(row.identifier))return error(409,"Submission could not be verified. Do not resubmit with a new key.");
      return {status:200,body:{identifier:row.identifier,workspaceProjectId:body.workspaceProjectId.toLowerCase(),associationVerified:true}};
    }
    if (body.action === "overview") {
      // Live worker activity (ARN-163) is read beside the board; its own failure only makes every AI "unknown".
      const [data, engine, snapshot] = await Promise.all([
        gql(env, f, OVERVIEW, { team: TEAM_ID, project: PROJECT_ID }),
        readEngineStatus(env, f).catch(() => ({ engineStatus: "unavailable", engine: null })),
        readSnapshot(env, f, now().getTime()),
      ]);
      // Completeness must be stated: a missing or non-boolean hasNextPage is a failed read, never "all issues".
      if (!Array.isArray(data.issues?.nodes) || typeof data.issues?.pageInfo?.hasNextPage !== "boolean") throw new Error("Invalid response");
      // Defense in depth: any row outside the fixed team/project (or missing either) means the upstream filter
      // can't be trusted, so the whole board is a failed read, never a quietly trimmed "fresh" snapshot.
      if (!data.issues.nodes.every(inScope)) throw new Error("Out-of-scope issue in response");
      const results = await readResults(env, f, data.issues.nodes).catch(() => new Map());
      const nodes = data.issues.nodes.map(n => (results.has(n.id) ? { ...n, comments: { nodes: results.get(n.id) } } : n));
      // The board is the cross-check: a "working" run on a task Linear shows as finished or back in Todo is unknown.
      const linear = new Map(data.issues.nodes.map(n => [n.identifier, n.state?.type]));
      // Titles name the squadron agent working a task ("[Inspector] ..."), so the map can show it under its lead AI.
      const titles = new Map(data.issues.nodes.map(n => [n.identifier, n.title]));
      const activity = activityReport(snapshot, now().getTime(), linear, titles);
      const board = overviewOf(nodes, now().toISOString(), data.issues.pageInfo.hasNextPage);
      // ARN-176: where each task's pull request is in the review loop, read from the same snapshot.
      const reviews = reviewStatuses(board.issues);
      const source = new Map(nodes.map(n => [n.identifier,n]));
      const issues = board.issues.map(it => {
        const raw = source.get(it.id);
        const workspaceProjectId = workspaceRoot(raw,linkKeys.verify);
        // Goals are top-level Linear issues. This marker is a reported relationship, not authenticated execution.
        const objectiveLink = !it.parent && /^\s*\[Goal\]/i.test(it.title) && typeof raw?.description === "string"
          ? /^<!-- acp-objective: (ARN-[1-9]\d{0,8}) -->\n/.exec(raw.description)?.[1] : null;
        return {...it,...(reviews.has(it.id)?{review:reviews.get(it.id)}:{}),
          ...(workspaceProjectId?{workspaceProjectId}:{}),...(objectiveLink?{objectiveLink}:{})};
      });
      return { status: 200, body: { ...board, issues, ...engine, activity, workspaceLinkReady: !!linkKeys.current, workspaceLinksVerified: linkKeys.verify.length>0 && !nodes.some(n=>typeof n.description==="string" && n.description.startsWith("<!-- acp-workspace:") && !workspaceRoot(n,linkKeys.verify)) } };
    }
    const data = await gql(env, f, THREAD, { identifier: body.identifier });
    if (!data.issue || !inScope(data.issue)) return error(404, "Issue not found in this operation.");
    // Whether older comments were left out must be stated, or "No comments yet" could hide a partial list.
    if (!Array.isArray(data.issue.comments?.nodes) || typeof data.issue.comments.pageInfo?.hasPreviousPage !== "boolean") {
      throw new Error("Invalid comments response");
    }
    // The lifecycle orders results by time: a comment without an id, text or real timestamp could sort a
    // "done" after a later "blocked", so the whole read fails instead.
    if (!data.issue.comments.nodes.every(isCommentNode)) throw new Error("Invalid comment");
    const issue = { ...projectIssue(data.issue), description: data.issue.description || "" };
    const children = Array.isArray(data.issue.children?.nodes) ? data.issue.children.nodes : null;
    return { status: 200, body: {
      issue,
      lifecycle: lifecycleOf({ ...issue, state: data.issue.state }, data.issue.comments.nodes, children, {
        // Partial evidence never supports "completed": missing pageInfo counts as incomplete.
        childrenComplete: data.issue.children?.pageInfo?.hasNextPage === false,
        commentsComplete: data.issue.comments.pageInfo?.hasPreviousPage === false,
      }),
      comments: [...data.issue.comments.nodes]
        .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.id).localeCompare(String(b.id)))
        .map(c => ({
        id: c.id, body: c.body || "", author: c.user?.name || "Unknown",
        authorVerifiedAsAgent: false,
        createdAt: c.createdAt, updatedAt: c.updatedAt, url: safeLinearUrl(c.url),
      })),
      hasPreviousPage: data.issue.comments.pageInfo.hasPreviousPage,
      fetchedAt: now().toISOString(),
    } };
  } catch {
    // Upstream bodies may contain data or credentials: never relay them to the browser.
    return error(502, "Linear is unavailable. Retry without assuming task status changed.");
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Vary", "Origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const result = await handle(req, process.env);
  res.status(result.status).json(result.body);
}
