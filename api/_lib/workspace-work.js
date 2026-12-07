// Owner-created workspace-to-Linear display linkage. Not an execution grant.
import { createHmac, timingSafeEqual } from "node:crypto";
import { isId } from "./workspace-store.js";
// Dedicated display-link key only. Never fall back to the engine provenance or login credential.
export function workspaceLinkKeys(env){
  const current=String(env.ACP_WORKSPACE_LINK_SECRET||"").trim();
  const forbidden=new Set([env.ACP_SITE_PASSWORD,env.ACP_PROVENANCE_SECRET,env.ACP_PROVENCE_SECRET].map(x=>String(x||"").trim()).filter(Boolean));
  const usable=k=>k.length>=32&&!forbidden.has(k);
  const old=String(env.ACP_WORKSPACE_LINK_PREVIOUS_KEYS||"").split(",").map(s=>s.trim()).filter(usable).slice(0,8);
  return {current:usable(current)?current:null,verify:[...new Set([current,...old].filter(usable))]};
}
const marker = /^<!-- acp-workspace:v1:([a-f0-9-]{36}):([a-f0-9]{64}) -->$/;
const mac = (secret, issueId, projectId) => createHmac("sha256",secret).update("acp-workspace-display-v1:"+issueId+":"+projectId).digest("hex");
export function workspaceMarker(secret,issueId,projectId){
  if(!secret||!isId(issueId)||!isId(projectId))throw Error("Invalid workspace link");
  return "<!-- acp-workspace:v1:"+projectId.toLowerCase()+":"+mac(secret,issueId.toLowerCase(),projectId.toLowerCase())+" -->";
}
export function workspaceRoot(issue,secret){
  const keys=Array.isArray(secret)?secret:[secret];
  if(!keys.some(Boolean)||!isId(issue?.id)||typeof issue?.description!=="string"||issue.parent?.identifier||! /^\s*\[Objective\]/i.test(issue.title||""))return null;
  const line=issue.description.split("\n")[0], m=marker.exec(line);
  if(!m||!isId(m[1]))return null;
  return keys.some(k=>k&&timingSafeEqual(Buffer.from(m[2],"hex"),Buffer.from(mac(k,issue.id.toLowerCase(),m[1]),"hex")))?m[1]:null;
}
