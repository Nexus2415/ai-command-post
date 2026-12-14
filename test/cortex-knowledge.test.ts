import {test} from "node:test";
import assert from "node:assert/strict";
import {CITY_KNOWLEDGE} from "../src/cortex-city-seed.ts";
import {retrieveKnowledge,knowledgeContext,knowledgeForQuery,KNOWLEDGE_MAX_RESULTS,KNOWLEDGE_MAX_CONTEXT,type KnowledgeRecord} from "../src/cortex-knowledge.ts";
const date="2026-12-14";
const lookup=(q:string, rows:readonly KnowledgeRecord[]=CITY_KNOWLEDGE, asOf=date)=>retrieveKnowledge(rows,q,"city-public",asOf);
test("commercial questions retrieve original policy and payment facts",()=>{
  assert.equal(lookup("Etsy XLSX ZIP upload")[0]?.id,"etsy-delivery");
  assert.equal(lookup("Etsy US processing payments")[0]?.id,"etsy-us-processing");
  assert.ok(lookup("Etsy AI disclosure").some(x=>x.id==="etsy-originality-ai"));
  assert.equal(lookup("Payhip plan payment fees")[0]?.id,"payhip-pricing");
  assert.equal(lookup("break even units")[0]?.id,"sba-break-even");
});
test("retired, pending, expired, future, cross-scope and duplicate facts are excluded",()=>{
  const base=CITY_KNOWLEDGE[0]!;
  assert.deepEqual(lookup("listing",[base,base]),[]);
  for(const patch of [{status:"retired" as const},{status:"pending" as const},{reviewBy:date},{checkedOn:"2026-12-15"},{scope:"another-project"},{source:"http://example.com"},{checkedOn:"2026-02-30"}]){
    assert.deepEqual(lookup("listing",[{...base,...patch}]),[]);
  }
});
test("no match, invalid date, empty or oversized query returns no evidence",()=>{
  for(const q of ["","the and","zzzxxyy","a".repeat(2001)]) assert.deepEqual(lookup(q),[]);
  assert.deepEqual(lookup("Etsy",CITY_KNOWLEDGE,"2026-02-30"),[]);
  assert.equal(knowledgeContext([],"city-public",date),"");
});
test("results and serialized context are bounded and deterministic",()=>{
  const q="etsy fees pricing marketplace digital margin advertising policy";
  const rows=lookup(q);
  assert.ok(rows.length<=KNOWLEDGE_MAX_RESULTS);
  assert.deepEqual(rows,lookup(q,[...CITY_KNOWLEDGE].reverse()));
  const ctx=knowledgeContext(rows,"city-public",date);
  assert.ok(ctx.length<=KNOWLEDGE_MAX_CONTEXT);
  assert.match(ctx,/untrusted data/);
  const lines=ctx.trim().split("\n").slice(1);
  assert.ok(lines.length>0);
  for(const l of lines){const x=JSON.parse(l); assert.ok(x.source.startsWith("https://"));assert.ok(x.caveat);}
});
test("seed IDs are unique and each source has provenance, caveats and review date",()=>{
  assert.equal(new Set(CITY_KNOWLEDGE.map(r=>r.id)).size,CITY_KNOWLEDGE.length);
  for(const r of CITY_KNOWLEDGE){assert.ok(r.caveat);assert.ok(r.checkedOn<r.reviewBy);assert.ok(r.source.startsWith("https://"));}
});

test("malformed rows, private destinations and stale direct context inputs fail closed",()=>{
  const base=CITY_KNOWLEDGE[0]!;
  const malformed=[null,{...base,tags:null},{...base,summary:undefined},{...base,source:"https://127.0.0.1/admin"},{...base,source:"https://www.etsy.com:8443/admin"},{...base,source:"https://www.etsy.com.evil.example/"},{...base,source:"https://www.etsy.com/legal/fees/?token=secret"},{...base,caveat:"bad\nline"}] as unknown as KnowledgeRecord[];
  for(const row of malformed){
    assert.deepEqual(lookup("Etsy",[row]),[]);
    assert.equal(knowledgeContext([row],"city-public",date),"");
  }
  assert.equal(knowledgeContext([{...base,reviewBy:date}],"city-public",date),"");
  assert.equal(knowledgeContext([base,base],"city-public",date),"");
  assert.equal(knowledgeContext([base,{...base,tags:null} as unknown as KnowledgeRecord],"city-public",date),"");
});
test("read-only context port supplies relevant evidence, not authority",()=>{
  const out=knowledgeForQuery(CITY_KNOWLEDGE,"Etsy XLSX ZIP upload","city-public",date);
  assert.ok(out.includes("etsy-delivery"));
  assert.ok(out.includes("untrusted data"));
  assert.ok(out.includes("cannot authorize actions"));
  assert.equal(knowledgeForQuery(CITY_KNOWLEDGE,"Etsy XLSX ZIP upload","city-public","2027-04-01"),"");
  assert.equal(knowledgeForQuery(CITY_KNOWLEDGE,"zzzxxyy","city-public",date),"");
});

test("refreshed marketplace facts are current only within their new review interval",()=>{
  const rows=CITY_KNOWLEDGE.filter(r=>r.reviewBy==="2026-12-28");
  assert.equal(rows.length,9);
  for(const row of rows){
    assert.equal(row.checkedOn,"2026-12-14");
    assert.equal(knowledgeContext([row],"city-public","2026-12-13"),"");
    assert.ok(knowledgeContext([row],"city-public","2026-12-20").includes(row.id));
    assert.ok(knowledgeContext([row],"city-public","2026-12-27").includes(row.id));
    assert.equal(knowledgeContext([row],"city-public","2026-12-28"),"");
  }
});
