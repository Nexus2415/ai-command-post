// ARN-12 A08: deterministic Excel workbook renderer, the third format after Word (ARN-169) and PDF (ARN-195).
//
// A workbook is 1-5 sheets of rows. A cell is text, a number, true/false, empty (null), or a formula written as
// {"formula":"SUM(B2:B5)"}. Formulas may use only cell references, numbers, quoted text, arithmetic and comparison,
// and the functions in FUNCTIONS: nothing that reaches outside the workbook (no WEBSERVICE, HYPERLINK, INDIRECT,
// external links or DDE). The first row of each sheet is bold. No macros, links, dates or IDs, so the same content
// always gives the same bytes and the same SHA-256.
import { createHash } from "node:crypto";
import { harmCheck } from "./policy.ts";
import { text, xml, zip } from "./document-deliverable.ts";

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const XLSX_LIMITS = Object.freeze({ sheets: 5, rows: 500, cols: 30, cells: 5_000, cellChars: 1_000, formulaChars: 200 });
export const FUNCTIONS = Object.freeze(["SUM", "AVERAGE", "MIN", "MAX", "COUNT", "COUNTA", "ROUND", "ABS", "IF", "AND", "OR"]);

type Cell = string | number | boolean | null | { formula: string };

/** Column letters for a 0-based index: 0 → A, 26 → AA. */
export function column(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

const TOKEN = /\s+|[A-Z]{1,3}[1-9]\d{0,4}(?::[A-Z]{1,3}[1-9]\d{0,4})?(?![A-Z(\d])|[A-Z]{2,7}(?=\()|\d+(?:\.\d+)?|"[^"]{0,50}"|<=|>=|<>|[-+*/(),<>=&%^]/y;
/** A formula is safe when it is made only of the allowed pieces and every function is on the list. */
export function safeFormula(f: unknown): f is string {
  if (typeof f !== "string" || !f.trim() || f.length > XLSX_LIMITS.formulaChars || f.startsWith("=")) return false;
  if (/[\u0000-\u001f\u007f\ufffe\uffff\ud800-\udfff]/.test(f)) return false; // control or non-characters would make invalid XML
  TOKEN.lastIndex = 0;
  let depth = 0;
  while (TOKEN.lastIndex < f.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(f);
    if (!m || m.index !== at) return false;
    const t = m[0];
    if (/^[A-Z]{2,7}$/.test(t) && f[TOKEN.lastIndex] === "(" && !FUNCTIONS.includes(t)) return false;
    if (t === "(") depth++;
    if (t === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

const SHEET_NAME = /^[^\[\]:*?\/\\']{1,31}$/;

export function renderXlsx(input: unknown): { filename: string; mime: typeof XLSX_MIME; data: Buffer; sha256: string } {
  const fail = (): never => { throw new Error("Invalid or unsupported spreadsheet specification"); };
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail();
  const x = input as Record<string, unknown>;
  if (Object.keys(x).sort().join(",") !== "filename,sheets" || typeof x["filename"] !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.xlsx$/.test(x["filename"])) return fail();
  const sheets = x["sheets"];
  if (!Array.isArray(sheets) || sheets.length < 1 || sheets.length > XLSX_LIMITS.sheets) return fail();
  const names = new Set<string>();
  const all: string[] = [];
  let cells = 0;
  const parts: string[] = [];
  for (const sh of sheets) {
    if (!sh || typeof sh !== "object" || Array.isArray(sh) || Object.keys(sh).sort().join(",") !== "name,rows") return fail();
    const name = (sh as any).name, rows = (sh as any).rows;
    if (!text(name, 31) || !SHEET_NAME.test(name) || names.has(name.toLowerCase())) return fail();
    names.add(name.toLowerCase());
    all.push(name);
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > XLSX_LIMITS.rows) return fail();
    const out: string[] = [];
    rows.forEach((row: unknown, r: number) => {
      if (!Array.isArray(row) || row.length > XLSX_LIMITS.cols) return fail();
      const cs: string[] = [];
      row.forEach((c: Cell, k: number) => {
        if (++cells > XLSX_LIMITS.cells) return fail();
        const ref = `${column(k)}${r + 1}`, s = r === 0 ? ' s="1"' : "";
        if (c === null) return;
        if (typeof c === "number") { if (!Number.isFinite(c)) fail(); cs.push(`<c r="${ref}"${s}><v>${c}</v></c>`); return; }
        if (typeof c === "boolean") { cs.push(`<c r="${ref}"${s} t="b"><v>${c ? 1 : 0}</v></c>`); return; }
        if (typeof c === "string") { if (!text(c, XLSX_LIMITS.cellChars)) fail(); all.push(c); cs.push(`<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${xml(c)}</t></is></c>`); return; }
        if (c && typeof c === "object" && !Array.isArray(c) && Object.keys(c).join(",") === "formula" && safeFormula(c.formula)) { all.push(c.formula); cs.push(`<c r="${ref}"${s}><f>${xml(c.formula)}</f></c>`); return; }
        fail();
      });
      out.push(`<row r="${r + 1}">${cs.join("")}</row>`);
    });
    parts.push(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${out.join("")}</sheetData></worksheet>`);
  }
  if (harmCheck(all.join("\n"))) return fail();
  const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const sheetNames = (sheets as { name: string }[]).map((s) => s.name);
  const data = zip([
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${parts.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${R}"><sheets>${sheetNames.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets><calcPr fullCalcOnLoad="1"/></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${parts.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${R}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${parts.length + 1}" Type="${R}/styles" Target="styles.xml"/></Relationships>`],
    ["xl/styles.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`],
    ...parts.map((p, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, p]),
  ]);
  return { filename: x["filename"], mime: XLSX_MIME, data, sha256: createHash("sha256").update(data).digest("hex") };
}
