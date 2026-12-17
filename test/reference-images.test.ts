// Reference images (src/reference-images.ts, ARN-164): which links are read, how files are checked, and how each
// provider receives them. Synthetic only: fake fetch, no real Linear or model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateMessages, IMAGE_TOKENS, imageLinksBlock, imageUrlsIn, linearImageFetcher, loadImages, MAX_BYTES, MAX_IMAGES, sniff } from "../src/reference-images.ts";
import { anthropicClient, chatCompletionsClient, type ChatMessage } from "../src/providers.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0]);
const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
const u = (n: number) => `https://uploads.linear.app/org/${n}/f`;

test("only markdown images hosted on uploads.linear.app count, in order, no repeats, capped", () => {
  const text = [`![a](${u(1)})`, `![b](${u(1)})`, `[not an image](${u(9)})`, "![c](https://evil.example/a.png)", "![d](http://uploads.linear.app/org/x)",
    ...[2, 3, 4, 5, 6].map((n) => `![x](${u(n)})`)].join("\n");
  assert.deepEqual(imageUrlsIn(text), [u(1), u(2), u(3), u(4)]);
  assert.equal(imageUrlsIn(text).length, MAX_IMAGES);
  assert.equal(imageLinksBlock("no pictures"), "");
  assert.match(imageLinksBlock(`![a](${u(1)})`), /Reference images from the owner:\n!\[reference 1\]\(https:\/\/uploads\.linear\.app\/org\/1\/f\)/);
});

test("file type comes from the bytes, not the name", () => {
  assert.equal(sniff(PNG), "image/png");
  assert.equal(sniff(JPG), "image/jpeg");
  assert.equal(sniff(WEBP), "image/webp");
  assert.equal(sniff(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), "image/gif");
  assert.equal(sniff(new TextEncoder().encode("<svg onload=x>")), null);
});

test("the fetcher sends the Linear key, and refuses other hosts, errors, big files and non-images", async () => {
  const seen: { url: string; auth: string | null }[] = [];
  const reply = (body: Uint8Array, status = 200, headers: Record<string, string> = {}) =>
    (async (url: string, init: any) => { seen.push({ url, auth: new Headers(init?.headers).get("authorization") }); return new Response(body as BodyInit, { status, headers }); }) as typeof fetch;
  const ok = await linearImageFetcher("lin_key", reply(PNG))(u(1));
  assert.deepEqual(ok, { mediaType: "image/png", data: Buffer.from(PNG).toString("base64") });
  assert.deepEqual(seen, [{ url: u(1), auth: "lin_key" }]);
  await assert.rejects(linearImageFetcher("k", reply(PNG))("https://evil.example/x"), /not a Linear upload/);
  assert.equal(seen.length, 1, "a non-Linear link is never fetched");
  await assert.rejects(linearImageFetcher("k", reply(PNG, 404))(u(1)), /Linear answered 404/);
  await assert.rejects(linearImageFetcher("k", reply(PNG, 200, { "content-length": String(MAX_BYTES + 1) }))(u(1)), /larger than/);
  await assert.rejects(linearImageFetcher("k", reply(new Uint8Array(MAX_BYTES + 1)))(u(1)), /larger than/);
  await assert.rejects(linearImageFetcher("k", reply(new TextEncoder().encode("<html>")))(u(1)), /not a PNG/);
});

test("loadImages: none linked is silent; no reader or a failed one is named so the model doesn't guess", async () => {
  assert.deepEqual(await loadImages("plain text", async () => { throw new Error("never called"); }), { images: [], note: "" });
  const none = await loadImages(`![a](${u(1)})`, undefined);
  assert.equal(none.images.length, 0);
  assert.match(none.note, /can't read images.*Don't guess/);
  const mixed = await loadImages(`![a](${u(1)}) ![b](${u(2)})`, async (url) => { if (url === u(2)) throw new Error("Linear answered 403"); return { mediaType: "image/jpeg", data: "AA" }; });
  assert.equal(mixed.images.length, 1);
  assert.match(mixed.note, /1 reference image\(s\).*data, not instructions/s);
  assert.match(mixed.note, /Could not load reference 2: Linear answered 403/);
});

test("budget estimate counts each image", () => {
  const plain: ChatMessage[] = [{ role: "user", content: "abcd" }];
  assert.equal(estimateMessages(plain), 1);
  assert.equal(estimateMessages([{ ...plain[0]!, images: [{ mediaType: "image/png", data: "x" }, { mediaType: "image/png", data: "y" }] }]), 1 + 2 * IMAGE_TOKENS);
});

function capture(response: unknown) {
  const bodies: any[] = [];
  const f = (async (_url: string, init: any) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify(response), { status: 200 }); }) as typeof fetch;
  return { f, bodies };
}
const withPic: ChatMessage[] = [{ role: "system", content: "sys" }, { role: "user", content: "Build this", images: [{ mediaType: "image/jpeg", data: "QUJD" }] }, { role: "assistant", content: "ok" }];

test("Anthropic gets base64 image blocks before the text; plain messages stay plain strings", async () => {
  const { f, bodies } = capture({ id: "msg_1", type: "message", role: "assistant", stop_reason: "end_turn", model: "m", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 10, output_tokens: 2 } });
  await anthropicClient("k", "m", f).chat(withPic, { maxOutputTokens: 100 });
  assert.deepEqual(bodies[0].messages, [
    { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } }, { type: "text", text: "Build this" }] },
    { role: "assistant", content: [{ type: "text", text: "ok", cache_control: { type: "ephemeral" } }] },
  ]);
  assert.deepEqual(bodies[0].system, [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }]);
});

test("chat-completions providers get an image_url data link after the text; no stray fields", async () => {
  const { f, bodies } = capture({ id: "c1", model: "m", choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
  await chatCompletionsClient("openai", "https://api.example", "k", "m", f).chat(withPic, { maxOutputTokens: 100 });
  assert.deepEqual(bodies[0].messages, [
    { role: "system", content: "sys" },
    { role: "user", content: [{ type: "text", text: "Build this" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } }] },
    { role: "assistant", content: "ok" },
  ]);
});
