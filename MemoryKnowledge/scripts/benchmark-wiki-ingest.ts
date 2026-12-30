/** Reproducible issue #2255 workload against the real Knowledge Service routes.
 * Uses a deterministic, loopback-only OpenAI-compatible fixture, NOT a live model.
 * Run: node --import tsx scripts/benchmark-wiki-ingest.ts
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { Hono } from "hono";
import { chunkText } from "../src/engines/wiki/ingest-v2/chunker.js";

process.env.KNOWLEDGE_WIKI_INGEST_CONCURRENCY = "3";
process.env.KNOWLEDGE_LLM_GLOBAL_CONCURRENCY = "3";
const { createDb } = await import("../src/db/client.js");
const { createKnowledgeModule } = await import("../src/module.js");
const { createWikiRoutes } = await import("../src/routes/wiki.js");
const runs = Number(process.env.BENCH_RUNS ?? 3);
const delay = Number(process.env.BENCH_DELAY_MS ?? 100);
let calls = 0, active = 0, peak = 0;
const fixture = createServer(async (req, res) => {
  let text = "";
  for await (const part of req) text += part;
  const data = JSON.parse(text);
  const system = data.messages[0]?.content ?? "";
  const prompt = data.messages.at(-1)?.content ?? "";
  const filename = /## Source to (?:analyze|ingest): ([^\n]+)/.exec(prompt)?.[1] ?? "";
  const stem = filename.split(" ")[0].replace(/\.md$/, "");
  calls++; active++; peak = Math.max(peak, active);
  await sleep(delay);
  const content = system.includes("knowledge base analyst") ? "A concise extraction plan." :
    filename ? `<<<FILE path="wiki/sources/${stem}.md">>>\n---\ntype: source\ntitle: ${stem}\ndescription: ${stem}\n---\n\n${stem} searchable knowledge.\n<<<END>>>` : "A concise overview of the synthetic wiki.";
  active--;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({id:"fixture",object:"chat.completion",created:1,model:"deterministic-fixture",choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}}));
});
await new Promise<void>((resolve) => fixture.listen(0,"127.0.0.1",resolve));
const addr = fixture.address(); assert.ok(addr && typeof addr !== "string");
const root = mkdtempSync(join(tmpdir(), "wiki-2255-"));
const {db,raw} = createDb({path:join(root,"service.sqlite")});
const config = {mode:"custom",provider:"custom",protocol:"openai",apiKey:"fixture-only",baseUrl:`http://127.0.0.1:${addr.port}/v1`,model:"deterministic-fixture",maxTokens:8192,timeoutMs:5000,stream:false} as const;
const mod = createKnowledgeModule({dataDir:root,db,llmConfig:config});
const app = new Hono(); app.route("/v3/wiki",createWikiRoutes({wikiService:mod.wikiService,wikiMgr:mod.wikiMgr,publicBaseUrl:"http://127.0.0.1/v3"}));
async function post(path:string, body:Record<string,unknown>) {
  const response = await app.request(`/v3/wiki/${path}`, {method:"POST",headers:{"content-type":"application/json","x-tdai-service-id":"benchmark"},body:JSON.stringify(body)});
  const json = await response.json() as any;
  assert.equal(json.code,0,`${path} ${response.status} ${JSON.stringify(json)}`);
  return json.data;
}
function sources(long: boolean) {
  const files = Array.from({length:20},(_,i)=>{const stem=`doc-${String(i).padStart(2,"0")}`;return {filename:`${stem}.md`,content:`# ${stem}\n\n${(`${stem} distinct synthetic knowledge. `).repeat(95)}`,encoding:"utf8"}});
  if (long) files.push({filename:"zz-long.md",content:("# Long section\n\n"+"zz-long independent text. ".repeat(1200)+"\n\n").repeat(3),encoding:"utf8"});
  return files;
}
const results = [];
try {
  for (let run=0;run<runs;run++) for (const set of ["A","B"]) {
    const files=sources(set==="B"); const {wiki_id}=await post("create",{team_id:"bench",name:`set-${set}-${run}`});
    for(let i=0;i<files.length;i+=10) await post("raw/write",{team_id:"bench",wiki_id,files:files.slice(i,i+10)});
    calls=0;active=0;peak=0;
    const t0=performance.now();await post("ingest",{wiki_id});
    let state,processingSearch:number|null=null;
    for(let i=0;i<1000;i++){
      state=await post("get",{wiki_id});
      if(state.status==="processing" && processingSearch===null){processingSearch=(await post("search",{wiki_id,query:"doc-00"})).count;}
      if(state.status==="ready")break;
      assert.notEqual(state.status,"failed",JSON.stringify(state));
      await sleep(10);
    }
    const ms=Math.round(performance.now()-t0); assert.equal(state.status,"ready");
    const final=await post("search",{wiki_id,query:"doc-00"});assert.ok(final.count>0,JSON.stringify(final));
    if(set==="B") assert.ok((await post("search",{wiki_id,query:"zz-long"})).count>0);
    const result={run,set,files:files.length,sourceBytes:files.reduce((a,f)=>a+Buffer.byteLength(f.content),0),chunks:files.reduce((a,f)=>a+chunkText(f.content,{targetChars:28000}).length,0),modelCalls:calls,peak,ms,processingSearch,readySearch:final.count};results.push(result);console.log("BENCH_RESULT",JSON.stringify(result));
  }
  console.log("BENCH_SUMMARY",JSON.stringify({commit:execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim(),node:process.version,model:config.model,fixtureDelayMs:delay,wikiConcurrency:3,globalConcurrency:3,results}));
} finally {
  fixture.closeAllConnections();fixture.close();raw.close();rmSync(root,{recursive:true,force:true});
}
