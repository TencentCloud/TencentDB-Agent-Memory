import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import pLimit from "p-limit";
import { extractSource } from "./index.js";
import * as llmModule from "./llm.js";
import { createWikiSourceManager } from "../manager.js";
import { evictWikiDb, getReadDb, readSourceStates } from "../index-db.js";

const roots: string[] = [];
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const llmConfig = llmModule.normalizeLlmConfig({apiKey:"test",baseUrl:"http://127.0.0.1:1",model:"fixture"});
function root() {
  const path = mkdtempSync(join(tmpdir(), "wiki-chunks-")); roots.push(path);
  return path;
}
function document(dir: string, name: string, long = false) {
  const target=join(dir,name); writeFileSync(target, long ? "# Document\n\n" + "abc def ghi ".repeat(8000) : "# Short\n\nContent."); return target;
}
function page(title: string, body: string) {
  return `<<<FILE path="wiki/sources/${title}.md">>>\n---\ntype: source\ntitle: ${title}\n---\n\n${body}\n<<<END>>>`;
}
function model(chat: llmModule.LlmClient["chat"]): llmModule.LlmClient {return { config:llmConfig, chat };}
afterEach(() => {vi.restoreAllMocks(); for (const path of roots.splice(0)) rmSync(path,{recursive:true,force:true});});

describe("bounded parallel wiki chunk extraction", () => {
  it("keeps analysis before generation and last-chunk wins despite out-of-order completion", async () => {
    const dir=root(), source=document(dir,"large.md",true);
    let active=0, peak=0; const analyzed=new Set<string>(), finished:string[]=[];
    const llm=model(async ({label=""})=>{
      const [phase,tag]=label.split(":",2); const index=Number(tag.split("#")[1]);
      active++; peak=Math.max(peak,active);
      if (phase==="analysis") {await delay(index===1?40:1); analyzed.add(tag); active--; return "plan";}
      expect(analyzed.has(tag)).toBe(true); await delay(1); finished.push(tag); active--;
      return page("shared",`chunk ${index}`);
    });
    const result=await extractSource(dir,source,llmConfig,[],{llm,scheduleChunk:pLimit(2)});
    expect(peak).toBe(2);
    expect(finished[0]).not.toEqual("large.md#1");
    const last=Math.max(...finished.map(tag=>Number(tag.split("#")[1])));
    expect(result.get("wiki/sources/shared.md")).toContain(`chunk ${last}`);
    expect(result.size).toBe(1);
  });

  it("retains identical deterministic output when using a serial scheduler", async () => {
    const dir=root(), source=document(dir,"large.md",true);
    const chat=async ({label=""}:llmModule.ChatParams) => label.startsWith("analysis") ? "plan" : page("shared",label);
    const direct=await extractSource(dir,source,llmConfig,[],{llm:model(chat)});
    const parallel=await extractSource(dir,source,llmConfig,[],{llm:model(chat),scheduleChunk:pLimit(1)});
    expect(parallel).toEqual(direct);
  });

  it("drains in-flight calls on failure and skips queued chunks, without partial results", async () => {
    const dir=root(), source=document(dir,"large.md",true);
    let secondFinished=false; const started:string[]=[];
    const llm=model(async ({label=""})=>{
      started.push(label);
      if(label.endsWith("#1")) {await delay(5); throw new Error("fixture failure");}
      await delay(20); secondFinished=true; return page("shared","other result");
    });
    await expect(extractSource(dir,source,llmConfig,[],{llm,mode:"single-stage",scheduleChunk:pLimit(2)})).rejects.toThrow("fixture failure");
    expect(secondFinished).toBe(true);
    expect(started).toEqual(["generate:large.md#1","generate:large.md#2"]);
  });

  it("keeps incremental skips, locked pages, failed-source isolation and global concurrency in the real manager", async () => {
    const storage=root(), project=join(storage,"project");
    const manager=createWikiSourceManager(storage), name="test-wiki";
    manager.init({name,path:project});
    const raw=join(project,"raw","sources"), pages=join(project,"wiki","sources");
    mkdirSync(raw,{recursive:true});
    document(raw,"locked.md"); document(raw,"stable.md"); document(raw,"large.md",true); document(raw,"bad.md");
    const locked="---\ntype: source\ntitle: locked\nlocked: true\n---\n\nUSER LOCKED CONTENT";
    writeFileSync(join(pages,"locked.md"),locked);
    const calls:string[]=[]; let active=0,peak=0;
    const mock=model(async ({label=""})=>{
      calls.push(label); active++;peak=Math.max(peak,active);
      try {
        await delay(2);
        if(label.includes("bad.md")) throw new Error("bad source");
        if(label.startsWith("analysis:")) return "plan";
        if(label==="overview") return "overview";
        const title=label.split(":")[1].split(".md")[0];
        return page(title,`${title} verified page`);
      } finally {active--;}
    });
    vi.spyOn(llmModule,"createLlmClient").mockReturnValue(mock);
    try {
      await manager.ingest(name,llmConfig,{globalLlmLimit:pLimit(2)});
      expect(peak).toBe(2);
      expect(readFileSync(join(pages,"locked.md"),"utf8")).toBe(locked);
      expect(manager.search(name,"stable",20).results.some(result=>result.title==="stable")).toBe(true);
      expect(manager.search(name,"large",20).results.some(result=>result.title==="large")).toBe(true);
      const states=readSourceStates(getReadDb(name,project));
      expect(states.get("bad.md")?.status).toBe("failed");
      expect(states.get("large.md")?.status).toBe("ingested");
      calls.length=0;
      document(raw,"new.md");
      await manager.ingest(name,llmConfig,{globalLlmLimit:pLimit(1)});
      expect(calls.some(label=>label.includes("stable.md")||label.includes("locked.md")||label.includes("large.md"))).toBe(false);
      expect(calls.some(label=>label.includes("new.md"))).toBe(true);
      expect(readFileSync(join(pages,"locked.md"),"utf8")).toBe(locked);
      expect(manager.search(name,"new",20).results.some(result=>result.title==="new")).toBe(true);
    } finally {evictWikiDb(name); manager.remove(name);}
  });
});
