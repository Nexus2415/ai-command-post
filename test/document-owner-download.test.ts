import assert from "node:assert/strict";
import { test } from "node:test";
import { makeSessionToken, SESSION_COOKIE } from "../api/_lib/site-auth.js";
import { documentOwnerPrincipal, ownerDocumentDownload } from "../api/_lib/document-owner-download.js";
import { renderDocx } from "../src/document-deliverable.ts";
const id=(n:number)=>"bbbbbbbb-bbbb-bbbb-bbbb-"+String(n).padStart(12,"0");
const now=1000000000, env={ACP_SITE_PASSWORD:"synthetic-password",ACP_OWNER_EMAIL:"owner@example.invalid"};
const req=(email="owner@example.invalid")=>({method:"POST",headers:{host:"example.invalid",origin:"https://example.invalid",cookie:SESSION_COOKIE+"="+makeSessionToken(env,email,false,now)}});
const scope={artifactId:id(1),projectId:id(2),threadId:id(3)};
const file=renderDocx({filename:"verified.docx",title:"Synthetic report",sections:[{heading:"Summary",paragraphs:["Private document."]}]});
const receipt={...scope,taskId:id(4),filename:file.filename,mime:file.mime,bytes:file.data.length,sha256:file.sha256};
test("candidate named-owner download returns only exact scoped verified bytes, no-store and attachment",async()=>{
  const r=await ownerDocumentDownload(req(),env,scope,async (a:Record<string,string>)=>{
    assert.deepEqual(a,{p_artifact:scope.artifactId,p_project:scope.projectId,p_thread:scope.threadId,p_principal:documentOwnerPrincipal(req(),env,now)});
    return {ok:true,receipt,data:file.data.toString("base64")};
  },now);
  assert.equal(r.status,200);assert.deepEqual(r.body,file.data);assert.equal(r.headers["Cache-Control"],"no-store");
  assert.ok("Content-Disposition" in r.headers);
  assert.equal(r.headers["Content-Disposition"],'attachment; filename="verified.docx"');
});
test("candidate owner download rejects anonymous, password-only, other owner, cross-site, expired and forged scopes before any read",async()=>{
  let calls=0;const read=async()=>{calls++;return {ok:false};};
  const cases=[{...req(),headers:{host:"example.invalid",origin:"https://example.invalid","x-acp-password":env.ACP_SITE_PASSWORD}},req("other@example.invalid"),{...req(),headers:{...req().headers,origin:"https://other.invalid"}}];
  for(const r of cases)assert.notEqual((await ownerDocumentDownload(r,env,scope,read,now)).status,200);
  assert.equal((await ownerDocumentDownload(req(),env,scope,read,now+86400000)).status,401);
  assert.equal((await ownerDocumentDownload(req(),{...env,ACP_OWNER_EMAIL:""},scope,read,now)).status,401);
  assert.equal((await ownerDocumentDownload(req(),env,{...scope,principal:"forged"},read,now)).status,400);
  assert.equal(calls,0);
  assert.equal((await ownerDocumentDownload(req(),env,scope,undefined,now)).status,503);
});
test("candidate owner download refuses incorrect scope, altered bytes, malicious filename and unavailable storage",async()=>{
  const good={ok:true,receipt,data:file.data.toString("base64")};
  for(const row of [{...good,receipt:{...receipt,threadId:id(99)}},{...good,receipt:{...receipt,filename:"../x.docx"}},{...good,data:Buffer.from("wrong").toString("base64")},{ok:false},null]){
    const r=await ownerDocumentDownload(req(),env,scope,async()=>row,now);
    assert.notEqual(r.status,200);assert.equal(Buffer.isBuffer(r.body),false);
  }
  assert.equal((await ownerDocumentDownload(req(),env,scope,async()=>{throw Error("unavailable");},now)).status,503);
});

// ARN-288 (ARN-12 A08 slice 3): each engine format, served on its own terms and checked one at a time.
test("owner download serves each engine format with its own type, and its checks match the engine's", async () => {
  const { OWNER_FORMATS, MAX_OWNER_DOCUMENT_BYTES } = await import("../api/_lib/document-owner-download.js");
  const { DOCX_MIME } = await import("../src/document-deliverable.ts");
  const { PDF_MIME, renderPdf } = await import("../src/document-pdf.ts");
  const { XLSX_MIME, renderXlsx } = await import("../src/document-xlsx.ts");
  const { PPTX_MIME, renderPptx } = await import("../src/document-pptx.ts");
  const { MAX_DOCUMENT_BYTES } = await import("../src/document-linear.ts");
  assert.deepEqual(Object.fromEntries(Object.entries(OWNER_FORMATS).map(([k, v]) => [k, (v as { mime: string }).mime])), { docx: DOCX_MIME, pdf: PDF_MIME, xlsx: XLSX_MIME, pptx: PPTX_MIME });
  assert.equal(MAX_OWNER_DOCUMENT_BYTES, MAX_DOCUMENT_BYTES);
  const files = [
    file,
    renderPdf({ filename: "brief.pdf", title: "Synthetic brief", sections: [{ heading: "Findings", paragraphs: ["Private PDF."] }] }),
    renderXlsx({ filename: "costs.xlsx", sheets: [{ name: "Costs", rows: [["Item", "USD"], ["Tools", 12.5], ["Total", { formula: "SUM(B2:B2)" }]] }] }),
    renderPptx({ filename: "deck.pptx", title: "Synthetic deck", slides: [{ title: "Why", bullets: ["Private slide."] }] }),
  ];
  for (const f of files) {
    const rec = { ...scope, taskId: id(4), filename: f.filename, mime: f.mime, bytes: f.data.length, sha256: f.sha256 };
    const r = await ownerDocumentDownload(req(), env, scope, async () => ({ ok: true, receipt: rec, data: f.data.toString("base64") }), now);
    assert.equal(r.status, 200, f.filename);
    assert.deepEqual(r.body, f.data);
    const h = r.headers as Record<string, string>;
    assert.equal(h["Content-Type"], f.mime);
    assert.equal(h["Content-Disposition"], `attachment; filename="${f.filename}"`);
    assert.equal(h["X-Content-Type-Options"], "nosniff");
  }
});

test("owner download refuses a file whose name, type, first bytes or ending don't all name the same format", async () => {
  const { renderPdf } = await import("../src/document-pdf.ts");
  const { renderXlsx } = await import("../src/document-xlsx.ts");
  const { createHash } = await import("node:crypto");
  const pdf = renderPdf({ filename: "brief.pdf", title: "Synthetic brief", sections: [{ heading: "Findings", paragraphs: ["Private PDF."] }] });
  const xlsx = renderXlsx({ filename: "costs.xlsx", sheets: [{ name: "Costs", rows: [["Item", "USD"]] }] });
  const row = (filename: string, mime: string, data: Buffer) => ({
    ok: true, receipt: { ...scope, taskId: id(4), filename, mime, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") }, data: data.toString("base64"),
  });
  const cut = (b: Buffer, n: number) => b.subarray(0, b.length - n);
  const cases: [string, ReturnType<typeof row>][] = [
    ["PDF bytes named as Word", row("brief.docx", file.mime, pdf.data)],
    ["PDF bytes typed as Word", row("brief.pdf", file.mime, pdf.data)],
    ["Excel bytes named as PDF", row("costs.pdf", pdf.mime, xlsx.data)],
    ["Word named as Excel", row("verified.xlsx", xlsx.mime, file.data)],
    ["Excel named as PowerPoint", row("costs.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", xlsx.data)],
    ["truncated PDF", row("brief.pdf", pdf.mime, cut(pdf.data, 8))],
    ["PDF with bytes after the end marker", row("brief.pdf", pdf.mime, Buffer.concat([pdf.data, Buffer.from("<script>")]))],
    ["truncated spreadsheet", row("costs.xlsx", xlsx.mime, cut(xlsx.data, 10))],
    ["spreadsheet with bytes appended", row("costs.xlsx", xlsx.mime, Buffer.concat([xlsx.data, Buffer.from("trailing")]))],
    ["unknown extension", row("costs.csv", "text/csv", xlsx.data)],
    ["uppercase extension", row("costs.XLSX", xlsx.mime, xlsx.data)],
    ["over the engine's size cap", row("big.pdf", pdf.mime, Buffer.concat([Buffer.from("%PDF"), Buffer.alloc(300_001), Buffer.from("%%EOF\n")]))],
  ];
  for (const [what, r] of cases) {
    const out = await ownerDocumentDownload(req(), env, scope, async () => r, now);
    assert.equal(out.status, 503, what);
    assert.equal(Buffer.isBuffer(out.body), false, what);
  }
  // The stored text must be exactly the base64 of the receipt's bytes: no padding tricks or stray characters.
  const good = row("brief.pdf", pdf.mime, pdf.data);
  for (const data of [good.data + "AAAA", good.data.slice(0, -4), "*" + good.data.slice(1)]) {
    assert.equal((await ownerDocumentDownload(req(), env, scope, async () => ({ ...good, data }), now)).status, 503);
  }
});

test("owner download checks the whole zip, not only its directory (Codex review of #235)", async () => {
  const { renderXlsx } = await import("../src/document-xlsx.ts");
  const { createHash } = await import("node:crypto");
  const xlsx = renderXlsx({ filename: "costs.xlsx", sheets: [{ name: "Costs", rows: [["Item", "USD"]] }] });
  const pptxMime = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  const row = (filename: string, mime: string, data: Buffer) => ({
    ok: true, receipt: { ...scope, taskId: id(4), filename, mime, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") }, data: data.toString("base64"),
  });
  const eocd = (b: Buffer) => b.lastIndexOf(Buffer.from("504b0506", "hex"));
  const centralEntries = (b: Buffer) => {
    const out: { at: number; name: string }[] = [];
    for (let o = b.readUInt32LE(eocd(b) + 16), i = 0; i < b.readUInt16LE(eocd(b) + 10); i++) {
      const n = b.readUInt16LE(o + 28);
      out.push({ at: o, name: b.subarray(o + 46, o + 46 + n).toString("latin1") });
      o += 46 + n + b.readUInt16LE(o + 30) + b.readUInt16LE(o + 32);
    }
    return out;
  };
  // Same length rename in the central directory only: the archive still holds a workbook, not a presentation.
  const renamed = Buffer.from(xlsx.data);
  const wb = centralEntries(renamed).find((e) => e.name === "xl/workbook.xml")!;
  const fake = Buffer.from("ppt/presentation.xml".slice(0, "xl/workbook.xml".length));
  fake.copy(renamed, wb.at + 46);
  // A central entry pointing past the end of the file.
  const outOfRange = Buffer.from(xlsx.data);
  outOfRange.writeUInt32LE(0x7fffffff, centralEntries(outOfRange)[1]!.at + 42);
  // A flipped byte inside a part: sizes and offsets are fine, the CRC is not.
  const flipped = Buffer.from(xlsx.data);
  flipped[200] = flipped[200]! ^ 0xff;
  // The workbook relabelled as a presentation in both headers: the main part is missing from [Content_Types].xml.
  const both = Buffer.from(xlsx.data.toString("latin1").split("xl/workbook.xml").join("ppt/presentati"), "latin1");
  const cases: [string, ReturnType<typeof row>][] = [
    ["central directory renamed", row("costs.xlsx", xlsx.mime, renamed)],
    ["local header offset past the file", row("costs.xlsx", xlsx.mime, outOfRange)],
    ["part bytes don't match their CRC", row("costs.xlsx", xlsx.mime, flipped)],
    ["workbook relabelled in both headers, served as PowerPoint", row("costs.pptx", pptxMime, both)],
  ];
  for (const [what, r] of cases) {
    const out = await ownerDocumentDownload(req(), env, scope, async () => r, now);
    assert.equal(out.status, 503, what);
    assert.equal(Buffer.isBuffer(out.body), false, what);
  }
});
