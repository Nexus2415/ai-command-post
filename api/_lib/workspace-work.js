// Owner-created workspace-to-Linear display linkage. Not an execution grant.
import { createHmac, timingSafeEqual } from "node:crypto";
import { isId } from "./workspace-store.js";
const marker = /^<!-- acp-workspace:v1:([a-f0-9-]{36}):([a-f0-9]{64}) -->$/;
const mac = (secret, issueId, projectId) => createHmac("sha256",secret).update("acp-workspace-display-v1:"+issueId+":"+projectId).digest("hex");
export function workspaceMarker(secret,issueId,projectId){
  if(!secret||!isId(issueId)||!isId(projectId))throw Error("Invalid workspace link");
  return "<!-- acp-workspace:v1:"+projectId.toLowerCase()+":"+mac(secret,issueId.toLowerCase(),projectId.toLowerCase())+" -->";
}
export function workspaceRoot(issue,secret){
  if(!secret||!isId(issue?.id)||typeof issue?.description!=="string"||issue.parent?.identifier||! /^\s*\[Objective\]/i.test(issue.title||""))return null;
  const line=issue.description.split("\n")[0], m=marker.exec(line);
  if(!m||!isId(m[1]))return null;
  const expected=mac(secret,issue.id.toLowerCase(),m[1]);
  return timingSafeEqual(Buffer.from(m[2],"hex"),Buffer.from(expected,"hex"))?m[1]:null;
}
