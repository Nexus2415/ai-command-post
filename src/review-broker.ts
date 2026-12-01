// Inert adapter: caller must supply the canonical broker and trusted owner scope.
// No credentials, provider calls, database creation or default authority.
import type {AdmissionBroker,BrokerGrant} from "./manager.ts";
import type {AgentKey} from "./config.ts";
import type {DispatchIntent,ReviewDispatchStore} from "./review-dispatch.ts";
export function reviewBrokerStore(broker:AdmissionBroker,scope:{tenantId:string;zeroTariffId:string}):ReviewDispatchStore {
 const attempts=new Map<string,BrokerGrant>();
 return {
  async reserve(intent:DispatchIntent){
   if(!scope.tenantId||!scope.zeroTariffId||!["claude","chatgpt","codex","perplexity"].includes(intent.reviewer))return false;
   const claimKey="review:"+intent.repo+"#"+intent.pr+"@"+intent.headSha;
   const grant=await broker.claimAndReserve({tenantId:scope.tenantId,claimKey,idempotencyKey:claimKey,executor:intent.reviewer as AgentKey,tariffId:scope.zeroTariffId,worstCaseMicros:0});
   if(!grant.ok||!grant.created||grant.idempotencyKey!==claimKey)return false;
   const marked=await broker.markDispatched(grant.attemptId,grant.fence);
   if(!marked.ok)return false;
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
