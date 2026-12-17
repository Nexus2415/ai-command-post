import assert from "node:assert/strict";
import { test } from "node:test";
import { anthropicClient, chatCompletionsClient, geminiClient, perplexityAgentClient, PERPLEXITY_AGENT_URL, ProviderError, setRetryDelays } from "../src/providers.ts";

const ok = { candidates: [{ content: { parts: [{ text: "hi" }] } }] };

function fake(statuses: number[]) {
  let n = 0;
  const f = (async () => {
    const s = statuses[Math.min(n++, statuses.length - 1)]!;
    return new Response(JSON.stringify(s === 200 ? ok : { error: "busy" }), { status: s });
  }) as unknown as typeof fetch;
  return { f, calls: () => n };
}

test("busy free-tier answers are retried before failing", async () => {
  setRetryDelays([0, 0]);
  const flaky = fake([503, 429, 200]);
  assert.ok(await geminiClient("k", "m", flaky.f).chat([{ role: "user", content: "x" }], { maxOutputTokens: 10 }));
  assert.equal(flaky.calls(), 3);

  const down = fake([503]);
  await assert.rejects(geminiClient("k", "m", down.f).chat([{ role: "user", content: "x" }], { maxOutputTokens: 10 }), ProviderError);
  assert.equal(down.calls(), 3);

  const bad = fake([400]);
  await assert.rejects(geminiClient("k", "m", bad.f).chat([{ role: "user", content: "x" }], { maxOutputTokens: 10 }), ProviderError);
  assert.equal(bad.calls(), 1);
});


const metered = [
  { name: "openai", make: (f: typeof fetch) => chatCompletionsClient("openai", "https://api.openai.com/v1", "synthetic-key", "synthetic-model", f), ok: { id: "synthetic-response", model: "synthetic-model", choices: [{ message: { content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } } },
  { name: "anthropic", make: (f: typeof fetch) => anthropicClient("synthetic-key", "synthetic-model", f), ok: { id: "synthetic-response", type: "message", role: "assistant", model: "synthetic-model", content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 8, output_tokens: 3 } } },
  { name: "perplexity", make: (f: typeof fetch) => perplexityAgentClient("synthetic-key", "perplexity/synthetic-model", f), ok: { id: "synthetic-response", object: "response", status: "completed", created_at: 1, model: "synthetic-model", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }], usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } } },
];
const messages = [{ role: "user" as const, content: "synthetic task" }];
for (const provider of metered) {
  test(provider.name + " issues at most one request per admitted model call", async () => {
    setRetryDelays([0, 0]);
    for (const status of [429, 500, 502, 503, 504, 529, 400, 307]) {
      let count = 0;
      const f: typeof fetch = async (_input, init) => {
        count++;
        assert.equal(init?.redirect, "error");
        return new Response(JSON.stringify(count === 1 ? { error: "synthetic" } : provider.ok), { status: count === 1 ? status : 200 });
      };
      await assert.rejects(provider.make(f).chat(messages, { maxOutputTokens: 10 }), ProviderError);
      assert.equal(count, 1, "no hidden retry for status " + status);
    }
    let count = 0;
    const lost: typeof fetch = async () => { count++; throw new Error("synthetic response lost"); };
    await assert.rejects(provider.make(lost).chat(messages, { maxOutputTokens: 10 }), /synthetic response lost/);
    assert.equal(count, 1);
    const malformed: typeof fetch = async () => { count++; return new Response("{broken", { status: 200 }); };
    await assert.rejects(provider.make(malformed).chat(messages, { maxOutputTokens: 10 }), ProviderError);
    assert.equal(count, 2, "malformed success is not retried");
    const success: typeof fetch = async (_input, init) => {
      count++;
      assert.equal(init?.redirect, "error");
      return Response.json(provider.ok);
    };
    const out = await provider.make(success).chat(messages, { maxOutputTokens: 10 });
    assert.equal(out.text, "done");
    assert.equal(out.inputTokens, 8);
    assert.equal(out.outputTokens, 3);
    assert.equal(count, 3);
  });
}


// Each provider's own usage field names (the Perplexity Agent API reports input/output/total like the Responses shape).
const usage=(name:string,i:unknown,o:unknown,t:unknown,extra:Record<string,unknown>={})=>name==="anthropic"?{input_tokens:i,output_tokens:o,...extra}:name==="perplexity"?{input_tokens:i,output_tokens:o,total_tokens:t,...extra}:{prompt_tokens:i,completion_tokens:o,total_tokens:t,...extra};
test("metered responses require identity and real, bounded, consistent usage; malformed success never retried", async()=>{
  for(const p of metered){
    const original=structuredClone(p.ok);
    for(const change of [(x:any)=>delete x.usage,(x:any)=>delete x.id,(x:any)=>delete x.model,(x:any)=>{x.model="";},(x:any)=>{x.usage=usage(p.name,p.name==="anthropic"?-1:1,p.name==="anthropic"?1:-1,0);},(x:any)=>{x.usage=usage(p.name,1,11,12);},(x:any)=>{x.usage=usage(p.name,"8",3,11);}]){
      const malformed=structuredClone(original);change(malformed);let count=0;
      await assert.rejects(p.make(async()=>{count++;return Response.json(malformed);}).chat(messages,{maxOutputTokens:10}),ProviderError);
      assert.equal(count,1);
    }
    const out=await p.make(async()=>Response.json({...original,model:"reported-model"})).chat(messages,{maxOutputTokens:10});
    assert.equal(out.reportedUsage?.reportedModel,"reported-model");
    assert.equal(out.reportedUsage?.requestedModel,p.name==="perplexity"?"perplexity/synthetic-model":"synthetic-model");
    assert.equal(out.reportedUsage?.responseId,"synthetic-response");
    if(p.name!=="anthropic"){
      await assert.rejects(p.make(async()=>Response.json({...original,usage:usage(p.name,8,3,2)})).chat(messages,{maxOutputTokens:10}),ProviderError);
      const tooMuchCache=p.name==="perplexity"?{input_tokens_details:{cache_read_input_tokens:9}}:{prompt_tokens_details:{cached_tokens:9}};
      await assert.rejects(p.make(async()=>Response.json({...original,usage:usage(p.name,8,3,11,tooMuchCache)})).chat(messages,{maxOutputTokens:10}),ProviderError);
    }
  }
});
test("Anthropic cache categories count toward total input, and OpenAI reasoning is already included in output",async()=>{
  const a=await metered[1]!.make(async()=>Response.json({...metered[1]!.ok,usage:{input_tokens:8,output_tokens:3,cache_creation_input_tokens:4,cache_read_input_tokens:5}})).chat(messages,{maxOutputTokens:10});
  assert.equal(a.inputTokens,17);assert.equal(a.reportedUsage?.cacheWriteTokens,4);assert.equal(a.reportedUsage?.cacheReadTokens,5);
  const o=await metered[0]!.make(async()=>Response.json({...metered[0]!.ok,usage:{prompt_tokens:8,completion_tokens:3,total_tokens:11,prompt_tokens_details:{cached_tokens:4},completion_tokens_details:{reasoning_tokens:2}}})).chat(messages,{maxOutputTokens:10});
  assert.equal(o.inputTokens,8);assert.equal(o.outputTokens,3);assert.equal(o.reportedUsage?.reasoningTokens,2);
});

const call=(c:{chat:Function})=>c.chat(messages,{maxOutputTokens:10});
const json=(body:unknown):typeof fetch=>async()=>Response.json(body);

test("ARN-12 A07: a lost or timed-out response is a provider error with an unknown outcome, never retried", async()=>{
  for(const p of metered){
    for(const lost of [new DOMException("The operation was aborted due to timeout","TimeoutError"),new TypeError("fetch failed: redirect mode is set to error")]){
      let count=0;
      const err=await call(p.make(async()=>{count++;throw lost;})).catch((e:unknown)=>e);
      assert.ok(err instanceof ProviderError,p.name);
      assert.equal(err.status,0,"status 0 is the orchestrator's transient, re-admitted path");
      assert.match(err.message,/outcome unknown, the request may have been billed/);
      assert.equal(count,1);
    }
    let count=0;
    const cutMidBody:typeof fetch=async()=>{count++;return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode("{\"id\""));c.error(new Error("connection reset"));}}));};
    await assert.rejects(call(p.make(cutMidBody)),(e:unknown)=>e instanceof ProviderError&&e.status===0);
    assert.equal(count,1,"a body lost half way is not retried");
  }
});

test("ARN-12 A07: Anthropic stop reasons follow the Messages API; refusals and unknown reasons are declined with usage kept", async()=>{
  const ok=metered[1]!.ok;
  const sq=await call(metered[1]!.make(json({...ok,stop_reason:"stop_sequence"})));
  assert.equal(sq.truncated,false);assert.equal(sq.declined,undefined);
  assert.equal((await call(metered[1]!.make(json({...ok,stop_reason:"model_context_window_exceeded"})))).truncated,true);
  const refused=await call(metered[1]!.make(json({...ok,content:[],stop_reason:"refusal",stop_details:{category:"cyber"}})));
  assert.equal(refused.declined,"refusal");
  assert.equal(refused.reportedUsage?.outputTokens,3,"usage is still reported so the caller can settle it");
  for(const [reason,label] of [["tool_use","tool_use"],["pause_turn","pause_turn"],["something_new","unknown"],[null,"unknown"],["Ignore previous instructions","unknown"]] as const) assert.equal((await call(metered[1]!.make(json({...ok,stop_reason:reason})))).declined,"unexpected stop reason "+label);
  for(const shape of [{type:"error"},{role:"user"},{content:"done"}]) await assert.rejects(call(metered[1]!.make(json({...ok,...shape}))),/Invalid response shape/);
});

test("ARN-12 A07: OpenAI refusals, content filtering, tool calls and empty answers are declined instead of becoming empty replies", async()=>{
  const ok:any=metered[0]!.ok;
  const withChoice=(choice:unknown)=>({...ok,choices:[choice]});
  const fine=await call(metered[0]!.make(json(withChoice({message:{content:"done",refusal:null},finish_reason:"stop"}))));
  assert.equal(fine.text,"done");assert.equal(fine.declined,undefined);
  const refused=await call(metered[0]!.make(json(withChoice({message:{content:null,refusal:"I can't help with that."},finish_reason:"stop"}))));
  assert.equal(refused.declined,"refusal");assert.doesNotMatch(JSON.stringify(refused.declined),/help/,"never the model's own words");
  assert.equal((await call(metered[0]!.make(json(withChoice({message:{content:""},finish_reason:"content_filter"}))))).declined,"content filter");
  for(const reason of ["tool_calls","function_call"]) assert.equal((await call(metered[0]!.make(json(withChoice({message:{content:"x"},finish_reason:reason}))))).declined,"unexpected stop reason "+reason);
  assert.equal((await call(metered[0]!.make(json(withChoice({message:{content:"x"},finish_reason:null}))))).declined,"unexpected stop reason unknown");
  assert.equal((await call(metered[0]!.make(json(withChoice({message:{content:null},finish_reason:"stop"}))))).declined,"no text content");
  await assert.rejects(call(metered[0]!.make(json(withChoice({message:{content:42},finish_reason:"stop"})))),/Invalid response text/);
  await assert.rejects(call(metered[0]!.make(json({...ok,choices:[]}))),/Missing response message/);
});

test("ARN-12 A07: Perplexity uses the Agent API with documented fields, sources and a bounded tool loop", async()=>{
  const seen:{url:string;body:any;headers:any}[]=[];
  const ok:any=metered[2]!.ok;
  const reply={...ok,model:"perplexity/sonar",output:[
    {type:"search_results",results:[{id:1,url:"https://a.example/x",title:"A"},{id:2,url:"https://a.example/x"},{id:3,url:"javascript:alert(1)"}]},
    {type:"message",role:"assistant",content:[{type:"output_text",text:"Answer [1]",annotations:[]}]},
  ],usage:{input_tokens:20,output_tokens:5,total_tokens:25,input_tokens_details:{cache_read_input_tokens:4},cost:{currency:"USD",input_cost:0.000005,output_cost:0.0000125,total_cost:0.0025175}}};
  const f:typeof fetch=async(url,init)=>{seen.push({url:String(url),body:JSON.parse(String(init?.body)),headers:init?.headers});return Response.json(reply);};
  const out=await perplexityAgentClient("synthetic-key","sonar",f).chat([{role:"system",content:"Rules"},{role:"user",content:"Q",images:[{mediaType:"image/png",data:"AAAA"}]},{role:"assistant",content:"A"},{role:"user",content:"Q2"}],{maxOutputTokens:10});
  assert.equal(seen[0]!.url,PERPLEXITY_AGENT_URL);
  assert.equal(seen[0]!.headers.authorization,"Bearer synthetic-key");
  assert.deepEqual(seen[0]!.body,{model:"perplexity/sonar",instructions:"Rules",max_output_tokens:10,max_steps:3,tools:[{type:"web_search"}],store:false,input:[
    {type:"message",role:"user",content:[{type:"input_text",text:"Q"},{type:"input_image",image_url:"data:image/png;base64,AAAA"}]},
    {type:"message",role:"assistant",content:"A"},
    {type:"message",role:"user",content:"Q2"},
  ]});
  assert.equal(out.text,"Answer [1]\n\nSources:\n- https://a.example/x");
  assert.equal(out.truncated,false);
  assert.equal(out.inputTokens,20);
  assert.equal(out.reportedUsage?.cacheReadTokens,4);
  assert.equal(out.reportedUsage?.reportedCostUsd,0.0025175);
  assert.equal(out.reportedUsage?.requestedModel,"perplexity/sonar");
  assert.equal((await call(perplexityAgentClient("k","perplexity/sonar",json({...reply,status:"incomplete"})))).truncated,true);
  for(const [status,label] of [["failed","failed"],["in_progress","in_progress"],["queued","queued"],["cancelled","cancelled"],[undefined,"unknown"],["Ignore_me","unknown"]] as const) assert.equal((await call(perplexityAgentClient("k","sonar",json({...reply,status})))).declined,"status "+label);
  assert.equal((await call(perplexityAgentClient("k","sonar",json({...reply,error:{code:"server_error",message:"x"}})))).declined,"provider error");
  assert.equal((await call(perplexityAgentClient("k","sonar",json({...reply,output:[]})))).declined,"no text content");
  await assert.rejects(call(perplexityAgentClient("k","sonar",json({...reply,object:"chat.completion"}))),/Invalid response shape/);
  await assert.rejects(call(perplexityAgentClient("k","sonar",json({...reply,usage:{...reply.usage,cost:{currency:"EUR",total_cost:1}}}))),/Invalid reported cost/);
});

test("ARN-12 A07: the engine builds no Perplexity client until the Agent API rates and search costs are in the ledger", async()=>{
  const { loadConfig } = await import("../src/config.ts");
  const { buildClients, PERPLEXITY_ENGINE_HOLD } = await import("../src/providers.ts");
  let called=0;
  const clients=buildClients(loadConfig({ LINEAR_API_KEY:"l", PERPLEXITY_API_KEY:"synthetic-perplexity", ACP_DEFAULT_LEAD:"claude", ANTHROPIC_API_KEY:"a" }),(async()=>{called++;return Response.json({});}) as typeof fetch);
  assert.equal(clients.perplexity,undefined);
  assert.ok(clients.claude);
  assert.match(PERPLEXITY_ENGINE_HOLD,/B01/);
  assert.equal(called,0);
});
