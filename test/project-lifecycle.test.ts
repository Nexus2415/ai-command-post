import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handle } from "../api/workspace.js";
import { createMemoryStore, createSupabaseStore } from "../api/_lib/workspace-store.js";
const env={ACP_SITE_PASSWORD:"synthetic-password",ACP_WORKSPACE_DB_URL:"https://synthetic.supabase.co",ACP_WORKSPACE_DB_KEY:"synthetic-service-key"};
const headers={"x-acp-password":env.ACP_SITE_PASSWORD,origin:"https://acp.example",host:"acp.example"};
function setup(){
  const store=createMemoryStore();
  const call=(action:string,args:object={},extra:object={})=>handle({method:"POST",headers:{...headers,...extra},body:{action,args}},env,()=>store);
  const create=async(name:string)=>(await call("create_project",{name})).body as any;
  const change=(p:any,archive:boolean,extra:object={})=>call("project_lifecycle",{projectId:p.id,version:p.lifecycle_version,archive,confirmed:true,...extra});
  return {store,call,create,change};
}
test("empty project archive and restore preserve identity, reject stale requests and leave other projects alone",async()=>{
  const {call,create,change}=setup();
  const {project:p}=await create("P");const {project:q}=await create("Other");
  const a=await change(p,true);assert.equal(a.status,200);
  const archived=(a.body as any).project;
  assert.equal(archived.id,p.id);assert.equal(archived.name,p.name);assert.notEqual(archived.lifecycle_version,p.lifecycle_version);
  assert.deepEqual(((await call("list_projects")).body as any).projects.map((x:any)=>x.id),[q.id]);
  assert.deepEqual(((await call("list_archived_projects")).body as any).projects.map((x:any)=>x.id),[p.id]);
  assert.equal((await call("create_thread",{projectId:p.id,title:"T"})).status,404);
  assert.equal((await change(p,true)).status,409);
  const restored=await change(archived,false);assert.equal(restored.status,200);
  const active=(restored.body as any).project;
  assert.equal(active.archived_at,null);assert.equal(active.id,p.id);
  assert.equal((await change(p,true)).status,409,"ABA replay rejected");
  assert.equal((await change(archived,false)).status,409);
  assert.equal(((await call("list_projects")).body as any).projects.length,2);
});
test("archive refuses projects with stored work and does not erase spend or chat history",async()=>{
  const {store,call,create,change}=setup();const {project:p}=await create("Work");
  const t=await store.createThread(p.id,"T","claude");
  await store.addMessage(t.id,{role:"assistant",content:"Synthetic",cost_usd:0.7});
  assert.equal((await change(p,true)).status,409);
  assert.equal((await store.spend(t.id,"2026-01-01")).monthUsd,0.7);
  assert.equal((await store.listMessages(t.id)).length,1);
  assert.equal(((await call("list_projects")).body as any).projects.length,1);
});
test("archive refuses notes, agents and project-scoped connectors",async()=>{
  for(const kind of ["note","agent","connector"]){
    const {store,create,change}=setup();const {project:p}=await create(kind);
    if(kind==="note") await store.addNote(p.id,"Synthetic note");
    if(kind==="agent") await store.addAgent({project_id:p.id,name:"Synthetic",enabled:false});
    if(kind==="connector") await store.addConnector({project_id:p.id,name:"synthetic"});
    assert.equal((await change(p,true)).status,409,kind);
  }
});
test("lifecycle action requires valid confirmation, site authentication and same-origin requests",async()=>{
  const {call,create,change}=setup();const {project:p}=await create("P");
  assert.equal((await change(p,true,{confirmed:false})).status,400);
  assert.equal((await change(p,true,{version:"bad"})).status,400);
  assert.equal((await change(p,true,{archive:"true"})).status,400);
  const args={projectId:p.id,version:p.lifecycle_version,archive:true,confirmed:true};
  assert.equal((await call("project_lifecycle",args,{"x-acp-password":"wrong"})).status,401);
  assert.equal((await call("project_lifecycle",args,{origin:"https://evil.example"})).status,403);
  assert.equal((await call("delete_project",args)).status,400);
});
test("REST lifecycle uses one RPC with expected revision; SQL locks project and refuses nonempty rows",async()=>{
  const id="00000000-0000-4000-8000-000000000001",version="00000000-0000-4000-8000-000000000002";
  const seen:any[]=[];
  const store=createSupabaseStore(env,(async(url:any,init:any)=>{seen.push({url,init});return new Response(JSON.stringify([{status:"stale",project:null}]),{status:200})}) as typeof fetch);
  assert.equal((await store.projectLifecycle(id,version,true)).status,"stale");
  assert.equal(seen.length,1);
  assert.match(String(seen[0].url),/rpc\/ws_project_lifecycle$/);
  assert.deepEqual(JSON.parse(seen[0].init.body),{p_id:id,p_version:version,p_archive:true});
  const sql=readFileSync(new URL("../db/workspace.sql",import.meta.url),"utf8").split("-- ARN-260:")[1]!;
  assert.match(sql,/for update/i);assert.match(sql,/for share/i);assert.match(sql,/p\.lifecycle_version<>p_version/);
  for(const table of ["ws_threads","ws_notes","ws_agents","ws_connectors"]){
    assert.match(sql,new RegExp("exists\\(select 1 from public\\."+table));
    assert.match(sql,new RegExp("on public\\."+table));
  }
  assert.match(sql,/security invoker/);
  assert.match(sql,/revoke all on function public\.ws_project_lifecycle\(uuid,uuid,boolean\) from public,anon,authenticated/);
  assert.doesNotMatch(sql,/delete from/i);
});
