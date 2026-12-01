import assert from "node:assert/strict";
import {test} from "node:test";
import {readReviewCard as sourceReader,type ReviewBinding} from "../src/review-read.ts";
// @ts-ignore plain JS Vercel runtime
import {readReviewCard as runtimeReader} from "../api/_lib/review-runtime.js";
const readReviewCard: typeof sourceReader = runtimeReader as typeof sourceReader;
const sha="a".repeat(40),base="b".repeat(40),repo="Nexus2415/ai-command-post";
const binding:ReviewBinding={taskId:"ARN-900",repo,pr:1,implementer:"claude",assigned:"codex",ownerHeld:false};
const clock=()=>Date.parse("2026-11-29T15:00:00Z");
const p={number:1,title:"ARN-900: fixture",state:"open",merged:false,draft:false,mergeable:true,updated_at:new Date(clock()-1000).toISOString(),
 head:{sha,repo:{full_name:repo}},base:{sha:base,ref:"main",repo:{full_name:repo}}};
const comment={id:10,user:{login:"chatgpt-codex-connector[bot]",type:"Bot",id:199175422},performed_via_github_app:{slug:"chatgpt-codex-connector"},
 issue_url:"https://api.github.com/repos/"+repo+"/issues/1",updated_at:p.updated_at,
 body:"<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 "+JSON.stringify({code_review:{commit_sha:sha,status:"completed",has_any_findings:false,has_unresolved_findings:false},security_review:{commit_sha:null}})+" -->"};
function fixture(opts:{draft?:boolean;missing?:boolean;stale?:boolean;badRepo?:boolean;partial?:boolean;behind?:boolean}={}){
 let prReads=0; const calls:string[]=[];
 const f:typeof fetch=async (raw,init)=>{
  const u=new URL(String(raw));calls.push(u.pathname);assert.equal(u.origin,"https://api.github.com");assert.equal(init?.method,"GET");assert.equal(init?.redirect,"error");
  let data:any;
  if(u.pathname.endsWith("/pulls/1")){prReads++;data={...p,draft:opts.draft??false,head:{...p.head,sha:opts.stale&&prReads>1?"c".repeat(40):sha,repo:{full_name:opts.badRepo?"elsewhere/fork":repo}}};}
  else if(u.pathname.endsWith("/reviews"))data=[];
  else if(u.pathname.endsWith("/comments"))data=[comment];
  else if(u.pathname.endsWith("/actions/runs")){const rows=["validate.yml","arn94-synthetic-workflow.yml"].slice(0,opts.missing?1:2).map((name,i)=>({id:i+1,path:".github/workflows/"+name,event:"pull_request",head_sha:sha,head_repository:{full_name:repo},pull_requests:[{number:1,head:{sha},base:{ref:"main"}}],run_number:1,run_attempt:1,status:"completed",conclusion:"success"}));data={workflow_runs:rows,total_count:rows.length+(opts.partial?1:0)};}
  else if(u.pathname.includes("/compare/"))data={behind_by:opts.behind?1:0};
  else if(u.pathname.endsWith("/git/ref/heads/main"))data={object:{sha:base}};
  else throw Error("unexpected URL");
  return new Response(JSON.stringify(data),{status:200});
 };return {f,calls};
}
test("server review reader verifies exact PR, authenticated Codex, required workflows and current base",async()=>{
 const {f,calls}=fixture();
 const c=await readReviewCard(binding,"synthetic",new Map(),["codex"],f,clock);
 assert.equal(c.state,"ready_for_owner_merge");assert.ok(calls.some(x=>x.includes("/actions/runs")));
});
test("server review reader fails closed on incomplete, changed, fork, draft or behind state",async()=>{
 for(const o of [{draft:true},{missing:true},{stale:true},{badRepo:true},{partial:true},{behind:true}]){
  const c=await readReviewCard(binding,"synthetic",new Map(),["codex"],fixture(o).f,clock);
  assert.equal(c.state,"blocked_unknown",JSON.stringify(o));
 }
 const {f,calls}=fixture();
 assert.equal((await readReviewCard({...binding,repo:"outside/repo"},"synthetic",new Map(),["codex"],f,clock)).state,"blocked_unknown");
 assert.equal((await readReviewCard({...binding,ownerHeld:true},"synthetic",new Map(),["codex"],f,clock)).state,"owner_held");
 assert.equal(calls.length,0);
});

test("Vercel reader and typed reader return identical evidence and requests",async()=>{
 for(const opts of [{},{draft:true},{missing:true},{stale:true},{badRepo:true},{partial:true},{behind:true}]){
  for(const b of [binding,{...binding,ownerHeld:true},{...binding,implementer:"codex"},{...binding,assigned:undefined},{...binding,taskId:"ARN-901"}]){
   const a=fixture(opts),z=fixture(opts);
   const expected=await sourceReader(b,"synthetic",new Map(),["codex"],a.f,clock);
   const actual=await runtimeReader(b,"synthetic",new Map(),["codex"],z.f,clock);
   assert.deepEqual(actual,expected,JSON.stringify({opts,b}));
   assert.deepEqual(z.calls,a.calls);
  }
 }
});
