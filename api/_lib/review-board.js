// ARN-176: optional owner-controlled read-only review binding configuration.
// No configuration is installed by this change. Missing/invalid binding or token never infers a reviewer.
// A durable authenticated assignment registry and request ledger remain separate prerequisites for dispatch.
import { readSession } from "./site-auth.js";
import { readReviewCard } from "../../src/review-read.ts";
const agents=new Set(["claude","chatgpt","codex","perplexity"]);
const repositories=new Set(["Nexus2415/ai-command-post","Nexus2415/opsdesk-harmony"]);
const states=new Set(["unassigned","queued","verified_reviewing","changes_requested","rework","ready_for_owner_merge","owner_held","blocked_unknown"]);
export function reviewBindings(raw){
  if(typeof raw!=="string"||raw.length>12000) return null;
  try{
    const list=JSON.parse(raw);
    if(!Array.isArray(list)||list.length>6) return null;
    const tasks=new Set(),prs=new Set();
    for(const b of list){
      if(!b||typeof b!=="object"||Array.isArray(b)||Object.keys(b).some(k=>!["taskId","repo","pr","implementer","assigned","ownerHeld"].includes(k))||
        !/^ARN-[1-9]\d{0,8}$/.test(b.taskId)||!repositories.has(b.repo)||!Number.isSafeInteger(b.pr)||b.pr<1||
        !agents.has(b.implementer)||typeof b.ownerHeld!=="boolean"||
        (b.assigned!==undefined&&(!agents.has(b.assigned)||b.assigned===b.implementer))||
        tasks.has(b.taskId)||prs.has(b.repo+"#"+b.pr)) return null;
      tasks.add(b.taskId);prs.add(b.repo+"#"+b.pr);
    }
    return list;
  }catch{return null}
}
export async function reviewBoard(req,env,issues,f=fetch,now=()=>Date.now()){
  const session=readSession(req,env,now());
  const owner=typeof env.ACP_OWNER_EMAIL==="string"?env.ACP_OWNER_EMAIL.trim().toLowerCase():"";
  if(!owner||session?.email?.toLowerCase()!==owner) return new Map();
  const bindings=reviewBindings(env.ACP_REVIEW_READ_BINDINGS);
  if(!bindings||typeof env.ACP_REVIEW_READ_TOKEN!=="string"||!env.ACP_REVIEW_READ_TOKEN.trim()) return new Map();
  const visible=new Set(issues.filter(it=>["review","active","blocked"].includes(it.lane)).map(it=>it.id));
  const cutoff=AbortSignal.timeout(6000);
  const bounded=(url,init)=>f(url,{...init,signal:AbortSignal.any([cutoff,init.signal])});
  const cards=await Promise.all(bindings.filter(b=>visible.has(b.taskId)).map(async b=>{
    try{
      // Only the authenticated Codex summary reader is enabled in this first read-only adapter.
      // Other agents' assignments can be recorded, but no external session or verdict is inferred.
      const card=await readReviewCard(b,env.ACP_REVIEW_READ_TOKEN,new Map(),["codex","claude","chatgpt","perplexity"],bounded,now);
      if(cutoff.aborted||card.taskId!==b.taskId||!states.has(card.state)) return null;
      return [b.taskId,{state:card.state,assigned:agents.has(card.assignedReviewer)?card.assignedReviewer:null,
        observed:agents.has(card.activity?.reviewer)?card.activity.reviewer:null,
        evidence:card.activity?.evidence==="verified_receipt"?"verified_receipt":card.activity?.evidence==="github_review"?"github_review":"unknown",
        at:new Date(now()).toISOString()}];
    }catch{return null}
  }));
  return new Map(cards.filter(Boolean));
}
