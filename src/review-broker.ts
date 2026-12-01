// Inert adapter: caller must supply the canonical broker and trusted owner scope.
// No credentials, provider calls, database creation or default authority.
import type {AdmissionBroker,BrokerGrant} from "./manager.ts";
import {isAgentKey,isSuspended} from "./config.ts";
import {requestKey} from "./review-lifecycle.ts";
import type {DispatchIntent,ReviewDispatchStore} from "./review-dispatch.ts";
export function reviewBrokerStore(broker:AdmissionBroker,scope:{tenantId:string;zeroTariffId:string}):ReviewDispatchStore {
 const attempts=new Map<string,BrokerGrant>();
 const tenantId=scope.tenantId, zeroTariffId=scope.zeroTariffId;
 return {
  async reserve(intent:DispatchIntent){
   if(!tenantId.trim()||!zeroTariffId.trim())return false;
   if(!["Nexus2415/ai-command-post","Nexus2415/opsdesk-harmony"].includes(intent.repo))return false;
   if(!/^ARN-[1-9]\d{0,8}$/.test(intent.taskId)||!Number.isSafeInteger(intent.pr)||intent.pr<1||!/^[a-f0-9]{40}$/.test(intent.headSha))return false;
   // Codex has no canonical broker executor identity; do not cast it into one.
   if(!isAgentKey(intent.reviewer)||isSuspended(intent.reviewer))return false;
   if(intent.key!==requestKey(intent.repo,intent.pr,intent.headSha,intent.reviewer)||attempts.has(intent.key))return false;
   const claimKey="review:"+intent.repo+"#"+intent.pr+"@"+intent.headSha;
   const grant=await broker.claimAndReserve({tenantId,claimKey,idempotencyKey:claimKey,executor:intent.reviewer,tariffId:zeroTariffId,worstCaseMicros:0});
   if(!grant.ok||!grant.created||grant.idempotencyKey!==claimKey||!grant.attemptId||!Number.isSafeInteger(grant.fence)||grant.fence<1)return false;
   const marked=await broker.markDispatched(grant.attemptId,grant.fence);
   if(marked.ok!==true)return false;
   attempts.set(intent.key,grant);
   return true;
  },
  async finish(key,state){
   const grant=attempts.get(key);
   if(!grant)throw Error("review attempt unavailable");
   // Transport receipt is not verified usage or a review verdict. Preserve the
   // reservation for canonical reconciliation rather than fabricate settlement.
   const result=await broker.markUnknown(grant.attemptId,grant.fence);
   if(!result.ok)throw Error("review outcome requires reconciliation: "+state);
   attempts.delete(key);
  }
 };
}
