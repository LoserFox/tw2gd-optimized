import { fileURLToPath, pathToFileURL } from 'node:url';
// Counterexample-guided operator selection on a complete native replay.
// Optional upstream JSONL is separately checked for an available original
// prefix. Accepted substitutions are tested together, not independently
// assumed to compose. Exhausted candidate budget leaves remaining sites
// on compatible emission. The resulting trial is trace-specific.
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {prepare,emit,writeProject} from '../src/compiler.ts';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function runGodot(dir,args){
 const p=spawnSync(process.env.GODOT||'godot',['--headless','--path',dir,...args],{encoding:'utf8',timeout:240000,maxBuffer:128*1024*1024});
 if(p.error||p.status||/SCRIPT ERROR:|ERROR:/.test(p.stderr+p.stdout))throw Error((p.error?.message||p.stderr||p.stdout).slice(-2500));
 return p.stdout;
}
function observations(log){
 return log.split('\n').filter(x=>x.startsWith('TW2GD_BEHAVIOR ')||x.startsWith('TW2GD_RNG ')).map(x=>JSON.parse(x.slice(x.indexOf(' ')+1)));
}
function equivalent(a,b){
 if(a===b)return true;
 if(typeof a!==typeof b||a==null||b==null||typeof a!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
 const keys=Object.keys(a);
 return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&equivalent(a[k],b[k]));
}
function firstDifference(a,b,at='trace'){
 if(equivalent(a,b))return null;
 if(a==null||b==null||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return {at,expected:a,actual:b};
 for(const k of new Set([...Object.keys(a),...Object.keys(b)])){
  if(!Object.hasOwn(a,k)||!Object.hasOwn(b,k))return {at:at+'/'+k,expected:a[k],actual:b[k]};
  const d=firstDifference(a[k],b[k],at+'/'+k);if(d)return d;
 }
 return {at,expected:a,actual:b};
}
async function lab(buffer,out,{frames=60,input,reference,seed=123456789,epochMs=1800000000000,budget=32,names}: Record<string, any>={}){
 const source=await prepare(buffer);await fs.mkdir(out);
 const runs=[];
 const opt={names};
 const args=['--fixed-fps',String(source.ir.config.framerate),'--quit-after',String(frames+1),'--','--rng-seed='+seed,'--clock-epoch-ms='+epochMs,'--trace-rng','--trace-behavior','--render-semantics',...(input?['--replay-input='+path.resolve(input)]:[])];
 const build=async(name,mode,profile=undefined)=>{
  const dir=path.join(out,name),project=await emit(source,{...opt,operatorMode:mode,operatorProfile:profile});
  if(project.ir.errors.length)throw Error(JSON.stringify(project.ir.errors));
  await writeProject(dir,project);
  runGodot(dir,['--import']);
  const log=runGodot(dir,args);await fs.writeFile(path.join(out,name+'.log'),log);
  return {dir,log,trace:observations(log)};
 };
 const baseline=await build('baseline','off');
 const probe=await build('probe','probe');
 if(!equivalent(baseline.trace,probe.trace))throw Error('Probe changed the native baseline; no specialization selected');
 if(reference){
  const verify=spawnSync(process.execPath,[path.join(__dirname,'compare-browser-trace.ts'),reference,path.join(out,'baseline.log')],{encoding:'utf8',maxBuffer:8*1024*1024});
  await fs.writeFile(path.join(out,'original-comparison.json'),verify.stdout);
  if(verify.status!==0)throw Error('Baseline differs from original trace');
 }
 const profileFile=path.join(out,'probe-profile.json');
 const aggregate=spawnSync(process.execPath,[path.join(__dirname,'operator-profile.ts'),path.join(probe.dir,'operator-sites.json'),profileFile,path.join(out,'probe.log')],{encoding:'utf8'});
 if(aggregate.status!==0)throw Error(aggregate.stderr);
 const profile=JSON.parse(await fs.readFile(profileFile,'utf8'));
 const eligible=(Object.entries(profile.sites) as [string, any][]).filter(([,v])=>v.match>0&&v.invalid===0&&v.diff===0).map(([id])=>id);
 let accepted=[],rejected=[],pending=[eligible],attempt=0,trajectoryCases={};
 while(pending.length&&attempt<budget){
  const batch=pending.shift();if(!batch.length)continue;
  const selected=[...accepted,...batch];
  const name='trial-'+(++attempt);
  let ok=false,error,difference;
  try{const trial=await build(name,'trial',{...profile,selected});ok=equivalent(baseline.trace,trial.trace);if(!ok){error='whole trajectory differs';difference=firstDifference(baseline.trace,trial.trace);}}
  catch(e){error=String(e.message).slice(-1000);}
  runs.push({name,attempted:batch.length,accepted:ok,error,firstDifference:difference});
  if(ok)accepted=selected;
  else if(batch.length===1){rejected.push(batch[0]);trajectoryCases[batch[0]]={reason:error,difference:difference||null};}
  else {const mid=Math.ceil(batch.length/2);pending.unshift(batch.slice(mid),batch.slice(0,mid));}
  console.log(name,ok?'MATCH':'DOWNGRADE',batch.length);
 }
 const selected={...profile,selected:accepted,rejectedByTrajectory:rejected,trajectoryCases,pending:pending.flat()};
 await fs.writeFile(path.join(out,'selected-profile.json'),JSON.stringify(selected,null,2)+'\n');
 const final=await build('selected','trial',selected);
 if(!equivalent(baseline.trace,final.trace))throw Error('Composed selection failed final replay');
 const report={format:'tw2gd/operator-lab-1',source:source.sourceHash,frames,seed,epochMs,probe:profile.summary,accepted:accepted.length,rejectedByTrajectory:rejected.length,untried:pending.flat().length,originalPrefixVerified:!!reference,runs};
 await fs.writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2)+'\n');
 return report;
}
if(process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href){
 const [file,out,...args]=process.argv.slice(2);
 if(!file||!out)throw Error('Usage: node scripts/operator-lab.js INPUT.sb3 NEW_DIR [--frames=60] [--input=events.json] [--reference=original.jsonl] [--budget=32] [--epoch-ms=1800000000000] [--names=aliases.json]');
 const arg=k=>args.find(s=>s.startsWith('--'+k+'='))?.slice(k.length+3);
 (async()=>console.log(await lab(await fs.readFile(file),out,{frames:Number(arg('frames')||60),input:arg('input'),reference:arg('reference'),budget:Number(arg('budget')||32),epochMs:Number(arg('epoch-ms')||1800000000000),names:arg('names')?JSON.parse(await fs.readFile(arg('names'),'utf8')):undefined})))().catch(e=>{console.error(e.message);process.exitCode=1});
}
export {lab,equivalent};
