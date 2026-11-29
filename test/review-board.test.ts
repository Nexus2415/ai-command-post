import {test} from "node:test";
import assert from "node:assert/strict";
import {reviewBindings,reviewBoard} from "../api/_lib/review-board.js";
import {makeSessionToken,SESSION_COOKIE} from "../api/_lib/site-auth.js";
const now=()=>Date.parse("2026-11-29T15:00:00Z");
const b={taskId:"ARN-900",repo:"Nexus2415/ai-command-post",pr:1,implementer:"claude",assigned:"codex",ownerHeld:true};
const env={ACP_SITE_PASSWORD:"synthetic",ACP_OWNER_EMAIL:"owner@example.test",ACP_REVIEW_READ_TOKEN:"fixture",ACP_REVIEW_READ_BINDINGS:JSON.stringify([b])};
const req={headers:{cookie:SESSION_COOKIE+"="+makeSessionToken(env,env.ACP_OWNER_EMAIL,false,now())}};
test("ARN-176 binding configuration is bounded, exact and excludes suspended agents and duplicates",()=>{
 assert.equal(reviewBindings(env.ACP_REVIEW_READ_BINDINGS)?.length,1);
 for(const bad of [[b,b],[{...b,assigned:"claude"}],[{...b,assigned:"gemini"}],[{...b,repo:"other/repo"}],[{...b,ownerHeld:undefined}],[{...b,taskId:"ARN-01"}],[{...b,extra:"x"}]]) assert.equal(reviewBindings(JSON.stringify(bad)),null);
});
test("ARN-176 review board only reads named-owner scoped active/review tasks, held state needs no network",async()=>{
 let calls=0;const f:typeof fetch=async()=>{calls++;throw Error("unexpected")};
 const tasks=[{id:"ARN-900",lane:"review"}];
 const held=await reviewBoard(req,env,tasks,f,now);
 assert.equal(held.get("ARN-900")?.state,"owner_held");
 assert.equal(held.get("ARN-900")?.assigned,"codex");
 assert.equal((await reviewBoard({headers:{"x-acp-password":"synthetic"}},env,tasks,f,now)).size,0);
 assert.equal((await reviewBoard(req,{...env,ACP_REVIEW_READ_TOKEN:""},tasks,f,now)).size,0);
 assert.equal((await reviewBoard(req,env,[{id:"ARN-901",lane:"review"}],f,now)).size,0);
 assert.equal((await reviewBoard(req,env,[{id:"ARN-900",lane:"done"}],f,now)).size,0);
 assert.equal(calls,0);
});
