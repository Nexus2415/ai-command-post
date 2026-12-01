// Source-only dispatch contract. No live transport or store is registered.
import { planRequests, type Card } from "./review-lifecycle.ts";
export interface DispatchIntent { readonly key:string; readonly taskId:string; readonly repo:string; readonly pr:number; readonly headSha:string; readonly reviewer:string }
export interface ReviewDispatchStore {
  // Atomic unique constraint on repo/pr/head, across reviewers and processes.
  reserve(intent:DispatchIntent):Promise<boolean>;
  // Compare-and-set from reserved; unknown outcomes must never be retried blindly.
  finish(key:string,state:"sent"|"unknown"|"held"):Promise<void>;
}
export interface ReviewDispatchTransport {
  // Must enforce exact head, independent reviewer and authorized zero-cost route.
  send(intent:DispatchIntent):Promise<"sent"|"unknown">;
}
export async function dispatchReviews(cards:readonly Card[], eligible:readonly string[],
  store:ReviewDispatchStore, transport:ReviewDispatchTransport,
  authorize:(intent:DispatchIntent)=>Promise<boolean>):Promise<{key:string;state:string}[]> {
  const plan=planRequests(cards,new Set(),eligible);
  const intents=[...plan.assign.map(x=>({card:x.card,key:x.key,reviewer:x.reviewer})),
    ...plan.request.map(x=>({card:x.card,key:x.key,reviewer:x.card.assignedReviewer!}))];
  const results:{key:string;state:string}[]=[];
  for(const x of intents){
    const {taskId,repo,pr,headSha}=x.card;
    if(!["Nexus2415/ai-command-post","Nexus2415/opsdesk-harmony"].includes(repo)) continue;
    const intent=Object.freeze({taskId,repo,pr,headSha,key:x.key,reviewer:x.reviewer});
    try {
      if(await authorize(intent)!==true) continue;
      if(await store.reserve(intent)!==true) continue;
    } catch { results.push({key:intent.key,state:"unknown"}); continue; }
    let state:"sent"|"unknown"|"held"="unknown";
    try {
      if(await authorize(intent)!==true) state="held";
      else state=await transport.send(intent)==="sent"?"sent":"unknown";
    } catch { state="unknown"; }
    try { await store.finish(intent.key,state); } catch { state="unknown"; }
    results.push({key:intent.key,state});
  }
  return results;
}
