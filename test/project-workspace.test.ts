import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { handle, issueIdFor, PROJECT_ID, TEAM_ID } from "../api/intake.js";
import { handle as consoleHandle } from "../api/console.js";
import { workspaceMarker, workspaceRoot, workspaceLinkKeys } from "../api/_lib/workspace-work.js";
const PID="a1234567-1234-4234-8234-123456789abc", KEY="synthetic-key-1234567890", ID=issueIdFor(KEY);
const env={ACP_SITE_PASSWORD:"synthetic",ACP_WORKSPACE_LINK_SECRET:"s".repeat(32),LINEAR_API_KEY:"synthetic",ACP_DEFAULT_LEAD:"claude",ACP_INTAKE_ALLOWED_LEADS:"claude",ACP_WORKSPACE_DB_URL:"https://synthetic.supabase.co",ACP_WORKSPACE_DB_KEY:"synthetic"};
const req=(body:object)=>({method:"POST",headers:{"x-acp-password":"synthetic",origin:"https://acp.example",host:"acp.example"},body});
const body={intent:"objective",text:"Build a synthetic workbook",workspaceProjectId:PID,idempotencyKey:KEY};
test("project work uses fixed intake scope and signs an opaque association, never exports project name or notes",async()=>{
  let input:any;
  const f=(async (url:any,init:any)=>{
    const u=String(url);
    if(u.includes("/ws_projects?")) return Response.json([{id:PID,name:"private project name"}]);
    if(u.includes("/ws_control?")) return Response.json([{stopped:false}]);
    input=JSON.parse(init.body).variables.input;
    return Response.json({data:{issueCreate:{success:true,issue:{id:ID,identifier:"ARN-99",url:"https://linear.app/x/ARN-99"}}}});
  }) as typeof fetch;
  assert.equal((await handle(req(body),env,f)).status,201);
  assert.equal(input.teamId,TEAM_ID);assert.equal(input.projectId,PROJECT_ID);
  assert.equal(workspaceRoot({id:ID,title:input.title,description:input.description},env.ACP_WORKSPACE_LINK_SECRET),PID);
  assert.doesNotMatch(input.description,/private project name/);
  assert.match(input.description,/Build a synthetic workbook/);
});
test("missing project, stopped or unknown control and unauthorized lead never file work",async()=>{
  for(const mode of ["missing","stopped","unknown","read-error","lead"]){
    let writes=0;
    const f=(async(url:any)=>{
      const u=String(url);
      if(u.includes("/ws_projects?"))return Response.json(mode==="missing"?[]:[{id:PID}]);
      if(u.includes("/ws_control?")){
        if(mode==="read-error")return new Response("error",{status:500});
        return Response.json(mode==="unknown"?[]:[{stopped:mode==="stopped"}]);
      }
      writes++;throw Error("must not file");
    }) as typeof fetch;
    assert.ok((await handle(req(body),mode==="lead"?{...env,ACP_INTAKE_ALLOWED_LEADS:""}:env,f)).status>=400);
    assert.equal(writes,0,mode);
  }
});
test("signed root rejects copied or forged links and non-objectives",()=>{
  const d=workspaceMarker(env.ACP_WORKSPACE_LINK_SECRET,ID,PID)+"\nSynthetic";
  assert.equal(workspaceRoot({id:ID,title:"[Objective] work",description:d},env.ACP_WORKSPACE_LINK_SECRET),PID);
  for(const i of [
    {id:issueIdFor("different-key-123456"),title:"[Objective] work",description:d},
    {id:ID,title:"[Goal] work",description:d},
    {id:ID,title:"[Objective] work",description:"text\n"+d},
    {id:ID,title:"[Objective] work",description:d,parent:{identifier:"ARN-1"}},
  ])assert.equal(workspaceRoot(i,env.ACP_WORKSPACE_LINK_SECRET),null);
});
test("activity follows signed root and reported lineage, not title or another project",()=>{
  const context:any={};runInNewContext(readFileSync(new URL("../dashboard/work.js",import.meta.url),"utf8"),context);
  const tasks=[{id:"ARN-3",parent:"ARN-2"},{id:"ARN-2",objectiveLink:"ARN-1"},{id:"ARN-1",workspaceProjectId:PID},{id:"ARN-4",title:"same project title"},{id:"ARN-5",workspaceProjectId:"different",parent:"ARN-1"},{id:"ARN-6",parent:"ARN-5"}].map(i=>({...i,lane:"queued",kind:"task"}));
  assert.deepEqual(Array.from(context.ACPWork.projectTasks({issues:tasks},PID),(i:any)=>i.id).sort(),["ARN-1","ARN-2","ARN-3"]);
});
test("primary workspace has one explicit work prompt, activity, stop and optional conversations",()=>{
  const html=readFileSync(new URL("../dashboard/workspace.html",import.meta.url),"utf8");
  for(const id of ["pList","projectWorkForm","projectPrompt","projectStart","projectWorkList","projectFresh","stopSwitch","chatSection","aPanel"])assert.match(html,new RegExp('id="'+id+'"'));
  const js=readFileSync(new URL("../dashboard/workspace.js",import.meta.url),"utf8");
  assert.match(js,/intent:"objective",text,idempotencyKey:draft.key,workspaceProjectId:id/);
  assert.match(js,/window.confirm\("Start this objective/);
  assert.match(js,/Execution has not been verified/);
});

test("password rotation preserves associations and historical signing keys verify older roots",()=>{
  const row={id:ID,title:"[Objective] work",description:workspaceMarker(env.ACP_WORKSPACE_LINK_SECRET,ID,PID)};
  assert.equal(workspaceRoot(row,workspaceLinkKeys({...env,ACP_SITE_PASSWORD:"rotated"}).verify),PID);
  assert.equal(workspaceRoot(row,workspaceLinkKeys({...env,ACP_WORKSPACE_LINK_SECRET:"t".repeat(32),ACP_WORKSPACE_LINK_PREVIOUS_KEYS:env.ACP_WORKSPACE_LINK_SECRET}).verify),PID);
  assert.equal(workspaceRoot(row,workspaceLinkKeys({...env,ACP_WORKSPACE_LINK_SECRET:""}).verify),null);
});
test("lost receipt can be resolved by read-only exact issue UUID and signed project association",async()=>{
  const request=req({action:"workspace_submission",workspaceProjectId:PID,idempotencyKey:KEY});
  let calls=0;
  const f=(async (_url:any,init:any)=>{
    calls++;
    const {query,variables}=JSON.parse(init.body);
    assert.match(query,/query WorkspaceSubmission/);
    assert.equal(variables.id,ID);
    return Response.json({data:{issue:{id:ID,identifier:"ARN-99",title:"[Objective] work",description:workspaceMarker(env.ACP_WORKSPACE_LINK_SECRET,ID,PID),team:{id:TEAM_ID},project:{id:PROJECT_ID},parent:null}}});
  }) as typeof fetch;
  assert.deepEqual((await consoleHandle(request,env,f)).body,{identifier:"ARN-99",workspaceProjectId:PID,associationVerified:true});
  assert.equal((await consoleHandle(req({...request.body,workspaceProjectId:"b1234567-1234-4234-8234-123456789abc"}),env,f)).status,409);
  assert.equal(calls,2);
});

test("workspace linking never uses an engine credential or login password",()=>{
  const key="e".repeat(32);
  assert.deepEqual(workspaceLinkKeys({ACP_PROVENANCE_SECRET:key,ACP_SITE_PASSWORD:"p".repeat(32)}),{current:null,verify:[]});
  assert.deepEqual(workspaceLinkKeys({ACP_WORKSPACE_LINK_SECRET:key,ACP_PROVENANCE_SECRET:key,ACP_WORKSPACE_LINK_PREVIOUS_KEYS:key}),{current:null,verify:[]});
});

test("pre-write prompt rejection is explicit but a lost issue-create receipt remains uncertain",async()=>{
  let calls=0;
  const f=(async(url:any)=>{
    calls++;
    if(String(url).includes("/ws_projects?"))return Response.json([{id:PID}]);
    if(String(url).includes("/ws_control?"))return Response.json([{stopped:false}]);
    throw Error("synthetic connection lost");
  }) as typeof fetch;
  const tooLarge=await handle(req({...body,text:"字".repeat(3000)}),env,f);
  assert.equal(tooLarge.status,413);
  assert.equal((tooLarge.body as any).issueCreateAttempted,false);
  assert.equal(calls,0);
  const lost=await handle(req(body),env,f);
  assert.equal(lost.status,502);
  assert.notEqual((lost.body as any).issueCreateAttempted,false);
  assert.equal(calls,3);
});
test("guarded project selection resynchronizes Start work after clearing busy",async()=>{
  const js=readFileSync(new URL("../dashboard/workspace.js",import.meta.url),"utf8");
  const start=js.indexOf("  const guard ="),end=js.indexOf("\n  function toggle",start);
  assert.ok(start>=0&&end>start);
  const context:any={busy:false,states:[],say:()=>{},syncProjectStart(){context.states.push(context.busy);}};
  runInNewContext(js.slice(start,end)+"\nthis.run=guard(async()=>{this.states.push(busy);});",context);
  await context.run();
  assert.deepEqual(context.states,[true,false]);
});
test("first definitive rejection releases the draft but an earlier unknown submission retains its key",async()=>{
  const js=readFileSync(new URL("../dashboard/workspace.js",import.meta.url),"utf8");
  const start=js.indexOf('$("projectWorkForm").addEventListener("submit"'),end=js.indexOf('$("projectResolve").addEventListener',start);
  assert.ok(start>=0&&end>start);
  for(const prior of [false,true]){
    const elements:any={};
    const draft={text:"test",key:"original-key",message:""};
    const workDrafts=new Map(prior?[[PID,draft]]:[]);
    const context:any={projectId:PID,projectName:"Synthetic",busy:false,halted:false,workOverview:{workspaceLinkReady:true},workDrafts,crypto:{randomUUID:()=>"fresh-key"},window:{confirm:()=>true,ACPWork:{validIssueId:()=>false}},say:()=>{},syncProjectStart:()=>{},AbortSignal,fetch:async()=>Response.json({error:"Too large",issueCreateAttempted:false},{status:413}),$: (id:string)=>elements[id]??=({value:"test",addEventListener:(_e:string,fn:any)=>{context.submit=fn;}})};
    runInNewContext(js.slice(start,end),context);
    await context.submit({preventDefault(){}});
    assert.equal((workDrafts.get(PID) as any).key,prior?"original-key":undefined);
    assert.equal(elements.projectPrompt.readOnly,prior);
    assert.equal(elements.projectResolve.hidden,!prior);
  }
});
