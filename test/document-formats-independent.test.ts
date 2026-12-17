// ARN-12 A08: each file format the engine writes is opened by a reader that shares no code with the renderer.
// - XLSX and PPTX: Python's standard library checks the zip, every XML part, the content types and every relationship.
// - PDF, XLSX and PPTX again with real office readers (poppler's pdftotext, LibreOffice) when they are installed;
//   those tests skip, and say so, where the tools are missing (the CI runner may not have them).
// Fakes only: no network, no models, no Linear.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderPdf } from "../src/document-pdf.ts";
import { renderPptx } from "../src/document-pptx.ts";
import { renderXlsx } from "../src/document-xlsx.ts";

const pdfSpec = {
  filename: "brief.pdf", title: "Synthetic product brief",
  sections: [{ heading: "Findings", paragraphs: ["Demand looks real (synthetic).", "Price: €9 — “printable” planner…", ...Array.from({ length: 8 }, (_, i) => `Paragraph ${i + 1}: ` + "words ".repeat(300))] }],
};
const xlsxSpec = {
  filename: "costs.xlsx",
  sheets: [
    { name: "Costs", rows: [["Item", "USD"], ["Hosting", 0], ["Tools", 12.5], ["Total", { formula: "SUM(B2:B3)" }], ["Ok?", { formula: 'IF(B4<100,"under","over")' }], [null, true]] },
    { name: "Notes", rows: [["A < B & C"]] },
  ],
};
const pptxSpec = { filename: "deck.pptx", title: "Synthetic deck", slides: [{ title: "Why", bullets: ["A < B & C", "“quoted”"] }, { title: "Ask", bullets: [] }] };

// Opens an Office Open XML package with the standard library only and prints what it found as JSON.
const OOXML_CHECK = String.raw`
import sys, io, json, zipfile, posixpath, xml.etree.ElementTree as ET
z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
assert z.testzip() is None, "bad zip entry"
names = set(z.namelist())
docs = {n: ET.fromstring(z.read(n)) for n in names if n.endswith(".xml") or n.endswith(".rels")}
assert len(docs) == len(names), "every part is XML"
CT = "{http://schemas.openxmlformats.org/package/2006/content-types}"
ct = docs["[Content_Types].xml"]
defaults = {d.get("Extension") for d in ct.findall(CT + "Default")}
overrides = {o.get("PartName").lstrip("/") for o in ct.findall(CT + "Override")}
for n in names:
    if n == "[Content_Types].xml": continue
    assert n in overrides or n.rsplit(".", 1)[-1] in defaults, "no content type for " + n
for o in overrides: assert o in names, "content type for a missing part " + o
R = "{http://schemas.openxmlformats.org/package/2006/relationships}"
for n, root in docs.items():
    if not n.endswith(".rels"): continue
    base = posixpath.dirname(posixpath.dirname(n))
    for rel in root.findall(R + "Relationship"):
        assert rel.get("TargetMode") != "External", "external link in " + n
        target = rel.get("Target")
        path = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join(base, target))
        assert path in names, n + " points at a missing part " + path
texts = []
for n in sorted(names):
    if n.endswith(".rels") or n == "[Content_Types].xml": continue
    for el in docs[n].iter():
        if el.tag.endswith("}t") and el.text: texts.append(el.text)
print(json.dumps({"parts": sorted(names), "texts": texts}))
`;

function ooxml(data: Buffer): { parts: string[]; texts: string[] } {
  const r = spawnSync("python3", ["-I", "-c", OOXML_CHECK], { input: data, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

// A reader counts as missing only when its executable isn't found (ENOENT). Any other probe failure means it is
// installed but broken, which must fail the qualification, never skip it.
function installed(cmd: string, args: string[]): boolean {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000 });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return false;
  assert.ok(!r.error && r.status === 0, `${cmd} is installed but its version probe failed: ${r.error?.message ?? r.stderr}`);
  return true;
}
const HAS_PDFTOTEXT = installed("pdftotext", ["-v"]);
const HAS_SOFFICE = installed("soffice", ["--version"]);

function withDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "acp-a08-"));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("XLSX: an independent standard-library reader finds a valid package, every relationship resolved, no external links", () => {
  const out = ooxml(renderXlsx(xlsxSpec).data);
  assert.ok(out.parts.includes("xl/worksheets/sheet2.xml"));
  assert.ok(out.texts.includes("A < B & C") && out.texts.includes("Hosting"), out.texts.join("|"));
});

test("PPTX: an independent standard-library reader finds a valid package, every relationship resolved, no external links", () => {
  const out = ooxml(renderPptx(pptxSpec).data);
  assert.deepEqual(out.parts.filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p)).length, 3);
  for (const t of ["Synthetic deck", "Why", "A < B & C", "“quoted”", "Ask"]) assert.ok(out.texts.includes(t), t);
});

test("PDF: poppler's pdftotext reads every page and the exact text", { skip: HAS_PDFTOTEXT ? false : "pdftotext is not installed here" }, () => {
  withDir((dir) => {
    const file = join(dir, "brief.pdf");
    writeFileSync(file, renderPdf(pdfSpec).data);
    const r = spawnSync("pdftotext", ["-layout", file, "-"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "", "no syntax warnings");
    for (const t of ["Synthetic product brief", "Findings", "Demand looks real (synthetic).", "Price: €9 — “printable” planner…", "Paragraph 8:"]) assert.ok(r.stdout.includes(t), t);
    assert.ok(r.stdout.split("\f").length > 2, "the long text flows onto several pages");
  });
});

test("XLSX: LibreOffice opens the workbook and computes its formulas", { skip: HAS_SOFFICE ? false : "LibreOffice is not installed here" }, () => {
  withDir((dir) => {
    writeFileSync(join(dir, "costs.xlsx"), renderXlsx(xlsxSpec).data);
    const r = spawnSync("soffice", ["--headless", "-env:UserInstallation=file://" + join(dir, "profile"), "--convert-to", "csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,false,false,false,-1", "--outdir", dir, join(dir, "costs.xlsx")], { encoding: "utf8", timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    const csv = readdirSync(dir).filter((n) => n.endsWith(".csv")).sort().map((n) => readFileSync(join(dir, n), "utf8"));
    assert.equal(csv[0], "Item,USD\nHosting,0\nTools,12.5\nTotal,12.5\nOk?,under\n,TRUE\n");
    assert.equal(csv[1], "A < B & C\n");
  });
});

test("PPTX: LibreOffice opens the deck with one page per slide and the exact text", { skip: HAS_SOFFICE && HAS_PDFTOTEXT ? false : "LibreOffice or pdftotext is not installed here" }, () => {
  withDir((dir) => {
    writeFileSync(join(dir, "deck.pptx"), renderPptx(pptxSpec).data);
    const r = spawnSync("soffice", ["--headless", "-env:UserInstallation=file://" + join(dir, "profile"), "--convert-to", "pdf", "--outdir", dir, join(dir, "deck.pptx")], { encoding: "utf8", timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    const text = spawnSync("pdftotext", [join(dir, "deck.pdf"), "-"], { encoding: "utf8" }).stdout;
    const pages = text.split("\f").filter((p) => p.trim());
    assert.equal(pages.length, 3);
    for (const t of ["Synthetic deck", "Why", "“quoted”", "Ask"]) assert.ok(text.includes(t), t);
    assert.match(text, /A ?< ?B ?& ?C/);
  });
});
