// Compare browser-oracle JSONL to Godot's --trace-behavior --trace-rng output.
import fs from 'node:fs';
const read=file=>fs.readFileSync(file,'utf8').split('\n').filter(Boolean);
const ref=read(process.argv[2]).map(x=>JSON.parse(x));
const log=read(process.argv[3]);
const actual=log.filter(x=>x.startsWith('TW2GD_BEHAVIOR ')).map(x=>JSON.parse(x.slice(15)));
const random=log.filter(x=>x.startsWith('TW2GD_RNG ')).map(x=>JSON.parse(x.slice(10)));
const stats: Record<string, any>={referenceFrames:ref.length,nativeFrames:actual.length,matchedFrames:0,leaves:0,numeric:0,exactNumeric:0,maxAbsoluteError:0,firstDifference:null,divergentFrames:[]};
function difference(a,b,at){
 if(a===null||b===null||typeof a!=='object'||typeof b!=='object'){
  stats.leaves++;
  if(typeof a==='number'&&typeof b==='number'){
   stats.numeric++;if(Object.is(a,b)||a===b)stats.exactNumeric++;
   const delta=Math.abs(a-b);stats.maxAbsoluteError=Math.max(stats.maxAbsoluteError,delta);
   return delta<=Math.max(1e-8,1e-9*Math.max(Math.abs(a),Math.abs(b)))?null:{at,expected:a,actual:b};
  }
  return a===b?null:{at,expected:a,actual:b};
 }
 if(Array.isArray(a)!==Array.isArray(b))return {at,expectedType:typeof a,actualType:typeof b};
 const ak=Object.keys(a),bk=Object.keys(b);
 if(ak.length!==bk.length||ak.some(k=>!Object.hasOwn(b,k)))return {at,expectedKeys:ak.length,actualKeys:bk.length};
 let first=null;
 for(const k of ak){const d=difference(a[k],b[k],at+'/'+k);if(!first&&d)first=d;}
 return first;
}
for(let i=0;i<Math.min(ref.length,actual.length);i++){
 const d=difference([ref[i].frame,ref[i].state],actual[i],String(i));
 if(d===null)stats.matchedFrames++;
 else {stats.divergentFrames.push(i);if(!stats.firstDifference)stats.firstDifference=d;}
}
const expectedRng=ref.flatMap(x=>x.rng);
const actualRng=random.filter(x=>x[0]<ref.length);
stats.random={expected:expectedRng.length,actual:actualRng.length,exact:JSON.stringify(expectedRng)===JSON.stringify(actualRng)};
console.log(JSON.stringify(stats,null,2));
if(stats.matchedFrames!==ref.length||!stats.random.exact)process.exitCode=1;
