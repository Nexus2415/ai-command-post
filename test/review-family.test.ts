import assert from "node:assert/strict";
import {test} from "node:test";
import {chooseReviewer,planRequests,projectCard,requestKey,type CardInput,type Card} from "../src/review-lifecycle.ts";
import type {AgentKey} from "../src/config.ts";
const head="a".repeat(40);
test("ChatGPT and Codex cannot independently review each other",()=>{
 assert.equal(chooseReviewer("chatgpt",["codex"]),undefined);
 assert.equal(chooseReviewer("codex",["chatgpt","claude"]),"claude");
 const input:CardInput={taskId:"ARN-900",repo:"Nexus2415/ai-command-post",pr:1,headSha:head,implementer:"codex",assigned:"chatgpt",reviews:[],ci:{headSha:head,status:"success"},receipts:[],ownerHeld:false,closed:false,complete:true,nowMs:Date.now()};
 assert.equal(projectCard(input,new Map<string,AgentKey>(),["chatgpt","claude"]).state,"blocked_unknown");
});
test("forged queued same-family card cannot emit dispatch intent",()=>{
 const repo="Nexus2415/ai-command-post";
 const card:Card={taskId:"ARN-900",repo,pr:1,headSha:head,implementer:"chatgpt",assignedReviewer:"codex",state:"queued",activity:{reviewer:null,evidence:"none_observed"},reason:"Assigned to codex",requestKey:requestKey(repo,1,head,"codex")};
 assert.equal(planRequests([card],new Set(),["codex"]).request.length,0);
});
