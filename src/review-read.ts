// ARN-176: bounded server-only read adapter. No mutations or review dispatch.
// The caller must resolve the task/PR/implementer/hold from trusted durable authority,
// not from a model, browser, or text in an issue. No live caller is registered yet.
import { projectCard, type Card, type CardInput, type CiStatus } from "./review-lifecycle.ts";
import type { AgentKey } from "./config.ts";

export interface ReviewBinding {
  taskId: string; repo: string; pr: number; implementer: string; assigned?: string;
  ownerHeld: boolean;
}
const repos = new Set(["Nexus2415/ai-command-post","Nexus2415/opsdesk-harmony"]);
const required: Record<string,readonly string[]> = {
  "Nexus2415/ai-command-post":[".github/workflows/validate.yml",".github/workflows/arn94-synthetic-workflow.yml"],
  "Nexus2415/opsdesk-harmony":[".github/workflows/validate.yml"],
};
export async function readReviewCard(binding: ReviewBinding, token: string, logins: Map<string,AgentKey>,
  eligible: readonly string[], f: typeof fetch=fetch, now:()=>number=Date.now): Promise<Card> {
  const input: CardInput = {...binding, headSha:"", reviews:[], receipts:[], ci:{headSha:"",status:"unknown"},
    complete:false, closed:false, nowMs:now()};
  const unknown = () => projectCard({...input,complete:false,nowMs:now()},logins,eligible);
  if (binding.ownerHeld) return unknown();
  if (!repos.has(binding.repo) || !/^ARN-[1-9]\d{0,8}$/.test(binding.taskId) || !Number.isSafeInteger(binding.pr) || binding.pr<1 ||
      !token || typeof binding.ownerHeld!=="boolean") return unknown();
  const root="https://api.github.com/repos/"+binding.repo;
  const get=async (path:string):Promise<any>=>{
    const res=await f(root+path,{method:"GET",redirect:"error",headers:{accept:"application/vnd.github+json",authorization:"Bearer "+token,"x-github-api-version":"2022-11-28"},signal:AbortSignal.timeout(15000)});
    if(!res.ok) throw new Error("GitHub read refused");
    return await res.json();
  };
  const pages=async (path:string, key?:string)=>{
    const rows:any[]=[];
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
    if(p?.number!==binding.pr||p?.base?.repo?.full_name!==binding.repo||p?.head?.repo?.full_name!==binding.repo||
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
    const statuses: CiStatus[]=[];
    for(const path of required[binding.repo]??[]){
      // Exact PR/head and same repo, not a workflow from a fork or another branch.
      const candidates=runs.filter(r=>r.path?.split("@")[0]===path&&r.event==="pull_request"&&r.head_sha===sha&&
        r.head_repository?.full_name===binding.repo&&Array.isArray(r.pull_requests)&&
        r.pull_requests.some((x:any)=>x.number===binding.pr&&x.head?.sha===sha&&x.base?.ref==="main"));
      candidates.sort((a,b)=>b.run_number-a.run_number||b.run_attempt-a.run_attempt);
      const last=candidates[0];
      if(!last||!Number.isSafeInteger(last.run_number)||!Number.isSafeInteger(last.run_attempt)) statuses.push("unknown");
      else if(last.status!=="completed") statuses.push(["queued","in_progress","waiting","requested","pending"].includes(last.status)?"pending":"unknown");
      else statuses.push(last.conclusion==="success"?"success":"failure");
    }
    input.ci.status=statuses.includes("failure")?"failure":statuses.includes("unknown")||!statuses.length?"unknown":statuses.includes("pending")?"pending":"success";
    const again=await get("/pulls/"+binding.pr);
    if(again?.head?.sha!==sha||again?.base?.sha!==p.base.sha||again?.draft!==p.draft||again?.mergeable!==p.mergeable||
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
      if(final?.head?.sha!==sha||final?.base?.sha!==p.base.sha||final?.state!=="open"||final?.merged!==false||final?.draft!==false||final?.mergeable!==true||final?.updated_at!==p.updated_at) return unknown();
    }
    // Commercial repo has additional path-specific gates; generic validation alone cannot approve its merge.
    if(binding.repo==="Nexus2415/opsdesk-harmony"&&card.state==="ready_for_owner_merge")
      return {...card,state:"blocked_unknown",reason:"Independent review and generic validation passed; repository-specific release checks must be verified separately"};
    return card;
  } catch { return unknown(); }
}
