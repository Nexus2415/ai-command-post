import assert from "node:assert/strict";
import {test} from "node:test";
import {dispatchReviews,type DispatchIntent,type ReviewDispatchStore} from "../src/review-dispatch.ts";
import type {Card} from "../src/review-lifecycle.ts";
const card:Card={taskId:"ARN-900",repo:"Nexus2415/ai-command-post",pr:1,headSha:"a".repeat(40),implementer:"claude",assignedReviewer:null,state:"unassigned",activity:{reviewer:null,evidence:"none_observed"},requestKey:null,reason:"No independent reviewer recorded for this head"};
function fixture(){
 const rows=new Map<string,{intent:DispatchIntent,state:string}>();
 const store:ReviewDispatchStore={
  async reserve(intent){const k=intent.repo+"#"+intent.pr+"@"+intent.headSha;if(rows.has(k))return false;rows.set(k,{intent,state:"reserved"});return true;},
  async finish(key,state){const row=[...rows.values()].find(x=>x.intent.key===key);assert.equal(row?.state,"reserved");row!.state=state;}
 };
 return {rows,store};
}
test("concurrent dispatch and changed reviewer replay reserve only once per head",async()=>{
 const {rows,store}=fixture();let sends=0;
 const transport={async send(){sends++;return "sent" as const;}};
 await Promise.all(Array.from({length:16},()=>dispatchReviews([card],["codex"],store,transport,async()=>true)));
 await dispatchReviews([card],["perplexity"],store,transport,async()=>true);
 assert.equal(sends,1);assert.equal(rows.size,1);
 await dispatchReviews([{...card,headSha:"b".repeat(40)}],["codex"],store,transport,async()=>true);
 assert.equal(sends,2);
});
test("uncertain delivery never automatically retries",async()=>{
 const {rows,store}=fixture();let sends=0;
 const transport={async send():Promise<"sent">{sends++;throw Error("lost receipt");}};
 await dispatchReviews([card],["codex"],store,transport,async()=>true);
 await dispatchReviews([card],["codex"],store,transport,async()=>true);
 assert.equal(sends,1);assert.equal([...rows.values()][0]?.state,"unknown");
});
test("authority revoked after reservation prevents sending",async()=>{
 const {rows,store}=fixture();let checks=0,sends=0;
 await dispatchReviews([card],["codex"],store,{async send(){sends++;return "sent";}},async()=>++checks===1);
 assert.equal(sends,0);assert.equal([...rows.values()][0]?.state,"held");
});
test("existing reservation after interruption prevents replay",async()=>{
 const {store}=fixture();let sends=0;
 await store.reserve({taskId:card.taskId,repo:card.repo,pr:card.pr,headSha:card.headSha,reviewer:"codex",key:"acp-review:"+card.repo+"#"+card.pr+"@"+card.headSha+":codex"});
 await dispatchReviews([card],["codex"],store,{async send(){sends++;return "sent";}},async()=>true);
 assert.equal(sends,0);
});
