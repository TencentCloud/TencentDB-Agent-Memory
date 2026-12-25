import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { gateScopeFingerprint, buildGateCorpus, gateFeatures, loadGateCorpus, selectGateCandidates, validateGateProfile, predictGate, readGateProfile, type GateProfile } from "./l1-adaptive-dedup-gate.js";
import { batchDedup } from "./l1-dedup.js";
import { recallL1Candidates } from "../tools/l1-candidate-recall.js";
import type { L1SearchResult, IMemoryStore } from "../store/types.js";
import type { EmbeddingService } from "../store/embedding.js";
const filter = { teamId:"t",userId:"u",agentId:"a",sessionId:"s" };
const hit = (record_id: string, content: string, score: number): L1SearchResult => ({ record_id, content, score, type:"work_fact",priority:80,scene_name:"general",timestamp_str:"",timestamp_start:"",timestamp_end:"",version:1,session_key:"",session_id:"s",team_id:"t",task_id:"",user_id:"u",agent_id:"a",metadata_json:"{}" });
const a=hit("a","project status",0.9), b=hit("b","coffee",0.1);
const corpus=buildGateCorpus([a,b])!;
const profile=(): GateProfile=>({version:"l1-hgb-20-v1",backend:"sqlite",provider:"test",model:"test-model",dimensions:2,scopeFingerprint:gateScopeFingerprint(filter),scopeSize:2,topK:5,batchSize:1,threshold:0.5,riskBudget:0.025,calibration:{positiveGroups:600,missedGroups:0,upper95:0.01},estimator:{intercept:0,trees:[[[0,.5,1,2,0,false],[0,0,0,0,-2,true],[0,0,0,0,2,true]]]}});
function fixtures() {
  const caps={vectorSearch:true,ftsSearch:true,nativeHybridSearch:false,nativeBm25Search:false,sparseVectors:false,profileRows:false};
  const queryL1Paginated=vi.fn().mockResolvedValue({rows:[a,b],total:2});
  const searchL1Vector=vi.fn().mockResolvedValue([a,b]); const searchL1Fts=vi.fn().mockResolvedValue([hit("a",a.content,.2)]);
  const store={getCapabilities:()=>caps,isFtsAvailable:()=>true,isDegraded:()=>false,countL1:async()=>2,queryL1Paginated,searchL1Vector,searchL1Fts} as unknown as IMemoryStore;
  const embedding={getProviderInfo:()=>({provider:"test",model:"test-model"}),getDimensions:()=>2,isReady:()=>true,embed:async()=>new Float32Array([1,0]),embedBatch:async()=>[new Float32Array([1,0])],startWarmup:()=>{}} satisfies EmbeddingService;
  return {caps,store,embedding,queryL1Paginated,searchL1Vector,searchL1Fts};
}
describe("calibrated L1 shadow gate",()=>{
  it("validates bounded numeric trees and calibration metadata",()=>{
    const p=profile();expect(validateGateProfile(p)).toEqual(p);
    expect(validateGateProfile({...p,threshold:NaN})).toBeUndefined();
    expect(validateGateProfile({...p,calibration:{...p.calibration,upper95:.026}})).toBeUndefined();
    expect(validateGateProfile({...p,scopeSize:2049})).toBeUndefined();
    p.estimator.trees[0][0][2]=0;expect(validateGateProfile(p)).toBeUndefined();
    expect(predictGate(profile().estimator,[NaN])).toBeUndefined();
  });
  it("respects the numeric threshold, rejects unsupported dimensions and scoped snapshot drift",async()=>{
    const f=fixtures(),p=profile();expect(await loadGateCorpus(p,f.store,f.embedding,filter,5,1)).toEqual(corpus);
    expect(f.queryL1Paginated).toHaveBeenCalledWith({...filter,limit:3,offset:0});
    expect(await loadGateCorpus(p,f.store,f.embedding,{...filter,sessionId:"other"},5,1)).toBeUndefined();
    expect(await loadGateCorpus(p,f.store,f.embedding,filter,5,2)).toBeUndefined();
    expect(await loadGateCorpus({...p,model:"unknown"},f.store,f.embedding,filter,5,1)).toBeUndefined();
    f.queryL1Paginated.mockResolvedValue({rows:[a,b],total:3});
    expect(await loadGateCorpus(p,f.store,f.embedding,filter,5,1)).toBeUndefined();
    f.queryL1Paginated.mockResolvedValue({rows:[a,{...b,user_id:"other"}],total:2});
    expect(await loadGateCorpus(p,f.store,f.embedding,filter,5,1)).toBeUndefined();
    f.caps.nativeHybridSearch=true;expect(await loadGateCorpus(p,f.store,f.embedding,filter,5,1)).toBeUndefined();
  });
  it("computes 20 finite features and uses store score only when present",async()=>{
    const f=fixtures();const r=await recallL1Candidates({query:a.content,topK:6,vectorStore:f.store,embeddingService:f.embedding,includeEvidence:true,filter});
    const features=gateFeatures(a.content,r,corpus)!;expect(features).toHaveLength(2);expect(features[0].features).toHaveLength(20);
    expect(features[0].features.slice(0,5)).toEqual([.9,.2,1,1,1/61+1/61]);
    expect(features[1].features[1]).toBe(-1);expect(features[1].features.every(Number.isFinite)).toBe(true);
    expect(selectGateCandidates(profile(),a.content,r,corpus,new Set())?.map(x=>x.record_id)).toEqual(["a"]);
    expect(selectGateCandidates(profile(),a.content,r,corpus,new Set(["a"]))).toBeUndefined();
    expect(gateFeatures(a.content,r,buildGateCorpus([{...a,content:"changed"},b])!)).toBeUndefined();
    expect(gateFeatures(a.content,{...r,evidence:undefined},corpus)).toBeUndefined();
  });
  it("shadow mode keeps exactly the same prompt, LLM call count and write decisions",async()=>{
    const f=fixtures(),dir=mkdtempSync(join(tmpdir(),"l1-shadow-test-"));const path=join(dir,"profile.json");
    const p=profile();p.threshold=0.99;writeFileSync(path,JSON.stringify(p));
    const run=vi.fn().mockResolvedValue(JSON.stringify([{record_id:"new",action:"update",target_ids:["a"],merged_content:"project is complete"}]));
    const logger={debug:vi.fn(),info:vi.fn(),warn:vi.fn(),error:vi.fn()};const params={memories:[{record_id:"new",content:a.content,type:"work_fact" as const,priority:80,source_message_ids:[],metadata:{},scene_name:"general"}],config:{},filter,vectorStore:f.store,embeddingService:f.embedding,llmRunner:{run},logger};
    try {
      expect(readGateProfile(path)).toEqual(p);
      expect(readGateProfile("relative.json")).toBeUndefined();
      const baseline=await batchDedup(params);const baselinePrompt=run.mock.calls[0][0];
      expect(f.queryL1Paginated).not.toHaveBeenCalled();
      const shadow=await batchDedup({...params,conflictRecallShadowProfile:path});
      expect(shadow).toEqual(baseline);expect(run).toHaveBeenCalledTimes(2);expect(run.mock.calls[1][0]).toEqual(baselinePrompt);
      expect(f.queryL1Paginated).toHaveBeenCalledTimes(1);
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("proposedDirectStore=1"));
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("directStoreDisagreement=1"));
      await batchDedup({...params,conflictRecallShadowProfile:join(dir,"missing.json")});
      expect(run).toHaveBeenCalledTimes(3);expect(f.queryL1Paginated).toHaveBeenCalledTimes(1);
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
});
