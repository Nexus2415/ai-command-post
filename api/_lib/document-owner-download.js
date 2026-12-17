// ARN-169 candidate read-only owner download handler. Not registered in the live API.
// No database transport/role is supplied by default. Do not enable before owner authorization.
// ARN-288 (ARN-12 A08 slice 3): the four formats the engine writes, each checked on its own terms.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readSession, isSameOrigin } from "./site-auth.js";
const uuid=v=>typeof v==="string"&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
/** Same cap as the engine's MAX_DOCUMENT_BYTES (src/document-linear.ts). */
export const MAX_OWNER_DOCUMENT_BYTES=300000;
const ZIP_START="504b0304",ZIP_END=Buffer.from("504b0506","hex"),PDF_END=Buffer.from("%%EOF");
// An Office Open XML file is a zip: its end record is in the last 22 bytes plus at most a 65,535-byte comment, its
// central directory sits right before that record, and it holds the main part of its own format. Word, Excel and
// PowerPoint share the zip signature, so the main part is what tells them apart.
const zipParts=b=>{
  const at=b.lastIndexOf(ZIP_END);
  if(at<0||at<b.length-22-65535||at+22>b.length||at+22+b.readUInt16LE(at+20)!==b.length)return null;
  const count=b.readUInt16LE(at+10),size=b.readUInt32LE(at+12),start=b.readUInt32LE(at+16);
  if(start+size!==at)return null;
  const names=new Set();
  for(let i=0,o=start;i<count;i++){
    if(o+46>at||b.readUInt32LE(o)!==0x02014b50)return null;
    const n=b.readUInt16LE(o+28),next=o+46+n+b.readUInt16LE(o+30)+b.readUInt16LE(o+32);
    if(next>at)return null;
    names.add(b.subarray(o+46,o+46+n).toString("latin1"));o=next;
  }
  return names.size===count?names:null;
};
const zipWith=main=>b=>zipParts(b)?.has(main)===true;
// A PDF ends with %%EOF, followed by at most a line ending.
const pdfEnds=b=>{const at=b.lastIndexOf(PDF_END);return at>=0&&/^\r?\n?$/.test(b.subarray(at+PDF_END.length).toString("latin1"));};
/** Per extension: the type it is served as, its first four bytes, and how the rest of the file must look. */
export const OWNER_FORMATS=Object.freeze({
  docx:Object.freeze({mime:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",start:ZIP_START,ends:zipWith("word/document.xml")}),
  pdf:Object.freeze({mime:"application/pdf",start:"25504446",ends:pdfEnds}),
  xlsx:Object.freeze({mime:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",start:ZIP_START,ends:zipWith("xl/workbook.xml")}),
  pptx:Object.freeze({mime:"application/vnd.openxmlformats-officedocument.presentationml.presentation",start:ZIP_START,ends:zipWith("ppt/presentation.xml")}),
});
const formatOf=name=>{const m=typeof name==="string"?/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.(docx|pdf|xlsx|pptx)$/.exec(name):null;return m?OWNER_FORMATS[m[1]]:null;};
const equal=(a,b)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};
export function documentOwnerPrincipal(req,env,now=Date.now()){
  const owner=typeof env.ACP_OWNER_EMAIL==="string"?env.ACP_OWNER_EMAIL.trim().toLowerCase():"";
  const s=readSession(req,env,now);
  if(!owner||!s||!equal(s.email.trim().toLowerCase(),owner))return null;
  // Same pseudonymous principal convention as the reviewed Build Mode candidate.
  return createHmac("sha256",env.ACP_SITE_PASSWORD).update("acp-build-owner-v1\u0000"+owner).digest("hex");
}
export async function ownerDocumentDownload(req,env,input,read,now=Date.now()){
  const fail=(status,error)=>({status,body:{error},headers:{"Cache-Control":"no-store"}});
  if(req.method!=="POST")return fail(405,"POST required");
  if(!isSameOrigin(req))return fail(403,"Same-origin request required");
  const principal=documentOwnerPrincipal(req,env,now);
  if(!principal)return fail(401,"Named owner sign-in required");
  if(!input||typeof input!=="object"||Array.isArray(input)||Object.keys(input).sort().join(",")!=="artifactId,projectId,threadId"||![input.artifactId,input.projectId,input.threadId].every(uuid))return fail(400,"Invalid artifact scope");
  if(typeof read!=="function")return fail(503,"Private document retrieval unavailable");
  let row;
  try{row=await read({p_artifact:input.artifactId,p_project:input.projectId,p_thread:input.threadId,p_principal:principal});}catch{return fail(503,"Private document retrieval unconfirmed");}
  if(row?.ok===false)return fail(404,"Document unavailable");
  const r=row?.receipt;
  // The extension picks the format; the receipt's type must be that format's, never another one.
  const f=formatOf(r?.filename);
  if(row?.ok!==true||!r||r.artifactId!==input.artifactId||r.projectId!==input.projectId||r.threadId!==input.threadId||!uuid(r.taskId)||!f||r.mime!==f.mime||!Number.isSafeInteger(r.bytes)||r.bytes<4||r.bytes>MAX_OWNER_DOCUMENT_BYTES||typeof r.sha256!=="string"||!/^[a-f0-9]{64}$/.test(r.sha256)||typeof row.data!=="string"||row.data.length!==4*Math.ceil(r.bytes/3)||!/^[A-Za-z0-9+/]*={0,2}$/.test(row.data))return fail(503,"Document receipt unverified");
  const bytes=Buffer.from(row.data,"base64");
  if(bytes.length!==r.bytes||createHash("sha256").update(bytes).digest("hex")!==r.sha256||bytes.subarray(0,4).toString("hex")!==f.start||!f.ends(bytes))return fail(503,"Document integrity unverified");
  return {status:200,body:bytes,headers:{"Content-Type":f.mime,"Content-Disposition":'attachment; filename="'+r.filename+'"',"Content-Length":String(bytes.length),"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}};
}
