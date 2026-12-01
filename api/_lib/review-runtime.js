// ARN-176: canonical shared review decision and read runtime; no dispatch or mutations.
export const sameReviewFamily = (a,b) => a === b || (["chatgpt","codex"].includes(a) && ["chatgpt","codex"].includes(b));
export function independentReview(pr, logins) {
  const notes = [];
  const author = logins.get(pr.author.toLowerCase());
  if (!author) notes.push(`PR opened by ${pr.author}, not an AI app, so which AI wrote it is unknown and any AI app's review counts`);
  const latest = new Map();
  for (const r of pr.reviews) {
    const ai = logins.get(r.login.toLowerCase());
    if (!ai || !ACTIVE.has(ai)) { notes.push(`${r.login}: not an AI app identity, so not an independent AI review`); continue; }
    if (sameReviewFamily(ai, author)) { notes.push(`${r.login}: the PR's own author`); continue; }
    if (r.commitId !== pr.headSha) { notes.push(`${r.login}: reviewed an older commit`); continue; }
    if (r.state !== "APPROVED" && r.state !== "CHANGES_REQUESTED") continue;
    const at = Date.parse(r.submittedAt);
    if (!Number.isFinite(at)) { notes.push(`${r.login}: invalid review timestamp`); continue; }
    const prev = latest.get(ai);
    if (!prev || at > prev.at || (at === prev.at && r.state === "CHANGES_REQUESTED")) latest.set(ai, { state: r.state, at });
  }
  // Any standing request for changes outweighs an approval from another AI.
  const blocking = [...latest].find(([, v]) => v.state === "CHANGES_REQUESTED");
  if (blocking) return { status: "changes_requested", by: blocking[0], notes };
  const ok = [...latest].find(([, v]) => v.state === "APPROVED");
  if (ok) return { status: "approved", by: ok[0], notes };
  return { status: "missing", notes };
}

const ACTIVE = new Set(["claude","chatgpt","perplexity","codex"]);
const SHA = /^[a-f0-9]{40}$/;
const safeBinding = (c) => /^ARN-[1-9]\d{0,8}$/.test(c.taskId) && /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(c.repo) && Number.isSafeInteger(c.pr) && c.pr>0 && SHA.test(c.headSha);
/** Parse ONLY comments read by a trusted GitHub adapter for this PR. A matching signature in owner text is not evidence.
 * GitHub's observed App slug, numeric bot user ID, full head, PR URL and structured summary must all match.
 * Unknown/ambiguous schemas fail closed; completed findings are not silently treated as approval. */
export function codexState(c) {
  if (!c.complete || !safeBinding(c) || !Array.isArray(c.codexComments) || c.codexComments.length>1000) return null;
  const scope = "https://api.github.com/repos/"+c.repo+"/issues/"+c.pr;
  const summaries = c.codexComments.filter((raw) => {
    if (!raw || typeof raw!=="object") return false;
    const x=raw;
    return x.user?.login==="chatgpt-codex-connector[bot]" && x.user?.type==="Bot" && x.user?.id===199175422 &&
      x.performed_via_github_app?.slug==="chatgpt-codex-connector" && x.issue_url===scope &&
      typeof x.body==="string" && x.body.length<=64000 && x.body.includes("<!-- codex-pull-request-review-summary -->");
  });
  if (!summaries.length) return null;
  if (summaries.length!==1) return "unknown";
  const x=summaries[0], at=Date.parse(x.updated_at);
  if (!Number.isFinite(at) || at>c.nowMs) return "unknown";
  const matches=[...x.body.matchAll(/<!-- codex-review-state:v1 ([^\r\n]{1,8192}) -->/g)];
  if (matches.length!==1) return "unknown";
  try {
    const j=JSON.parse(matches[0][1]);
    const code=j.code_review, security=j.security_review;
    if (!code || code.commit_sha!==c.headSha) return null;
    if (security?.commit_sha===c.headSha && (security.has_any_findings===true || security.has_unresolved_findings===true)) return "changes_requested";
    if (code.status==="completed" && (code.has_any_findings===true || code.has_unresolved_findings===true)) return "changes_requested";
    if (code.status==="running" && code.has_any_findings===null && code.has_unresolved_findings===null && c.nowMs-at<240000) return "running";
    if (code.status==="completed" && code.has_any_findings===false && code.has_unresolved_findings===false &&
       (security?.commit_sha!==c.headSha || (security.status==="completed" && security.has_any_findings===false && security.has_unresolved_findings===false))) return "approved";
    return "unknown";
  } catch { return "unknown"; }
}
export const requestKey = (repo, pr, headSha, reviewer) => `acp-review:${repo}#${pr}@${headSha}:${reviewer}`;

/** Deterministic: never the implementer, least load first, then the order of `eligible`. */
export function chooseReviewer(implementer, eligible, load = {}) {
  if (!implementer || !ACTIVE.has(implementer)) return undefined;
  const weight = id => Number.isSafeInteger(load[id]) && load[id]>=0 ? load[id] : Number.MAX_SAFE_INTEGER;
  const pool = [...new Set(eligible)].map((id, i) => ({ id, i })).filter((e) => ACTIVE.has(e.id) && !sameReviewFamily(e.id, implementer));
  pool.sort((a, b) => (Object.hasOwn(load,a.id)?weight(a.id):0) - (Object.hasOwn(load,b.id)?weight(b.id):0) || a.i - b.i);
  return pool[0]?.id;
}

export function projectCard(c, logins, eligible) {
  const base = { taskId: c.taskId, repo: c.repo, pr: c.pr, headSha: c.headSha, implementer: c.implementer ?? null, assignedReviewer: c.assigned ?? null };
  const out = (state, reason, evidence = "none_observed", reviewer = null) => ({
    ...base, state, reason, activity: { reviewer, evidence },
    requestKey: c.assigned && c.headSha ? requestKey(c.repo, c.pr, c.headSha, c.assigned) : null,
  });
  if (c.ownerHeld) return out("owner_held", "Owner-held or deferred; not in the review queue");
  if (c.closed) return out("blocked_unknown", "PR is closed or merged; not an active review");
  if (!c.complete || !safeBinding(c) || !Number.isSafeInteger(c.nowMs) || c.nowMs<=0) return out("blocked_unknown", "Incomplete or invalid read; state unknown", "unknown");
  if (!c.implementer || !ACTIVE.has(c.implementer)) return out("blocked_unknown", "Implementer not bound to this task/PR; independence cannot be established", "unknown");
  if (c.assigned && sameReviewFamily(c.assigned, c.implementer)) return out("blocked_unknown", "Assigned reviewer is the implementer (self-review refused)");
  if (c.assigned && (!ACTIVE.has(c.assigned) || !eligible.includes(c.assigned))) return out("blocked_unknown", `Assigned reviewer ${c.assigned} is not eligible`);
  const distinctLogins = new Map([...logins].filter(([,a]) => ACTIVE.has(a) && !sameReviewFamily(a,c.implementer) && eligible.includes(a)));
  const v = independentReview({ author:"unbound-implementer", headSha: c.headSha, reviews: c.reviews.filter(r=>Number.isFinite(Date.parse(r.submittedAt)) && Date.parse(r.submittedAt)<=c.nowMs) }, distinctLogins);
  const ciOk = c.ci.headSha === c.headSha;
  const codex = !sameReviewFamily(c.implementer,"codex") && eligible.includes("codex") ? codexState(c) : null;
  if (codex==="changes_requested") return out("changes_requested","Codex reported findings on this exact head; route to "+c.implementer,"github_review","codex");
  if (v.status === "changes_requested") return out("changes_requested", `${v.by} requested changes on this head; route to ${c.implementer}`, "github_review", v.by ?? null);
  if (v.status === "approved" || codex==="approved") {
    const reviewer = v.status==="approved" ? v.by ?? null : "codex";
    const ev = (s, why) => out(s, why, "github_review", reviewer);
    if (!ciOk || c.ci.status === "unknown") return ev("blocked_unknown", "Approved, but CI for this exact head is unknown or for another commit");
    if (c.ci.status === "success") return ev("ready_for_owner_merge", `Independent approval by ${reviewer} and CI passed on this exact head`);
    if (c.ci.status === "failure") return ev("rework", "Approved, but CI failed on this head");
    return ev("queued", "Approved; waiting for CI on this exact head");
  }
  const staleChanges = c.reviews.some((r) => r.state === "CHANGES_REQUESTED" && r.commitId !== c.headSha && logins.has(r.login.toLowerCase()) && !sameReviewFamily(logins.get(r.login.toLowerCase()),c.implementer));
  if (staleChanges && !(ciOk && c.ci.status === "success")) return out("rework", "Changes were requested on an older head; new head not yet validated");
  if (!ciOk || c.ci.status==="unknown") return out("blocked_unknown","Exact-head validation unavailable","unknown");
  if (c.ci.status==="failure") return out("rework","Validation failed on this head");
  if (c.ci.status==="pending") return out("queued","Waiting for exact-head validation");
  if (codex==="running") return out("verified_reviewing","Authenticated Codex summary reports review running on exact head","verified_receipt","codex");
  if (codex==="unknown" && c.assigned==="codex") return out("blocked_unknown","Codex review evidence incomplete, stale or ambiguous","unknown");
  if (!c.assigned) return out("unassigned", "No independent reviewer recorded for this head");
  const hit = c.receipts.find((r) => r.authenticated === true && r.state==="running" && Number.isSafeInteger(r.observedAt) && Number.isSafeInteger(r.expiresAt) && r.observedAt<=c.nowMs && c.nowMs<r.expiresAt && r.expiresAt-r.observedAt<=240000 && r.reviewer === c.assigned && r.taskId === c.taskId && r.repo === c.repo && r.pr === c.pr && r.headSha === c.headSha && ((r.reviewer==="codex" && r.kind==="codex_summary") || (r.reviewer==="claude" && r.kind==="claude_action_run") || (r.reviewer==="perplexity" && r.kind==="perplexity_receipt")));
  if (hit) return out("verified_reviewing", `${hit.kind} receipt bound to this exact head`, "verified_receipt", hit.reviewer);
  return out("queued", `Assigned to ${c.assigned}; no verified activity yet (the engine cannot see external ChatGPT/Claude/Perplexity sessions)`);
}

const repos = new Set(["Nexus2415/ai-command-post","Nexus2415/opsdesk-harmony"]);
const required = {
  "Nexus2415/ai-command-post":[".github/workflows/validate.yml",".github/workflows/arn94-synthetic-workflow.yml"],
  "Nexus2415/opsdesk-harmony":[".github/workflows/validate.yml"],
};
export async function readReviewCard(binding, token, logins,
  eligible, f=fetch, now=Date.now) {
  const input = {...binding, headSha:"", reviews:[], receipts:[], ci:{headSha:"",status:"unknown"},
    complete:false, closed:false, nowMs:now()};
  const unknown = () => projectCard({...input,complete:false,nowMs:now()},logins,eligible);
  if (binding.ownerHeld) return unknown();
  if (!repos.has(binding.repo) || !/^ARN-[1-9]\d{0,8}$/.test(binding.taskId) || !Number.isSafeInteger(binding.pr) || binding.pr<1 ||
      !token || typeof binding.ownerHeld!=="boolean") return unknown();
  const root="https://api.github.com/repos/"+binding.repo;
  const get=async (path)=>{
    const res=await f(root+path,{method:"GET",redirect:"error",headers:{accept:"application/vnd.github+json",authorization:"Bearer "+token,"x-github-api-version":"2022-11-28"},signal:AbortSignal.timeout(15000)});
    if(!res.ok) throw new Error("GitHub read refused");
    return await res.json();
  };
  const pages=async (path, key)=>{
    const rows=[];
    for(let page=1;page<=10;page++){
      const j=await get(path+(path.includes("?")?"&":"?")+"per_page=100&page="+page);
      const batch=key?j?.[key]:j;
      if(!Array.isArray(batch)||batch.length>100) throw new Error("Incomplete page");
      rows.push(...batch);
      if(batch.length<100) {
        if(key && (!Number.isSafeInteger(j.total_count)||j.total_count!==rows.length)) throw new Error("Incomplete count");
        if(new Set(rows.map(x=>x?.id)).size!==rows.length||rows.some(x=>!Number.isSafeInteger(x?.id))) throw new Error("Ambiguous records");
        return rows;
      }
    }
    throw new Error("Page bound exceeded");
  };
  try {
    const p=await get("/pulls/"+binding.pr);
    const sha=p?.head?.sha;
    if(!SHA.test(p?.base?.sha ?? "") || p?.number!==binding.pr||p?.base?.repo?.full_name!==binding.repo||p?.head?.repo?.full_name!==binding.repo||
        p?.base?.ref!=="main"||!(/^[a-f0-9]{40}$/).test(sha)||!["open","closed"].includes(p?.state)||
        typeof p?.merged!=="boolean"||typeof p?.draft!=="boolean") return unknown();
    input.headSha=sha;input.ci.headSha=sha;input.closed=p.state==="closed"||p.merged;
    if(input.closed) return unknown();
    // Reject cross-task PRs even if the trusted pointer was accidentally misbound.
    if(typeof p.title!=="string"||!new RegExp("^"+binding.taskId+"(?:[: \\]-]|$)").test(p.title)) return unknown();
    const [reviews,comments,runs]=await Promise.all([
      pages("/pulls/"+binding.pr+"/reviews"),pages("/issues/"+binding.pr+"/comments"),
      pages("/actions/runs?head_sha="+sha+"&event=pull_request","workflow_runs")
    ]);
    if(reviews.some(r=>typeof r.user?.login!=="string"||typeof r.state!=="string"||
      typeof r.commit_id!=="string"||typeof r.submitted_at!=="string")) return unknown();
    input.reviews=reviews.map(r=>({login:r.user.login,state:r.state,commitId:r.commit_id,submittedAt:r.submitted_at}));
    input.codexComments=comments;
    const statuses=[];
    for(const path of required[binding.repo]??[]){
      // Exact PR/head and same repo, not a workflow from a fork or another branch.
      const candidates=runs.filter(r=>r.path?.split("@")[0]===path&&r.event==="pull_request"&&r.head_sha===sha&&
        r.head_repository?.full_name===binding.repo&&Array.isArray(r.pull_requests)&&
        r.pull_requests.some((x)=>x.number===binding.pr&&x.head?.sha===sha&&x.base?.ref==="main"));
      candidates.sort((a,b)=>b.run_number-a.run_number||b.run_attempt-a.run_attempt);
      const last=candidates[0];
      if(!last||!Number.isSafeInteger(last.run_number)||last.run_number<1||!Number.isSafeInteger(last.run_attempt)||last.run_attempt<1) statuses.push("unknown");
      else if(last.status!=="completed") statuses.push(["queued","in_progress","waiting","requested","pending"].includes(last.status)?"pending":"unknown");
      else statuses.push(last.conclusion==="success"?"success":"failure");
    }
    input.ci.status=statuses.includes("failure")?"failure":statuses.includes("unknown")||!statuses.length?"unknown":statuses.includes("pending")?"pending":"success";
    const again=await get("/pulls/"+binding.pr);
    if(again?.number!==binding.pr||again?.title!==p.title||again?.head?.sha!==sha||again?.base?.sha!==p.base.sha||again?.draft!==p.draft||again?.mergeable!==p.mergeable||
      again?.state!==p.state||again?.merged!==p.merged||again?.updated_at!==p.updated_at) return unknown();
    input.nowMs=now();input.complete=true;
    const card=projectCard(input,logins,eligible);
    // Approval does not establish merge readiness. No auto-merge; enforce current base and no conflicts/draft.
    if(card.state==="ready_for_owner_merge"){
      const cmp=await get("/compare/"+p.base.sha+"..."+sha);
      const current=await get("/git/ref/heads/main");
      if(p.draft||p.mergeable!==true||cmp?.behind_by!==0||current?.object?.sha!==p.base.sha)
        return {...card,state:"blocked_unknown",reason:"Review approved, but draft, conflicts or current base must be reconciled before owner merge"};
      const final=await get("/pulls/"+binding.pr);
      if(final?.number!==binding.pr||final?.title!==p.title||final?.head?.sha!==sha||final?.base?.sha!==p.base.sha||final?.state!=="open"||final?.merged!==false||final?.draft!==false||final?.mergeable!==true||final?.updated_at!==p.updated_at) return unknown();
    }
    // Commercial repo has additional path-specific gates; generic validation alone cannot approve its merge.
    if(binding.repo==="Nexus2415/opsdesk-harmony"&&card.state==="ready_for_owner_merge")
      return {...card,state:"blocked_unknown",reason:"Independent review and generic validation passed; repository-specific release checks must be verified separately"};
    return card;
  } catch { return unknown(); }
}
