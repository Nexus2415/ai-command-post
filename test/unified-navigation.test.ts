import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (p: string) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
test("all existing ACP views expose the same four primary navigation destinations", () => {
  for (const page of ["home","workspace","tasks","settings","index","command","tools"]) {
    const nav = read("dashboard/" + page + ".html").match(/<nav class="nexia-nav"[\s\S]*?<\/nav>/)?.[0] ?? "";
    const links = nav.match(/<div class="nexia-links">([\s\S]*?)<\/div>/)?.[1] ?? "";
    const paths = Array.from(links.matchAll(/<a href="([^"]+)"/g), m => m[1]);
    assert.deepEqual(paths, ["/workspace.html","/tasks.html","https://arnexyia-city.vercel.app/","/settings.html"], page);
    assert.deepEqual(Array.from(links.matchAll(/<span>([^<]+)<\/span>/g), m => m[1]), ["Projects","Work","City","Settings"], page);
    assert.equal((links.match(/aria-current="page"/g) ?? []).length, 1, page);
    assert.match(links, /href="https:\/\/arnexyia-city\.vercel\.app\/" rel="noreferrer"/);
  }
});
test("projects are the default entry but existing workflows and emergency stop remain accessible", () => {
  assert.equal(JSON.parse(read("dashboard/manifest.webmanifest")).start_url, "/workspace.html");
  assert.equal(JSON.parse(read("vercel.json")).redirects.find((r: {source:string}) => r.source === "/").destination, "/workspace.html");
  const chat = read("dashboard/workspace.html");
  for (const id of ["pList","pNew","tList","cForm","cSend","cAttach","stopSwitch","aPanel"]) assert.match(chat, new RegExp('id="'+id+'"'));
  assert.match(chat, /href="\/index\.html">Assign an objective or task/);
  const work = read("dashboard/tasks.html");
  assert.match(work, /href="\/index\.html"/);
  assert.match(work, /href="\/command\.html"/);
  assert.doesNotMatch(read("dashboard/settings.html"), /href="\/(?:index|command)\.html"/);
});
