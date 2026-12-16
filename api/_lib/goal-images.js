// Reference pictures on a goal (ARN-164, ARN-12 A04). The owner adds up to MAX_GOAL_IMAGES pictures in the Goal box;
// the page shrinks each one first (longest side 1568 px, the size Anthropic reads without scaling). This file checks
// them, uploads each to Linear's own private file storage and returns the markdown links the goal's text carries.
// The engine reads those links back (src/reference-images.ts); nothing here calls a model or spends anything.

export const MAX_GOAL_IMAGES = 2;
export const MAX_IMAGE_BASE64 = 1_500_000; // about 1.1 MB per picture after the page shrinks it
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ASSET_RE = /^https:\/\/uploads\.linear\.app\/[A-Za-z0-9/_.%-]{1,300}$/;

/** The picture's type from its first bytes (never from a name or a declared type); null for anything else. */
export function sniffImage(b) {
  const at = (i, ...v) => v.every((x, k) => b[i + k] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

/** Checks the pictures a request carries. Returns { images } or { error } with a message for the owner. */
export function readGoalImages(raw) {
  if (raw === undefined) return { images: [] };
  if (!Array.isArray(raw) || raw.length > MAX_GOAL_IMAGES) return { error: `At most ${MAX_GOAL_IMAGES} pictures per goal.` };
  const images = [];
  for (const [i, x] of raw.entries()) {
    const data = x && typeof x === "object" && !Array.isArray(x) ? x.data : undefined;
    if (typeof data !== "string" || !data || data.length > MAX_IMAGE_BASE64 || !B64_RE.test(data)) return { error: `Picture ${i + 1} is missing or too large.` };
    const bytes = Buffer.from(data, "base64");
    const type = sniffImage(bytes);
    if (!type) return { error: `Picture ${i + 1} isn't a PNG, JPEG, GIF or WebP image.` };
    images.push({ bytes, type });
  }
  return { images };
}

const UPLOAD = `mutation GoalImage($contentType: String!, $filename: String!, $size: Int!) { fileUpload(contentType: $contentType, filename: $filename, size: $size) { success uploadFile { uploadUrl assetUrl headers { key value } } } }`;

/**
 * Uploads each picture to Linear (fileUpload, then PUT to the signed link it returns) and returns markdown links.
 * Throws if Linear does not confirm one, so a goal is never filed missing a picture the owner added.
 */
export async function uploadGoalImages(images, gql, f) {
  const links = [];
  for (const [i, img] of images.entries()) {
    const ext = img.type.split("/")[1];
    const r = await gql(UPLOAD, { contentType: img.type, filename: `goal-reference-${i + 1}.${ext}`, size: img.bytes.length });
    const u = r.data?.fileUpload?.uploadFile;
    if (!r.ok || !r.data.fileUpload.success || !u || typeof u.uploadUrl !== "string" || !u.uploadUrl.startsWith("https://") || !ASSET_RE.test(String(u.assetUrl))) {
      throw new Error("Linear did not accept the picture upload.");
    }
    const headers = { "content-type": img.type, "cache-control": "public, max-age=31536000" };
    for (const h of Array.isArray(u.headers) ? u.headers : []) if (h && typeof h.key === "string" && typeof h.value === "string") headers[h.key] = h.value;
    const put = await f(u.uploadUrl, { method: "PUT", headers, body: img.bytes, signal: AbortSignal.timeout(30_000) });
    if (!put.ok) throw new Error("Linear did not store the picture.");
    links.push(`![reference ${i + 1}](${u.assetUrl})`);
  }
  return links;
}
