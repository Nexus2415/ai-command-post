// ARN-195 (ARN-12 A08): PDF deliverables through the same verified Linear path as Word documents.
// Fakes only: no real Linear, no models.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { renderPdf, width, PDF_MIME } from "../src/document-pdf.ts";
import { documentFormat, linearDocumentCapability, wantsDocument, type LinearAttachment, type LinearFilePorts } from "../src/document-linear.ts";

const spec = (over: object = {}) => ({ filename: "product-brief.pdf", title: "Synthetic product brief", sections: [{ heading: "Findings", paragraphs: ["Demand looks real (synthetic).", "Price: €9 — “printable” planner…"] }], ...over });

/** Checks the file is well formed: header, every xref offset lands on its object, startxref lands on xref. */
function structure(pdf: Buffer) {
  const s = pdf.toString("latin1");
  assert.ok(s.startsWith("%PDF-1.4\n"));
  assert.ok(s.endsWith("%%EOF\n"));
  const xrefAt = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(s)![1]);
  assert.equal(s.slice(xrefAt, xrefAt + 5), "xref\n");
  const [, count] = /xref\n0 (\d+)\n/.exec(s.slice(xrefAt))!;
  const offsets = [...s.slice(xrefAt).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  assert.equal(offsets.length, Number(count) - 1);
  offsets.forEach((o, i) => assert.equal(s.slice(o, o + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`, `object ${i + 1} offset`));
  for (const m of s.matchAll(/<< \/Length (\d+) >>\nstream\n/g)) assert.equal(s.slice(m.index! + m[0].length + Number(m[1]), m.index! + m[0].length + Number(m[1]) + 10), "\nendstream");
  return s;
}

test("renders a well-formed, deterministic, text-only PDF", () => {
  const a = renderPdf(spec()), b = renderPdf(spec());
  assert.equal(a.mime, PDF_MIME);
  assert.equal(a.sha256, b.sha256, "same content, same bytes");
  assert.equal(a.sha256, createHash("sha256").update(a.data).digest("hex"));
  const s = structure(a.data);
  for (const bad of ["/JS", "/JavaScript", "/URI", "/Launch", "/OpenAction", "/AA", "/EmbeddedFile", "/CreationDate"]) assert.ok(!s.includes(bad), bad);
  assert.match(s, /\(Synthetic product brief\) Tj/);
  assert.match(s, /\\200/, "€ is written as its WinAnsi byte");
  assert.match(s, /\\\(synthetic\\\)/, "parentheses are escaped, never PDF syntax");
});

test("long text wraps and flows onto more pages", () => {
  const long = "word ".repeat(400);
  const r = renderPdf(spec({ sections: Array.from({ length: 8 }, (_, i) => ({ heading: `Part ${i + 1}`, paragraphs: [long] })) }));
  const s = structure(r.data);
  const pages = Number(/\/Count (\d+)/.exec(s)![1]);
  assert.ok(pages >= 4, `pages ${pages}`);
  for (const m of s.matchAll(/72 ([\d.]+) Td/g)) assert.ok(Number(m[1]) >= 72 - 0.01, "no line below the bottom margin");
});

/** Each drawn line as [bold, size, bytes], decoded from its string literal. */
function lines(s: string) {
  return [...s.matchAll(/BT \/(F[12]) ([\d.]+) Tf 72 [\d.]+ Td \(((?:[^\\)]|\\.)*)\) Tj ET/g)].map((m) => {
    const bytes: number[] = [];
    for (let i = 0; i < m[3]!.length; i++) {
      const c = m[3]![i]!;
      if (c !== "\\") { bytes.push(c.charCodeAt(0)); continue; }
      const oct = /^[0-7]{3}/.exec(m[3]!.slice(i + 1));
      if (oct) { bytes.push(parseInt(oct[0], 8)); i += 3; } else bytes.push(m[3]!.charCodeAt(++i));
    }
    return { bold: m[1] === "F2", size: Number(m[2]), bytes };
  });
}

test("every line fits the margins: long words split, wide characters measured", () => {
  const r = renderPdf(spec({ title: "W".repeat(120), sections: [{ heading: "Æ—".repeat(60), paragraphs: ["x".repeat(900), "— … ™ ".repeat(120), "mmmm ".repeat(200)] }] }));
  // Widths come from the Adobe metrics: em dash, ellipsis and trademark are a full em; bold letters are wider.
  for (const b of [0x97, 0x85, 0x99, 198]) assert.equal(width([b], 1000, false), 1000);
  assert.equal(width([105], 1000, true), 278); // bold "i" (regular is 222)
  const ls = lines(structure(r.data));
  assert.ok(ls.length > 20, `lines ${ls.length}`);
  for (const l of ls) assert.ok(width(l.bytes, l.size, l.bold) <= 612 - 144 + 0.01, `line overruns: ${width(l.bytes, l.size, l.bold)}`);
  assert.ok(ls.filter((l) => l.bytes.every((b) => b === 120)).length >= 3, "the 900-character word is split over lines");
});

test("text the built-in font can't show becomes ? instead of a wrong letter", () => {
  const ls = lines(structure(renderPdf(spec({ sections: [{ heading: "Notes", paragraphs: ["Привет 日本 café"] }] })).data));
  assert.deepEqual(Buffer.from(ls.at(-1)!.bytes).toString("latin1"), "?????? ?? caf\xe9");
});

test("same checks as Word: only .pdf names, sizes and the harm check refuse", () => {
  for (const bad of [spec({ filename: "x.docx" }), spec({ filename: "../x.pdf" }), spec({ title: "" }), spec({ sections: [] }), { ...spec(), extra: 1 }]) {
    assert.throws(() => renderPdf(bad), /Invalid or unsupported/);
  }
});

test("which tasks ask for a PDF; mentions of the format don't", () => {
  for (const t of ["Write the product brief as a PDF", "Product brief (PDF)", "PDF guide for new buyers", "Write the summary in a PDF."]) assert.equal(documentFormat({ title: t }), "pdf", t);
  assert.equal(documentFormat({ title: "x", labels: ["PDF"] }), "pdf");
  for (const t of ["Fix the PDF renderer", "Research PDF libraries", "Write tests for pdf output", "Crash when saving in PDF mode", "Convert images to PDF", "Crash when saving in PDF format", "Looks wrong in PDF"]) assert.equal(wantsDocument({ title: t }), false, t);
  assert.equal(documentFormat({ title: "Capability statement as a Word document" }), "docx");
});

function fakeLinear() {
  const files = new Map<string, Buffer>();
  const attached: LinearAttachment[] = [];
  const types: string[] = [];
  const ports: LinearFilePorts = {
    async attachments() { return structuredClone(attached); },
    async uploadFile(filename, contentType, data) { types.push(contentType); const url = `https://uploads.linear.app/ws/${files.size + 1}/${filename}`; files.set(url, Buffer.from(data)); return url; },
    async attachFile(_id, url, title, subtitle) { const id = `att-${attached.length + 1}`; attached.push({ id, url, title, subtitle }); return id; },
    async downloadFile(url, max) { const b = files.get(url); return b && b.length <= max ? Buffer.from(b) : null; },
  };
  return { ports, files, attached, types };
}

test("a PDF task gets its file attached to the Linear task and verified by read-back", async () => {
  const L = fakeLinear();
  const cap = linearDocumentCapability({ id: "i1", identifier: "ARN-901", title: "Product brief as a PDF" }, L.ports);
  const r = await cap.create(spec());
  assert.deepEqual(L.types, [PDF_MIME]);
  assert.equal(r.mime, PDF_MIME);
  assert.match(L.attached[0]!.subtitle!, /^PDF · \d+ bytes · SHA-256 [a-f0-9]{64}$/);
  assert.equal(await cap.verify(r), true);
  const again = await cap.create(spec());
  assert.equal(again.artifactId, r.artifactId, "a retry reuses the same attachment");
  assert.equal(L.files.size, 1);
  assert.equal((await cap.retrieve("owner")).receipt.sha256, r.sha256);
  // Tampered bytes or a wrong format never verify.
  L.files.set(r.url!, Buffer.from("%PDF-tampered"));
  assert.equal(await cap.verify(r), false);
});

test("the file must be the format the task asked for", async () => {
  const L = fakeLinear();
  const pdfTask = linearDocumentCapability({ id: "i1", identifier: "ARN-902", title: "Brief (PDF)" }, L.ports);
  await assert.rejects(pdfTask.create({ ...spec(), filename: "brief.docx" }), /asks for a PDF/);
  const wordTask = linearDocumentCapability({ id: "i2", identifier: "ARN-903", title: "Brief as a Word document" }, L.ports);
  await assert.rejects(wordTask.create(spec()), /asks for a Word document/);
  await assert.rejects(pdfTask.create({ ...spec(), filename: "brief.txt" }), /must end in \.docx, \.pdf, \.xlsx or \.pptx/);
  assert.equal(L.files.size, 0, "nothing uploaded");
  // A Word file attached to the same task (by any route) never finishes the PDF task.
  const docx = await linearDocumentCapability({ id: "i1", identifier: "ARN-902", title: "Write the brief" }, L.ports).create({ ...spec(), filename: "brief.docx" });
  assert.equal(await pdfTask.verify(docx), false);
});
