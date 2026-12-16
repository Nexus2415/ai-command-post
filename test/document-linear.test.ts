// ARN-169 live path: a task that asks for a Word document gets it attached to its Linear task, verified by read-back.
// Fakes only: no real Linear, no models.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isLinearUpload, linearDocumentCapability, wantsDocument, type LinearAttachment, type LinearFilePorts } from "../src/document-linear.ts";
import { DOCX_MIME } from "../src/document-deliverable.ts";
import { LinearStore } from "../src/linear.ts";
import { runTool, type ToolEnv } from "../src/tools.ts";
import { tick, type Deps } from "../src/orchestrator.ts";
import { loadConfig } from "../src/config.ts";
import { Budget, DEFAULT_RATES } from "../src/budget.ts";
import type { Issue, StateType, TaskStore } from "../src/linear.ts";
import type { ModelClient } from "../src/providers.ts";

const spec = { filename: "capability-statement.docx", title: "Capability statement", sections: [{ heading: "Core work", paragraphs: ["Synthetic text for a test.", "A < B & C"] }] };
const ISSUE = { id: "issue-1", identifier: "ARN-900", title: "Write the brief" };

function fakeLinear() {
  const files = new Map<string, Buffer>();
  const attached = new Map<string, LinearAttachment[]>();
  let n = 0;
  const calls = { uploads: 0, attaches: 0, downloads: 0 };
  const ports: LinearFilePorts = {
    async attachments(issueId) { return structuredClone(attached.get(issueId) ?? []); },
    async uploadFile(filename, contentType, data) {
      assert.equal(contentType, DOCX_MIME);
      calls.uploads++;
      const url = `https://uploads.linear.app/ws/${++n}/${filename}`;
      files.set(url, Buffer.from(data));
      return url;
    },
    async attachFile(issueId, url, title, subtitle) {
      calls.attaches++;
      const a = { id: `att-${++n}`, url, title, subtitle };
      attached.set(issueId, [...(attached.get(issueId) ?? []), a]);
      return a.id;
    },
    async downloadFile(url, max) {
      calls.downloads++;
      const b = files.get(url);
      return b && b.length <= max ? Buffer.from(b) : null;
    },
  };
  return { ports, files, attached, calls };
}

test("only tasks that ask for a Word document get the capability", () => {
  for (const title of ["Write the capability statement as a Word document", "Bid summary (DOCX)", "Draft a word doc for the pilot", "Export notes to a Word file", "Put the plan in a DOCX"]) assert.equal(wantsDocument({ title }), true, title);
  for (const title of ["Fix the dashboard", "Update the docs folder", "Read the word count", "[Claude] Improve docx renderer tests", "Add PDF next to DOCX support", "Word document export button looks wrong"]) assert.equal(wantsDocument({ title }), false, title);
  assert.equal(wantsDocument({ title: "Report", labels: ["DOCX"] }), true);
  assert.equal(wantsDocument({ title: "Report", labels: ["Word document"] }), true);
  assert.equal(wantsDocument({ title: "Report", labels: ["docx-renderer"] }), false);
});

test("the API key only goes to Linear's upload host", () => {
  assert.equal(isLinearUpload("https://uploads.linear.app/a/b.docx"), true);
  for (const u of ["http://uploads.linear.app/a", "https://uploads.linear.app.evil.com/a", "https://evil.com/uploads.linear.app", "https://user:pw@uploads.linear.app/a", "https://uploads.linear.app:8443/a", "nope", 5]) assert.equal(isLinearUpload(u), false, String(u));
});

test("document.create uploads a real DOCX, attaches it to the task, and verifies it by reading it back", async () => {
  const f = fakeLinear();
  const env: ToolEnv = { dryRun: false, policy: { allowPullRequests: false, allowedRepos: [] }, comment: async () => {}, requestApproval: async () => {}, document: linearDocumentCapability(ISSUE, f.ports) };
  const res = await runTool({ tool: "document.create", input: spec }, ["document.create"], env);
  assert.equal(res.ok, true, res.output);
  const out = JSON.parse(res.output);
  assert.match(out.url, /^https:\/\/uploads\.linear\.app\//);
  assert.doesNotMatch(res.output, /Synthetic text/); // the model sees the receipt, not the content
  const [a] = f.attached.get(ISSUE.id)!;
  assert.equal(a!.title, spec.filename);
  const bytes = f.files.get(a!.url)!;
  assert.equal(out.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.match(a!.subtitle!, new RegExp(out.sha256));
  // Opens as a real Word file in an independent reader.
  const py = spawnSync("python3", ["-c", "import sys,io,zipfile,xml.etree.ElementTree as ET\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\nassert z.testzip() is None\nns={'w':'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}\nr=ET.fromstring(z.read('word/document.xml'))\nassert [t.text for t in r.findall('.//w:t',ns)]==['Capability statement','Core work','Synthetic text for a test.','A < B & C']"], { input: bytes });
  assert.equal(py.status, 0, String(py.stderr));
  // Owner retrieval reads back the same bytes.
  const row = await env.document!.retrieve("owner");
  assert.deepEqual(row.data, bytes);
});

test("a retry with the same content reuses the attachment instead of uploading a duplicate", async () => {
  const f = fakeLinear();
  const cap = linearDocumentCapability(ISSUE, f.ports);
  const r1 = await cap.create(spec);
  const r2 = await linearDocumentCapability(ISSUE, f.ports).create(spec); // a resumed run builds a fresh capability
  assert.equal(r2.artifactId, r1.artifactId);
  assert.equal(f.calls.uploads, 1);
  assert.equal(f.calls.attaches, 1);
  await cap.create({ ...spec, title: "Changed" });
  assert.equal(f.calls.uploads, 2, "different content is a new file");
});

test("verify fails when the file was changed, removed, detached, belongs to another task, or Stop everything is on", async () => {
  const f = fakeLinear();
  let stop: string | null = null;
  const cap = linearDocumentCapability(ISSUE, f.ports, async () => stop);
  const r = await cap.create(spec);
  assert.equal(await cap.verify(r), true);
  assert.equal(await cap.verify({ ...r, taskId: "other" }), false);
  assert.equal(await cap.verify({ ...r, sha256: "0".repeat(64) }), false);
  assert.equal(await cap.verify({ ...r, url: "https://evil.example/x.docx" }), false);
  stop = "stopped";
  assert.equal(await cap.verify(r), false);
  await assert.rejects(cap.create({ ...spec, title: "New" }), /stopped/);
  assert.equal(f.calls.uploads, 1, "nothing uploaded while stopped");
  stop = null;
  const bytes = f.files.get(r.url!)!;
  f.files.set(r.url!, Buffer.concat([bytes, Buffer.from("x")]));
  assert.equal(await cap.verify(r), false, "tampered bytes");
  f.files.set(r.url!, bytes);
  f.attached.set(ISSUE.id, []);
  assert.equal(await cap.verify(r), false, "detached");
});

test("bad input and an unexpected upload address attach nothing", async () => {
  const f = fakeLinear();
  const cap = linearDocumentCapability(ISSUE, f.ports);
  await assert.rejects(cap.create({ ...spec, filename: "../x.docx" }));
  await assert.rejects(cap.create({ ...spec, filename: "x.pdf" }));
  const evil = linearDocumentCapability(ISSUE, { ...f.ports, uploadFile: async () => "https://evil.example/x.docx" });
  await assert.rejects(evil.create(spec), /unexpected file address/);
  assert.equal(f.calls.attaches, 0);
});

test("LinearStore uploads with the signed URL (no API key), attaches, and downloads only from Linear with the key", async () => {
  const seen: { url: string; method: string; headers: Record<string, string>; body?: unknown }[] = [];
  let stored: Buffer | null = null;
  const f = (async (url: string, init: any) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body });
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) });
    if (url === "https://api.linear.app/graphql") {
      const q = JSON.parse(init.body).query as string;
      if (q.includes("fileUpload")) return json({ fileUpload: { success: true, uploadFile: { uploadUrl: "https://storage.googleapis.com/signed?x=1", assetUrl: "https://uploads.linear.app/w/1/a.docx", headers: [{ key: "x-goog-meta", value: "1" }] } } });
      if (q.includes("attachmentCreate")) return json({ attachmentCreate: { success: true, attachment: { id: "att-1", url: "https://uploads.linear.app/w/1/a.docx" } } });
      if (q.includes("attachments")) return json({ issue: { attachments: { nodes: [{ id: "att-1", url: "https://uploads.linear.app/w/1/a.docx", title: "a.docx", subtitle: "s" }] } } });
    }
    if (init.method === "PUT") { stored = Buffer.from(init.body); return { ok: true, status: 200 }; }
    if (url.startsWith("https://uploads.linear.app/")) return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => stored! };
    throw new Error("unexpected " + url);
  }) as unknown as typeof fetch;
  const s = new LinearStore("lin_api_test", f);
  const url = await s.uploadFile("a.docx", DOCX_MIME, Buffer.from("PK\u0003\u0004hi"));
  const put = seen.find((x) => x.method === "PUT")!;
  assert.equal(put.url, "https://storage.googleapis.com/signed?x=1");
  assert.equal(put.headers["authorization"], undefined, "no API key to the storage host");
  assert.equal(put.headers["x-goog-meta"], "1");
  assert.equal(await s.attachFile("issue-1", url, "a.docx", "s"), "att-1");
  assert.equal((await s.attachments("issue-1")).length, 1);
  assert.deepEqual(await s.downloadFile(url, 100), Buffer.from("PK\u0003\u0004hi"));
  assert.equal(seen.at(-1)!.headers["authorization"], "lin_api_test");
  const before = seen.length;
  assert.equal(await s.downloadFile("https://evil.example/a.docx", 100), null);
  assert.equal(seen.length, before, "nothing sent to another host");
  assert.equal(await s.downloadFile(url, 3), null, "over the size cap");
});

function issue(over: Partial<Issue>): Issue {
  return { id: "issue-1", identifier: "ARN-900", title: "", description: "", url: "", priority: 3, stateType: "unstarted", stateName: "Todo", labels: [], assignee: null, parentId: null, childIds: [], createdAt: "2026-11-29T00:00:00Z", ...over };
}

async function runEngine(task: Issue, replies: string[], ports: LinearFilePorts) {
  const notes: string[] = [];
  let state: StateType = task.stateType;
  const store: TaskStore = {
    listOpenAndRecent: async () => [{ ...task, stateType: state }],
    getComments: async () => notes.map((body, i) => ({ body, createdAt: new Date(1764000000000 + i * 1000).toISOString() })),
    createIssue: async () => assert.fail("no sub-tasks"),
    comment: async (_id, body) => { notes.push(body); },
    setState: async (_id, _t, s) => { state = s; },
  };
  const prompts: string[] = [];
  const claude: ModelClient = { async chat(m) { prompts.push(m.map((x) => x.content).join("\n")); const text = replies.shift(); if (!text) throw Error("no reply"); return { text, inputTokens: 10, outputTokens: 10 }; } };
  const cfg = loadConfig({ ACP_ACTIVE: "true", ACP_DRY_RUN: "false" });
  const deps: Deps = {
    cfg,
    store,
    clients: { claude },
    budget: new Budget({ capUsd: 0, path: null, rates: { ...DEFAULT_RATES, claude: { inputPerM: 0, outputPerM: 0, freeTier: true } } }),
    log: () => {},
    toolEnv: (i) => ({ dryRun: false, policy: { allowPullRequests: false, allowedRepos: [] }, comment: async () => {}, requestApproval: async () => {}, ...(wantsDocument(i) ? { document: linearDocumentCapability(i, ports) } : {}) }),
  };
  await tick(deps);
  return { notes, state: () => state, prompts };
}

test("engine: a Word-document task is done only with the attached, verified file; the result links it", async () => {
  const f = fakeLinear();
  const r = await runEngine(issue({ title: "[Claude] Write a one-page capability statement as a Word document" }), [JSON.stringify({ tool: "document.create", input: spec }), JSON.stringify({ status: "done", final: "Capability statement written." })], f.ports);
  assert.match(r.prompts[0]!, /document\.create/);
  assert.match(r.prompts[0]!, /asks for a Word document/);
  const result = r.notes.find((n) => /Result \(Claude, done\)/.test(n));
  assert.ok(result, r.notes.join("\n---\n"));
  assert.match(result!, /Verified artifact: capability-statement\.docx/);
  assert.match(result!, /https:\/\/uploads\.linear\.app\//);
  assert.equal(r.state(), "completed");
});

test("engine: claiming done without the document is blocked; other tasks never see the tool", async () => {
  const f = fakeLinear();
  const r = await runEngine(issue({ title: "[Claude] Write the bid summary (DOCX)" }), [JSON.stringify({ status: "done", final: "Done, trust me." })], f.ports);
  assert.ok(r.notes.some((n) => /Result \(Claude, blocked\)/.test(n) && /no confirmed current receipt/.test(n)), r.notes.join("\n---\n"));
  assert.notEqual(r.state(), "completed");
  const plain = await runEngine(issue({ title: "[Claude] Summarize the open tasks" }), [JSON.stringify({ status: "done", final: "Summary." })], f.ports);
  assert.doesNotMatch(plain.prompts[0]!, /document\.create/);
  assert.equal(plain.state(), "completed");
});

test("ARN-220: a planned step titled 'Write the Word document ...' gets the Word tool; fix-it titles still don't", () => {
  for (const title of ["[Writer] Write the Word document qualifying spreadsheet templates for City", "Create a Word document summarizing the research", "Prepare the Word file for the owner"]) assert.equal(wantsDocument({ title }), true, title);
  for (const title of ["Fix crash when exporting the Word document", "Word document export button looks wrong", "Rewrite the word count logic"]) assert.equal(wantsDocument({ title }), false, title);
});
