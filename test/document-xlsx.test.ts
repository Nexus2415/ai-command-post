// ARN-12 A08: Excel spreadsheets through the same verified Linear path as Word and PDF. Fakes only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { column, renderXlsx, safeFormula, XLSX_MIME } from "../src/document-xlsx.ts";
import { documentFormat, linearDocumentCapability, type LinearAttachment, type LinearFilePorts } from "../src/document-linear.ts";

const book = (over: object = {}) => ({ filename: "costs.xlsx", sheets: [{ name: "Costs", rows: [["Item", "USD"], ["Hosting", 0], ["Tools", 12.5], ["Total", { formula: "SUM(B2:B3)" }], ["Ok?", { formula: 'IF(B4<100,"under","over")' }], [null, true]] }], ...over });

/** The stored (uncompressed) zip entries by name. */
function entries(zip: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i + 30 <= zip.length && zip.readUInt32LE(i) === 0x04034b50;) {
    const method = zip.readUInt16LE(i + 8), size = zip.readUInt32LE(i + 18), nameLen = zip.readUInt16LE(i + 26), extra = zip.readUInt16LE(i + 28);
    const name = zip.subarray(i + 30, i + 30 + nameLen).toString();
    const body = zip.subarray(i + 30 + nameLen + extra, i + 30 + nameLen + extra + size);
    out[name] = (method === 8 ? inflateRawSync(body) : body).toString();
    i += 30 + nameLen + extra + size;
  }
  return out;
}

test("renders a deterministic workbook: bold header, numbers, text, booleans, formulas, no macros or links", () => {
  const a = renderXlsx(book()), b = renderXlsx(book());
  assert.equal(a.mime, XLSX_MIME);
  assert.equal(a.sha256, b.sha256);
  const e = entries(a.data);
  assert.deepEqual(Object.keys(e).sort(), ["[Content_Types].xml", "_rels/.rels", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/workbook.xml", "xl/worksheets/sheet1.xml"]);
  const s = e["xl/worksheets/sheet1.xml"]!;
  assert.match(s, /<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">Item<\/t><\/is><\/c>/);
  assert.match(s, /<c r="B3"><v>12.5<\/v><\/c>/);
  assert.match(s, /<c r="B4"><f>SUM\(B2:B3\)<\/f><\/c>/);
  assert.match(s, /<c r="B5"><f>IF\(B4&lt;100,&quot;under&quot;,&quot;over&quot;\)<\/f><\/c>/);
  assert.match(s, /<c r="B6" t="b"><v>1<\/v><\/c>/);
  assert.ok(!/vbaProject|externalLink|hyperlink/i.test(Object.keys(e).join() + Object.values(e).join()));
});

test("column letters", () => assert.deepEqual([0, 25, 26, 29, 701, 702].map(column), ["A", "Z", "AA", "AD", "ZZ", "AAA"]));

test("formulas: only cell maths and the listed functions; nothing that reaches outside the workbook", () => {
  for (const ok of ["SUM(B2:B5)", "ROUND(AVERAGE(B2:B9),2)", "B2*1.08-C2", 'IF(AND(B2>0,C2<>0),"yes","no")', "MAX(A1:A3)/COUNT(A1:A3)"]) assert.equal(safeFormula(ok), true, ok);
  for (const bad of ["=SUM(A1)", "WEBSERVICE(\"http://x\")", "HYPERLINK(\"http://x\",\"x\")", "INDIRECT(A1)", "cmd|' /C calc'!A0", "Sheet2!A1", "SUM(A1", "SUM(A1))", "[book.xlsx]S!A1", "A1:B", "", "x".repeat(201), "IF(A1>0,\"a\u0000b\",\"c\")", "SUM(A1)\u0001", "IF(A1>0,\"\uffff\",\"\")", "SUM(A1)\t+1", "SUM(A1)\u007f", "IF(A1>0,\"\ufffe\",\"\")", "IF(A1>0,\"\ud800\",\"\")", "IF(A1>0,\"\udc00\",\"\")"]) assert.equal(safeFormula(bad), false, bad);
});

test("refuses bad names, sizes, cell types and unsafe formulas", () => {
  const row = (r: unknown[]) => book({ sheets: [{ name: "S", rows: [r] }] });
  for (const bad of [
    book({ filename: "x.csv" }), book({ sheets: [] }), { ...book(), extra: 1 },
    book({ sheets: [{ name: "a/b", rows: [["x"]] }] }), book({ sheets: [{ name: "S", rows: [["x"]] }, { name: "s", rows: [["y"]] }] }),
    row([Infinity]), row([{ formula: "WEBSERVICE(A1)" }]), row([{ f: "SUM(A1)" }]), row([["nested"]]), row(["bad\u0000char"]),
    book({ sheets: [{ name: "S", rows: Array.from({ length: 501 }, () => [1]) }] }), row(Array.from({ length: 31 }, () => 1)),
  ]) assert.throws(() => renderXlsx(bad), /Invalid or unsupported spreadsheet/);
});

test("which tasks ask for a spreadsheet", () => {
  for (const t of ["Put the cost comparison in a spreadsheet", "Product ideas as an Excel workbook", "Price list (XLSX)", "Spreadsheet comparing three marketplaces"]) assert.equal(documentFormat({ title: t }), "xlsx", t);
  assert.equal(documentFormat({ title: "Summarize the data in a spreadsheet as a Word document" }), "docx", "Word asks keep their meaning");
  for (const t of ["Fix the spreadsheet export", "Research spreadsheet tools", "Fix crash when exporting to Excel", "Crash in Excel export", "Formulas wrong in spreadsheet export", "Opens wrong in Excel", "Spreadsheet with merged cells fails to import", "Fix the spreadsheet for invoices"]) assert.equal(documentFormat({ title: t }), null, t);
});

test("an Excel task gets its workbook attached and verified by read-back; other formats refused", async () => {
  const files = new Map<string, Buffer>();
  const attached: LinearAttachment[] = [];
  const ports: LinearFilePorts = {
    async attachments() { return structuredClone(attached); },
    async uploadFile(filename, type, data) { assert.equal(type, XLSX_MIME); const url = `https://uploads.linear.app/ws/${files.size + 1}/${filename}`; files.set(url, Buffer.from(data)); return url; },
    async attachFile(_i, url, title, subtitle) { attached.push({ id: `a${attached.length + 1}`, url, title, subtitle }); return `a${attached.length}`; },
    async downloadFile(url, max) { const b = files.get(url); return b && b.length <= max ? Buffer.from(b) : null; },
  };
  const cap = linearDocumentCapability({ id: "i1", identifier: "ARN-910", title: "Cost comparison as a spreadsheet" }, ports);
  await assert.rejects(cap.create({ filename: "c.pdf", title: "x", sections: [{ heading: "h", paragraphs: ["p"] }] }), /asks for an Excel spreadsheet: the filename must end in \.xlsx/);
  const r = await cap.create(book());
  assert.equal(r.mime, XLSX_MIME);
  assert.match(attached[0]!.subtitle!, /^Excel spreadsheet · \d+ bytes · SHA-256 /);
  assert.equal(await cap.verify(r), true);
  assert.equal((await cap.retrieve("owner")).receipt.filename, "costs.xlsx");
});
