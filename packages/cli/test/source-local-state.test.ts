import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OverlayRefusal } from "@superbee/core/record-overlay";
import { CliError } from "../src/errors.js";
import { commitRefusal, emptyAccepted, readSourceEnvelope, sourceEdition, sourceDigest, sourceMachineState, sourceStateFile, withSourceState, writeSourceEnvelope, type SourceEnvelope, type AcceptedStage } from "../src/source-local/state.js";
import { canonicalUserStateDir, hardenUserState } from "../src/user-state.js";
const observation=(title:string)=>({v:1 as const,profile:{id:"github-issues",version:1},cursor:null,open:false,records:{one:{after:{title},digest:title,missing:0,seen_at:"2026-10-19T00:00:00Z"}},complete_observations:0});
async function fixture(run:(f:{home:string;root:string;locks:string;file:string;envelope:SourceEnvelope})=>Promise<void>) {
 const home=await mkdtemp(join(tmpdir(),"source-state-")); const root=join(home,"bundle"),locks=join(home,"locks"); const file=sourceStateFile(root,"feeds/one"); const consent={root,feed:"feeds/one"};
 const envelope:SourceEnvelope={product:"superbee",schema_version:1,v:1,binding:{v:1,root,feed:"feeds/one",consent,digest:sourceDigest(consent),credential:{kind:"none"}},version:1,observation:observation("A"),accepted:emptyAccepted()};
 try {await withSourceState(root,"feeds/one",async()=>writeSourceEnvelope(file,envelope,home),home,locks); await run({home,root,locks,file,envelope});} finally {await rm(home,{recursive:true,force:true});}
}
function stage():AcceptedStage & {candidate:ReturnType<typeof emptyAccepted>|null} {
 return {candidate:null,snapshot:emptyAccepted,stagedSnapshot(){return this.candidate;},consume(){this.candidate=null;},discard(){this.candidate=null;}};
}
test("joint publication failure preserves matching old pair and discards staged acceptance",()=>fixture(async f=>{
 const a=stage(); a.candidate={v:1,entries:[{feed:"feeds/one",resource:"r",external_id:"one",target:"items/one",after:{title:"B"}}]};
 const machine=sourceMachineState(f.file,f.envelope,a,f.home,async()=>{throw new Error("injected crash");});machine.beginCommit();
 await assert.rejects(machine.write("feeds/one",observation("B"),"1"));assert.equal(a.candidate,null);
 const old=await readSourceEnvelope(f.file,f.home);assert.equal(old!.observation!.records.one!.after.title,"A");assert.deepEqual(old!.accepted,emptyAccepted());
}));
test("joint success publishes observation and acceptance together; ordinary writes reject a staged page",()=>fixture(async f=>{
 const a=stage();a.candidate={v:1,entries:[{feed:"feeds/one",resource:"r",external_id:"one",target:"items/one",after:{title:"B"}}]};
 const machine=sourceMachineState(f.file,f.envelope,a,f.home);await assert.rejects(machine.write("feeds/one",observation("B"),"1"));
 a.candidate={v:1,entries:[{feed:"feeds/one",resource:"r",external_id:"one",target:"items/one",after:{title:"B"}}]};machine.beginCommit();await machine.write("feeds/one",observation("B"),"1");
 const e=await readSourceEnvelope(f.file,f.home);assert.equal(e!.observation!.records.one!.after.title,"B");assert.equal(e!.accepted.entries[0]!.after.title,"B");assert.equal(a.candidate,null);
}));
test("envelope permissions, corrupt-file preservation and stale MachineState CAS",()=>fixture(async f=>{
 const path=join(canonicalUserStateDir(f.home),f.file);assert.equal((await stat(path)).mode&0o777,0o600);
 const machine=sourceMachineState(f.file,f.envelope,stage(),f.home);await assert.rejects(machine.write("feeds/one",observation("B"),"0"));
 await writeFile(path,"{broken",{mode:0o600});await assert.rejects(readSourceEnvelope(f.file,f.home));assert.equal(await readFile(path,"utf8"),"{broken");
}));
test("per-binding lock excludes simultaneous runner without waiting",()=>fixture(async f=>{
 let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(r=>entered=r);const hold=new Promise<void>(r=>release=r);
 const first=withSourceState(f.root,"feeds/one",async()=>{entered();await hold;},f.home,f.locks);await ready;
 try{await assert.rejects(withSourceState(f.root,"feeds/one",async()=>{},f.home,f.locks),e=>(e as {details?:{reason:string}}).details?.reason==="source_busy");}finally{release();await first;}
}));
test("consent serialization includes RegExp and provider rule semantics",()=>{
 assert.notEqual(sourceDigest({exclude:/a/i}),sourceDigest({exclude:/a/g}));assert.notEqual(sourceDigest({read_paths:["/a"]}),sourceDigest({read_paths:["/b"]}));
 assert.equal(sourceDigest({a:1,b:new Set(["z","x"])}),sourceDigest({b:new Set(["x","z"]),a:1}));
});

test("recognized source envelope survives the existing private-state harden recovery",()=>fixture(async f=>{
 const path=join(canonicalUserStateDir(f.home),f.file),before=await readFile(path,"utf8");await chmod(path,0o644);await chmod(canonicalUserStateDir(f.home),0o777);
 await hardenUserState(f.home);assert.equal((await stat(path)).mode&0o777,0o600);assert.equal(await readFile(path,"utf8"),before);
}));

test("per-binding state lock excludes an independent Node process",()=>fixture(async f=>{
 const moduleUrl=new URL("../src/source-local/state.ts",import.meta.url).href;
 const loader=fileURLToPath(new URL("./ts-loader.mjs",import.meta.url));
 const script=`import {withSourceState} from ${JSON.stringify(moduleUrl)};await withSourceState(${JSON.stringify(f.root)},"feeds/one",async()=>{process.stdout.write("ready");await new Promise(r=>process.stdin.once("data",r));},${JSON.stringify(f.home)},${JSON.stringify(f.locks)});`;
 const child=spawn(process.execPath,["--import",loader,"--input-type=module","-e",script],{stdio:["pipe","pipe","pipe"]});
 try {await once(child.stdout,"data");await assert.rejects(withSourceState(f.root,"feeds/one",async()=>{},f.home,f.locks),e=>(e as {details?:{reason:string}}).details?.reason==="source_busy");}
 finally {child.stdin.end("done");const [exit]=await once(child,"exit");assert.equal(exit,0);}
}));

test("snapshot envelope consent is closed and cannot carry credential fields",()=>fixture(async f=>{
 const consent={v:1,acquisition:"local-snapshot",root:f.root,feed:"feeds/one",document_version:"fixture",core_binding_digest:`sha256:${"a".repeat(64)}`,edition:"0.2",bounds:{input_bytes:2097152,records:10000,envelope_bytes:4194304}};
 for(const invalid of [{...consent,credential:{kind:"none"}},{...consent,token:"private-sentinel"},{...consent,core_binding_digest:null}]){
  const e={...f.envelope,binding:{...f.envelope.binding,consent:invalid,digest:sourceDigest(invalid)}};
  await writeFile(join(canonicalUserStateDir(f.home),f.file),JSON.stringify(e),{mode:0o600});await assert.rejects(readSourceEnvelope(f.file,f.home),error=>(error as {details?:{reason:string}}).details?.reason==="state_invalid");
 }
}));
test("source edition: undeclared is 0.1, 0.1 to 0.3 bind, a later edition is refused by name",()=>{
 assert.deepEqual([sourceEdition(undefined),sourceEdition(null),sourceEdition("0.1"),sourceEdition("0.2"),sourceEdition("0.3")],["0.1","0.1","0.1","0.2","0.3"]);
 assert.throws(()=>sourceEdition("0.4"),e=>e instanceof CliError && e.details?.reason==="okf_edition_unsupported" && (e.details as {edition?:string}).edition==="0.4" && /OKF 0\.1, 0\.2 and 0\.3 bundles.*"0\.4"/.test(e.message));
});
test("a failed commit reports the overlay's typed refusal and keeps other thrown text private",()=>{
 assert.deepEqual(commitRefusal(new OverlayRefusal("INVALID_INPUT","record-overlay writes OKF 0.1, 0.2 and 0.3 bundles, not 0.4",{reason:"okf-edition-unsupported",edition:"0.4"})),
  {code:"INVALID_INPUT",reason:"okf-edition-unsupported",message:"record-overlay writes OKF 0.1, 0.2 and 0.3 bundles, not 0.4"});
 assert.deepEqual(commitRefusal(new OverlayRefusal("POLICY_INVALID","owned-field steps need the policy's provider identity",{reason:"Not A Token!"})),{code:"POLICY_INVALID",message:"owned-field steps need the policy's provider identity"});
 assert.deepEqual(commitRefusal(new Error("provider text https://private.example/secret")),{code:"unclassified"});
});

test("edition support: local source runs bind and store OKF 0.1, 0.2 and 0.3 bundles",()=>fixture(async f=>{
 const values:Record<string,string|undefined>={"0.1":"0.1","0.2":"0.2","0.3":"0.3",undeclared:undefined,unknown:"0.4"};
 const refused='Local source operation refused (okf_edition_unsupported): source feeds write OKF 0.1, 0.2 and 0.3 bundles, and this bundle declares OKF "0.4".';
 const bound:Record<string,string>={"0.1":"0.1","0.2":"0.2","0.3":"0.3",undeclared:"0.1",unknown:refused};
 const stored:Record<string,string>={"0.1":"ok","0.2":"ok","0.3":"ok",undeclared:"state_invalid",unknown:"state_invalid"};
 for(const [edition,value] of Object.entries(values)){
  let got:string;try{got=sourceEdition(value);}catch(error){got=(error as Error).message;}
  assert.equal(got,bound[edition],edition);
  const consent={v:1,acquisition:"local-snapshot",root:f.root,feed:"feeds/one",document_version:"fixture",core_binding_digest:`sha256:${"a".repeat(64)}`,edition:value,bounds:{input_bytes:2097152,records:10000,envelope_bytes:4194304}};
  const e={...f.envelope,binding:{...f.envelope.binding,consent,digest:sourceDigest(consent)}};
  await writeFile(join(canonicalUserStateDir(f.home),f.file),JSON.stringify(e),{mode:0o600});
  try{await readSourceEnvelope(f.file,f.home);got="ok";}catch(error){got=String((error as {details?:{reason:string}}).details?.reason);}
  assert.equal(got,stored[edition],edition);
 }
}));
