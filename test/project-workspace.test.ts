import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { handle, issueIdFor, PROJECT_ID, TEAM_ID } from "../api/intake.js";
import { workspaceMarker, workspaceRoot } from "../api/_lib/workspace-work.js";
const PID="a1234567-1234-4234-8234-123456789abc", KEY="synthetic-key-1234567890", ID=issueIdFor(KEY);
const env={ACP_SITE_PASSWORD:"synthetic",LINEAR_API_KEY:"synthetic",ACP_DEFAULT_LEAD:"claude",ACP_INTAKE_ALLOWED_LEADS:"claude",ACP_WORKSPACE_DB_URL:"https://synthetic.supabase.co",ACP_WORKSPACE_DB_KEY:"synthetic"};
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
  assert.equal(workspaceRoot({id:ID,title:input.title,description:input.description},env.ACP_SITE_PASSWORD),PID);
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
  const d=workspaceMarker(env.ACP_SITE_PASSWORD,ID,PID)+"\nSynthetic";
  assert.equal(workspaceRoot({id:ID,title:"[Objective] work",description:d},env.ACP_SITE_PASSWORD),PID);
  for(const i of [
    {id:issueIdFor("different-key-123456"),title:"[Objective] work",description:d},
    {id:ID,title:"[Goal] work",description:d},
    {id:ID,title:"[Objective] work",description:"text\n"+d},
    {id:ID,title:"[Objective] work",description:d,parent:{identifier:"ARN-1"}},
  ])assert.equal(workspaceRoot(i,env.ACP_SITE_PASSWORD),null);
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
