import assert from "node:assert/strict";
import {test} from "node:test";
import {reviewBrokerStore} from "../src/review-broker.ts";
import type {AdmissionBroker} from "../src/manager.ts";
import type {DispatchIntent} from "../src/review-dispatch.ts";
const intent:DispatchIntent={taskId:"ARN-900",repo:"Nexus2415/ai-command-post",pr:1,headSha:"a".repeat(40),reviewer:"claude",key:"acp-review:Nexus2415/ai-command-post#1@"+"a".repeat(40)+":claude"};
const scope={tenantId:"synthetic",zeroTariffId:"synthetic-zero"};
function fixture(mode:"ok"|"refused"|"stale"="ok"){
 let created=false,marks=0,unknown=0;
 const broker:AdmissionBroker={
 async claimAndReserve(req){assert.equal(req.worstCaseMicros,0);if(mode==="refused")return {ok:false,reason:"denied"};const fresh=!created;created=true;return {ok:true,claimId:"claim",attemptId:"attempt",fence:1,operationId:"op",created:fresh,idempotencyKey:req.idempotencyKey};},
 async markDispatched(){marks++;return mode==="stale"?{ok:false,reason:"stale"}:{ok:true};},
 async markUnknown(){unknown++;return {ok:true};},
 async claimStatus(){throw Error("unexpected");},async takeover(){throw Error("unexpected");},
 async markFailed(){throw Error("unexpected");},async release(){throw Error("unexpected");},async settle(){throw Error("unexpected");}
 };
 return {broker,counts:()=>({marks,unknown})};
}
test("broker refusal and stale fence prevent dispatch",async()=>{
 for(const mode of ["refused","stale"] as const){const {broker}=fixture(mode);assert.equal(await reviewBrokerStore(broker,scope).reserve(intent),false);}
});
test("new adapter instance cannot reserve the same head again",async()=>{
 const {broker,counts}=fixture();const first=reviewBrokerStore(broker,scope);
 assert.equal(await first.reserve(intent),true);
 assert.equal(await reviewBrokerStore(broker,scope).reserve({...intent,reviewer:"perplexity",key:intent.key.replace(/:claude$/,":perplexity")}),false);
 await first.finish(intent.key,"sent");assert.deepEqual(counts(),{marks:1,unknown:1});
});
test("missing scope and suspended reviewer refuse before broker",async()=>{
 const {broker,counts}=fixture();assert.equal(await reviewBrokerStore(broker,{...scope,tenantId:""}).reserve(intent),false);
 assert.equal(await reviewBrokerStore(broker,scope).reserve({...intent,reviewer:"gemini"}),false);
 assert.deepEqual(counts(),{marks:0,unknown:0});
});

test("invalid broker bindings refuse without marking dispatch",async()=>{
 const {broker,counts}=fixture();const store=reviewBrokerStore(broker,scope);
 for(const patch of [{repo:"outside/repo"},{taskId:"invalid"},{pr:0},{headSha:"short"},{key:"forged"},{reviewer:"codex"},{reviewer:"gemini"}]) assert.equal(await store.reserve({...intent,...patch}),false);
 assert.deepEqual(counts(),{marks:0,unknown:0});
});

test("broker scope is pinned and duplicate local requests are refused",async()=>{
 const {broker,counts}=fixture();const mutable={...scope};const store=reviewBrokerStore(broker,mutable);
 mutable.tenantId="";mutable.zeroTariffId="";
 assert.equal(await store.reserve(intent),true);
 assert.equal(await store.reserve(intent),false);
 await store.finish(intent.key,"unknown");assert.deepEqual(counts(),{marks:1,unknown:1});
});
