// ARN-195 (ARN-12 A08): deterministic PDF renderer, same specification as the Word renderer (src/document-deliverable.ts).
//
// Plain PDF 1.4 written by hand: Letter pages, the two built-in Helvetica fonts (no embedded fonts), text only.
// Nothing the model writes becomes PDF syntax: text is escaped into string literals, and there are no links,
// actions, scripts, forms, attachments or images. No dates or IDs are written, so the same content always gives the
// same bytes and the same SHA-256 (a retry finds its earlier upload instead of attaching a duplicate).
import { createHash } from "node:crypto";
import { documentSpec } from "./document-deliverable.ts";

export const PDF_MIME = "application/pdf";

// Helvetica and Helvetica-Bold advance widths (1/1000 em) for ASCII 32-126, from the standard Adobe metrics.
const W = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
const WB = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];
/** Width of a byte above 126: exact for the typographic characters below, else an upper bound for Latin-1 (Æ 1000, æ 889, ¼½¾ 834, the rest at most 778). */
function highWidth(b: number, bold: boolean): number {
  const exact: Record<number, number> = { 0x80: 556, 0x82: bold ? 278 : 222, 0x84: bold ? 500 : 333, 0x85: 1000, 0x91: bold ? 278 : 222, 0x92: bold ? 278 : 222, 0x93: bold ? 500 : 333, 0x94: bold ? 500 : 333, 0x95: 350, 0x96: 556, 0x97: 1000, 0x99: 1000 };
  return exact[b] ?? (b === 198 ? 1000 : b === 230 ? 889 : b >= 188 && b <= 190 ? 834 : 778);
}
// Typographic characters the model often writes, mapped to their WinAnsiEncoding bytes; anything else outside
// Latin-1 becomes "?" rather than a wrong glyph.
const WIN: Record<string, number> = { "€": 0x80, "‚": 0x82, "„": 0x84, "…": 0x85, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97, "™": 0x99 };

/** The text as WinAnsi bytes. */
function winAnsi(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    out.push(WIN[ch] ?? (c >= 32 && c <= 126 ? c : c >= 160 && c <= 255 ? c : 63));
  }
  return out;
}
/** Width in points, from the font's own metrics (never under-counted, so a line never overruns the margin). */
export function width(bytes: number[], size: number, bold: boolean): number {
  const units = bytes.reduce((n, b) => n + (b >= 32 && b <= 126 ? (bold ? WB : W)[b - 32]! : highWidth(b, bold)), 0);
  return (units * size) / 1000;
}
/** A PDF string literal: ( ) and \ escaped, everything outside printable ASCII as octal. */
function literal(bytes: number[]): string {
  return "(" + bytes.map((b) => (b === 40 || b === 41 || b === 92 ? "\\" + String.fromCharCode(b) : b >= 32 && b <= 126 ? String.fromCharCode(b) : "\\" + b.toString(8).padStart(3, "0"))).join("") + ")";
}
/** Greedy word wrap to the column width; a word longer than a line is split. */
function wrap(s: string, size: number, bold: boolean, max: number): number[][] {
  const lines: number[][] = [];
  let line: number[] = [];
  for (const word of s.split(/\s+/).filter(Boolean).map(winAnsi)) {
    const next = line.length ? [...line, 32, ...word] : word;
    if (width(next, size, bold) <= max) { line = next; continue; }
    if (line.length) lines.push(line);
    line = [];
    let rest = word;
    while (width(rest, size, bold) > max) {
      let cut = rest.length - 1;
      while (cut > 1 && width(rest.slice(0, cut), size, bold) > max) cut--;
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    line = rest;
  }
  if (line.length) lines.push(line);
  return lines;
}

const PAGE = { w: 612, h: 792, margin: 72 };

export function renderPdf(input: unknown): { filename: string; mime: typeof PDF_MIME; data: Buffer; sha256: string } {
  const spec = documentSpec(input, "pdf");
  const col = PAGE.w - 2 * PAGE.margin;
  // Lay the text out as [font, size, line] runs, with space before headings and between paragraphs.
  type Run = { bold: boolean; size: number; text: number[]; before: number };
  const runs: Run[] = [];
  const add = (s: string, size: number, bold: boolean, before: number) =>
    wrap(s, size, bold, col).forEach((t, i) => runs.push({ bold, size, text: t, before: i === 0 ? before : 0 }));
  add(spec.title, 20, true, 0);
  for (const sec of spec.sections) {
    add(sec.heading, 14, true, 14);
    for (const p of sec.paragraphs) add(p, 11, false, 6);
  }
  // Paginate top to bottom.
  const pages: string[][] = [[]];
  let y = PAGE.h - PAGE.margin;
  for (const r of runs) {
    const lead = r.size * 1.35;
    if (y - r.before - lead < PAGE.margin && pages[pages.length - 1]!.length) { pages.push([]); y = PAGE.h - PAGE.margin; }
    else y -= r.before;
    y -= lead;
    pages[pages.length - 1]!.push(`BT /${r.bold ? "F2" : "F1"} ${r.size} Tf ${PAGE.margin} ${y.toFixed(2)} Td ${literal(r.text)} Tj ET`);
  }
  // Objects: 1 catalog, 2 page tree, 3-4 fonts, then a page and its content stream for each page.
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${5 + 2 * i} 0 R`).join(" ");
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  for (const [i, lines] of pages.entries()) {
    const stream = lines.join("\n");
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.w} ${PAGE.h}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + 2 * i} 0 R >>`);
    objs.push(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
  }
  let body = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  for (const [i, o] of objs.entries()) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const data = Buffer.from(body, "latin1");
  return { filename: spec.filename, mime: PDF_MIME, data, sha256: createHash("sha256").update(data).digest("hex") };
}
