// ARN-169, live path: the engine's Word documents land on the Linear task itself, as a private file attachment.
//
// ChatGPT's #155 built the DOCX renderer and the `document.create` tool, but nothing in the live engine supplied a
// place to keep the file (its workspace-database storage needs SQL, a role grant and an owner-email setting that
// aren't in place). Linear already is the engine's task store and its uploads are private to the workspace (reading
// one needs the API key), so a task's document is uploaded there and attached to that task. Nothing new to set up.
//
// Rules, all in code:
// - Only a task that asks for a Word document gets the capability (`wantsDocument`); every other task is unchanged.
// - Bytes come only from the deterministic renderer (no macros, links or model-supplied paths), size-capped.
// - Stop everything is checked before writing and before every read-back.
// - "Done" needs the file read back from Linear with the same SHA-256 and still attached to this task.
// - A retry with the same content reuses the attachment it finds (matched by SHA-256) instead of uploading again.
// - The API key is only ever sent to Linear's own hosts.
import { createHash } from "node:crypto";
import { DOCX_MIME, renderDocx, type DocumentCapability, type DocumentMime, type DocumentReceipt, type DocumentRow } from "./document-deliverable.ts";
import { PDF_MIME, renderPdf } from "./document-pdf.ts";
import { renderXlsx, XLSX_MIME } from "./document-xlsx.ts";
import { PPTX_MIME, renderPptx } from "./document-pptx.ts";
import type { StopCheck } from "./stop-switch.ts";

export interface LinearAttachment { id: string; url: string; title: string; subtitle: string | null }

/** What the capability needs from Linear. LinearStore implements it; tests use a fake. */
export interface LinearFilePorts {
  attachments(issueId: string): Promise<LinearAttachment[]>;
  /** Uploads bytes privately and returns the file's https://uploads.linear.app/... address. */
  uploadFile(filename: string, contentType: string, data: Buffer): Promise<string>;
  /** Attaches a URL to the issue and returns the attachment id. */
  attachFile(issueId: string, url: string, title: string, subtitle: string): Promise<string>;
  /** Reads an uploaded file back with the API key; null when it's missing or larger than maxBytes. */
  downloadFile(url: string, maxBytes: number): Promise<Buffer | null>;
}

export const MAX_DOCUMENT_BYTES = 300_000;
// Phrases that ask for a file ("as a Word document", "(DOCX)"), not ones that merely mention the format
// ("fix the docx renderer"), so an engineering task is never told it must produce a document.
// ARN-195: the same for a PDF ("as a PDF", "(PDF)", "PDF report for ..."), never "fix the PDF renderer".
// PDF, Excel and PowerPoint asks count only as "as a X", "into a X" or "in a X" at the end of the title or a clause,
// so engineering titles ("Crash when saving in PDF mode", "Fix crash when exporting to Excel", "Opens wrong in
// PowerPoint") never turn into a document task.
const PDF_WORDS = /\b(?:(?:as|into)\s+(?:a\s+)?|in\s+a\s+)pdf(?:\s+(?:document|file|format))?\s*(?:[.,;:)!]|$)|\(\s*pdf\s*\)|\bpdf\s+(?:doc|document|file|report|guide|brief)\s+(?:of|for|with|on|about)\b|^pdf$/i;
// Excel: "as a spreadsheet", "as an Excel workbook", "(XLSX)", "spreadsheet of ..."; never "fix the spreadsheet export".
const XLSX_WORDS = /\b(?:(?:as|into)\s+(?:an?\s+)?|in\s+an?\s+)(?:excel\s+)?(?:spreadsheet|workbook|xlsx|excel)(?:\s+file)?\s*(?:[.,;:)!]|$)|\(\s*(?:xlsx|excel)\s*\)|^(?:excel\s+)?spreadsheet\s+(?:of|for|tracking|comparing)\b|^(?:xlsx|excel|spreadsheet)$/i;
// PowerPoint: "as a slide deck", "as a PowerPoint presentation", "(PPTX)", "slide deck for ..."; never "fix the deck export".
const PPTX_WORDS = /\b(?:(?:as|into)\s+(?:an?\s+)?|in\s+an?\s+)(?:powerpoint\s+)?(?:slide\s+deck|deck|presentation|slides|pptx|powerpoint)(?:\s+file)?\s*(?:[.,;:)!]|$)|\(\s*(?:pptx|powerpoint|slides)\s*\)|^slide\s+deck\s+(?:of|for|on|about)\b|^(?:pptx|powerpoint|slide deck)$/i;
const DOC_WORDS = /\b(?:as|in|into|to)\s+(?:a\s+|an\s+)?word\s+(?:doc|document|file)\b|\b(?:write|make|create|draft|produce|prepare)\s+(?:the\s+|a\s+|an\s+)?word\s+(?:doc|document|file)\b|\b(?:as|into)\s+(?:a\s+)?docx\b|\bin\s+a\s+docx\b|\(\s*docx\s*\)|\bword\s+doc(?:ument)?\s+(?:of|for|with)\b|^(?:docx|word document)$/i;

/** A task asks for a Word document when its title says so ("... as a Word document", "(DOCX)") or it has a "DOCX" or "Word document" label. */
export function wantsDocument(issue: { title: string; labels?: readonly string[] }): boolean {
  return documentFormat(issue) !== null;
}

/** Which file the task asks for, or null. When a title somehow names two, PDF wins, then Word (as before ARN-197). */
export function documentFormat(issue: { title: string; labels?: readonly string[] }): "pdf" | "xlsx" | "pptx" | "docx" | null {
  const said = (re: RegExp) => re.test(issue.title) || (issue.labels ?? []).some((l) => re.test(l.trim()));
  return said(PDF_WORDS) ? "pdf" : said(DOC_WORDS) ? "docx" : said(XLSX_WORDS) ? "xlsx" : said(PPTX_WORDS) ? "pptx" : null;
}

// Per format: renderer, type, the file's first bytes, and how the attachment is described.
const FORMATS = {
  docx: { mime: DOCX_MIME, magic: "504b0304", label: "Word document", render: renderDocx },
  pdf: { mime: PDF_MIME, magic: "25504446", label: "PDF", render: renderPdf },
  xlsx: { mime: XLSX_MIME, magic: "504b0304", label: "Excel spreadsheet", render: renderXlsx },
  pptx: { mime: PPTX_MIME, magic: "504b0304", label: "PowerPoint presentation", render: renderPptx },
} as const;
const formatOf = (filename: string) => (/\.pdf$/i.test(filename) ? FORMATS.pdf : /\.xlsx$/i.test(filename) ? FORMATS.xlsx : /\.pptx$/i.test(filename) ? FORMATS.pptx : /\.docx$/i.test(filename) ? FORMATS.docx : null);
const formatOfMime = (mime: DocumentMime) => (mime === PDF_MIME ? FORMATS.pdf : mime === XLSX_MIME ? FORMATS.xlsx : mime === PPTX_MIME ? FORMATS.pptx : FORMATS.docx);

/** Only Linear's private upload host; the API key is never sent anywhere else. */
export function isLinearUpload(url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "uploads.linear.app" && !u.username && !u.password && !u.port;
  } catch {
    return false;
  }
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const subtitleFor = (label: string, bytes: number, digest: string) => `${label} · ${bytes} bytes · SHA-256 ${digest}`;

export function linearDocumentCapability(issue: { id: string; identifier: string; title: string; labels?: readonly string[] }, ports: LinearFilePorts, halt?: StopCheck): DocumentCapability {
  // The format the task asked for; the file must be that format (when the task names none, either is allowed).
  const asked = documentFormat(issue);
  const checkStop = async () => {
    const reason = halt ? await halt() : null;
    if (reason) throw new Error(reason);
  };
  const receiptFor = (a: LinearAttachment, filename: string, data: Buffer): DocumentReceipt => ({
    artifactId: a.id, taskId: issue.id, projectId: "linear", threadId: issue.id,
    filename, mime: formatOf(filename)!.mime, bytes: data.length, sha256: sha(data), url: a.url,
  });
  /** The bytes behind an attachment, only when they are a real file of that format with the expected digest. */
  async function readBack(url: string, digest: string, magic: string): Promise<Buffer | null> {
    if (!isLinearUpload(url)) return null;
    const data = await ports.downloadFile(url, MAX_DOCUMENT_BYTES);
    if (!data || data.length < 4 || data.length > MAX_DOCUMENT_BYTES) return null;
    if (data.subarray(0, 4).toString("hex") !== magic || sha(data) !== digest) return null;
    return data;
  }
  async function current(receipt: DocumentReceipt): Promise<Buffer | null> {
    if (receipt.taskId !== issue.id || ![DOCX_MIME, PDF_MIME, XLSX_MIME, PPTX_MIME].includes(receipt.mime) || formatOf(receipt.filename)?.mime !== receipt.mime || !receipt.url) return null;
    if (asked && receipt.mime !== FORMATS[asked].mime) return null; // a Word receipt never finishes a PDF task, or the reverse
    await checkStop();
    const still = (await ports.attachments(issue.id)).find((a) => a.id === receipt.artifactId && a.url === receipt.url);
    if (!still) return null;
    const data = await readBack(receipt.url, receipt.sha256, formatOfMime(receipt.mime).magic);
    return data && data.length === receipt.bytes ? data : null;
  }

  const capability: DocumentCapability = {
    taskId: issue.id,
    async create(input) {
      await checkStop();
      const name = input && typeof input === "object" ? (input as { filename?: unknown }).filename : undefined;
      const fmt = typeof name === "string" ? formatOf(name) : null;
      if (!fmt) throw new Error("Invalid or unsupported document specification: the filename must end in .docx, .pdf, .xlsx or .pptx");
      if (asked && fmt !== FORMATS[asked]) throw new Error(`This task asks for ${/^[AEIOU]/.test(FORMATS[asked].label) ? "an" : "a"} ${FORMATS[asked].label}: the filename must end in .${asked}`);
      const f = fmt.render(input);
      if (f.data.length > MAX_DOCUMENT_BYTES) throw new Error("Document too large");
      // Same content already attached (a retry or a resumed run): reuse it rather than upload a duplicate.
      for (const a of await ports.attachments(issue.id)) {
        if (a.title === f.filename && a.subtitle?.includes(f.sha256) && await readBack(a.url, f.sha256, fmt.magic)) return receiptFor(a, f.filename, f.data);
      }
      await checkStop();
      const url = await ports.uploadFile(f.filename, f.mime, f.data);
      if (!isLinearUpload(url)) throw new Error("Linear returned an unexpected file address; nothing attached");
      const attachmentId = await ports.attachFile(issue.id, url, f.filename, subtitleFor(fmt.label, f.data.length, f.sha256));
      return receiptFor({ id: attachmentId, url, title: f.filename, subtitle: null }, f.filename, f.data);
    },
    async retrieve(_principal: string): Promise<DocumentRow> {
      // Linear access is the owner's own workspace; there is no second principal to check here.
      const latest = (await ports.attachments(issue.id)).filter((a) => isLinearUpload(a.url) && !!formatOf(a.title) && a.subtitle?.match(/SHA-256 ([a-f0-9]{64})/));
      const a = latest[latest.length - 1];
      const digest = a?.subtitle?.match(/SHA-256 ([a-f0-9]{64})/)?.[1];
      await checkStop();
      const data = a && digest ? await readBack(a.url, digest, formatOf(a.title)!.magic) : null;
      if (!a || !data) throw new Error("Document unavailable or unverified");
      return { receipt: receiptFor(a, a.title, data), data };
    },
    async verify(receipt) {
      try {
        return !!(await current(receipt));
      } catch {
        return false;
      }
    },
  };
  return Object.freeze(capability);
}
