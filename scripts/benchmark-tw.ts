import { fileURLToPath, pathToFileURL } from 'node:url';
// Same actual SB3 procedure, 1,000 calls x 1,000 increments, five timed runs.
// This is CPU logic only: not rendering, editor import, startup or game FPS.
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import hotDemo from '../examples/make-hot-demo.ts';
import {load} from '../src/frontend.ts';
import {prepare,emit,writeProject} from '../src/compiler.ts';
import {buildManaged} from '../src/lab/managed.ts';
import {godot} from '../src/lab/godot.ts';
import Thread from 'scratch-vm/src/engine/thread.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const median=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
async function benchmarkTW(buffer){
 const {vm}=await load(buffer);
 try{
  const rt=vm.runtime,target=rt.targets[1],stage=rt.targets[0],thread=new Thread('start');
  thread.target=target;thread.blockContainer=target.blocks;
  const compiled=thread.getCompiledScript();let invoke;
  const procedure=compiled.procedures.get('Wadvance %s');
  if(!procedure||procedure.yields)throw Error('Expected compiled atomic procedure');
  const factory=procedure.factory;
  procedure.factory=(actor,get,set)=>factory(actor,get,fn=>{invoke=fn;set(fn);});
  vm.greenFlag();
  rt.sequencer.stepThread(rt.threads[0]);
  if(typeof invoke!=='function')throw Error('Could not capture compiled TW procedure');
  for(let i=0;i<100;i++)invoke(12);
  const samples=[];
  for(let r=0;r<5;r++){
   stage.variables['score-id'].value=0;
   const start=performance.now();
   for(let i=0;i<1000;i++)invoke(12);
   const elapsed=(performance.now()-start)*1000;
   const score=stage.variables['score-id'].value;
   if(score!==12000000)throw Error('TW final score '+score);
   samples.push(elapsed);
  }
  return {backend:'TurboWarp compiled JS',microseconds:samples,median:median(samples),score:12000000};
 }finally{vm.quit();}
}
async function benchmarkGodot(source,out,name,options,probe=false){
 const dir=path.join(out,name),project=await emit(source,options);
 if(project.ir.errors.length)throw Error(JSON.stringify(project.ir.errors));
 await writeProject(dir,project);
 if(options.csharpHotspots)await buildManaged(dir);
 const main=path.join(dir,'main.gd'),code=await fs.readFile(main,'utf8');
 const rounds=probe?1:5;
 const bench=`\tfor _i in range(100):
		actors[1].proc_advance(12.0)
	for _r in range(${rounds}):
		actors[0].v_score = 0.0
		var start := Time.get_ticks_usec()
		for _i in range(1000):
			actors[1].proc_advance(12.0)
		print("TW2GD_BENCH ", JSON.stringify([Time.get_ticks_usec() - start, actors[0].v_score]))
	get_tree().quit()
`;
 const next=code.replace('\tfor actor in actors:\n\t\tactor.green_flag()\n\t_observe()',bench);
 if(next===code)throw Error('Unexpected generated scheduler in benchmark');
 await fs.writeFile(main,next);godot(dir,'--import');
 const log=godot(dir),samples=log.split('\n').filter(l=>l.startsWith('TW2GD_BENCH ')).map(x=>JSON.parse(x.slice(12)));
 await fs.writeFile(path.join(out,name+'.log'),log);
 if(samples.length!==rounds||samples.some(x=>x[1]!==12000000))throw Error(name+' final score mismatch');
 return {backend:name,microseconds:samples.map(x=>x[0]),median:median(samples.map(x=>x[0])),score:12000000};
}
async function run(out){
 await fs.mkdir(out);
 const buffer=await hotDemo(),source=await prepare(buffer);
 const report=[await benchmarkTW(buffer)];
 report.push(await benchmarkGodot(source,out,'GDScript-compatible',{}));
 await benchmarkGodot(source,out,'probe',{operatorMode:'probe'},true);
 const profile=path.join(out,'profile.json'),p=spawnSync(process.execPath,[path.join(__dirname,'operator-profile.ts'),path.join(out,'probe/operator-sites.json'),profile,path.join(out,'probe.log')],{encoding:'utf8'});
 if(p.status!==0)throw Error(p.stderr);
 report.push(await benchmarkGodot(source,out,'GDScript-native-trial',{operatorMode:'trial',operatorProfile:JSON.parse(await fs.readFile(profile,'utf8'))}));
 report.push(await benchmarkGodot(source,out,'CSharp-hotspot',{csharpHotspots:true}));
 await fs.writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2)+'\n');
 console.log(JSON.stringify(report,null,2));
}
if(process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)run(process.argv[2]).catch(e=>{console.error(e);process.exitCode=1});
