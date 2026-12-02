// ARN-12 A08: PowerPoint presentations through the same verified Linear path. Fakes only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderPptx, PPTX_MIME } from "../src/document-pptx.ts";
import { documentFormat, linearDocumentCapability, type LinearAttachment, type LinearFilePorts } from "../src/document-linear.ts";

const deck = (over: object = {}) => ({ filename: "deck.pptx", title: "Synthetic deck", slides: [{ title: "Why", bullets: ["A < B & C", "“quoted”"] }, { title: "Ask", bullets: [] }], ...over });
const names = (zip: Buffer) => {
  const out: string[] = [];
  for (let i = 0; zip.readUInt32LE(i) === 0x04034b50;) { const size = zip.readUInt32LE(i + 18), n = zip.readUInt16LE(i + 26); out.push(zip.subarray(i + 30, i + 30 + n).toString()); i += 30 + n + size; }
  return out;
};

test("renders a deterministic, text-only deck: a title slide plus one slide per entry", () => {
  const a = renderPptx(deck()), b = renderPptx(deck());
  assert.equal(a.mime, PPTX_MIME);
  assert.equal(a.sha256, b.sha256);
  const parts = names(a.data);
  assert.deepEqual(parts.filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p)), ["ppt/slides/slide1.xml", "ppt/slides/slide2.xml", "ppt/slides/slide3.xml"]);
  assert.ok(!parts.some((p) => /media|embeddings|vba|notesSlide/i.test(p)), "no media, embedded objects, macros or notes");
  const s = a.data.toString("latin1");
  assert.ok(s.includes("A &lt; B &amp; C"), "text is escaped, never markup");
  assert.ok(!/hlinkClick|r:link=|TargetMode="External"/.test(s), "no links");
});

test("refuses bad names, sizes and shapes", () => {
  const many = Array.from({ length: 21 }, (_, i) => ({ title: `S${i}`, bullets: [] }));
  for (const bad of [deck({ filename: "d.ppt" }), deck({ slides: [] }), deck({ slides: many }), deck({ title: "" }), { ...deck(), notes: "x" },
    deck({ slides: [{ title: "x", bullets: Array(9).fill("b") }] }), deck({ slides: [{ title: "x", bullets: ["x".repeat(401)] }] }), deck({ slides: [{ title: "x" }] })]) {
    assert.throws(() => renderPptx(bad), /Invalid or unsupported presentation/);
  }
});

test("which tasks ask for a deck", () => {
  for (const t of ["Summarize the research as a slide deck", "Pitch as a PowerPoint presentation", "Results (PPTX)", "Slide deck for the owner"]) assert.equal(documentFormat({ title: t }), "pptx", t);
  for (const t of ["Fix the deck export", "Research presentation tools", "Fix crash in presentation mode", "Bug in slides renderer", "Opens wrong in PowerPoint", "Fix the slide deck for mobile"]) assert.equal(documentFormat({ title: t }), null, t);
});

test("a deck task gets its file attached and verified by read-back", async () => {
  const files = new Map<string, Buffer>();
  const attached: LinearAttachment[] = [];
  const ports: LinearFilePorts = {
    async attachments() { return structuredClone(attached); },
    async uploadFile(filename, type, data) { assert.equal(type, PPTX_MIME); const url = `https://uploads.linear.app/ws/${files.size + 1}/${filename}`; files.set(url, Buffer.from(data)); return url; },
    async attachFile(_i, url, title, subtitle) { attached.push({ id: `a${attached.length + 1}`, url, title, subtitle }); return `a${attached.length}`; },
    async downloadFile(url, max) { const b = files.get(url); return b && b.length <= max ? Buffer.from(b) : null; },
  };
  const cap = linearDocumentCapability({ id: "i1", identifier: "ARN-920", title: "Findings as a slide deck" }, ports);
  await assert.rejects(cap.create({ filename: "x.xlsx", sheets: [{ name: "S", rows: [["a"]] }] }), /asks for a PowerPoint presentation/);
  const r = await cap.create(deck());
  assert.match(attached[0]!.subtitle!, /^PowerPoint presentation · /);
  assert.equal(await cap.verify(r), true);
});
