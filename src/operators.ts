import {createHash} from 'node:crypto';
import {specs} from './native-functions.ts';
const ops=Object.freeze({'op.add':'+','op.subtract':'-','op.multiply':'*','op.divide':'/','op.less':'<','op.greater':'>','op.equals':'=='});
const names=Object.freeze({'op.add':'add','op.subtract':'subtract','op.multiply':'multiply','op.divide':'divide','op.less':'less','op.greater':'greater','op.equals':'equal'});
function operatorSites(target) {
  const nodes=new WeakMap(),sites=[],byId=new Map();
  function walk(value,path,owner){
    if(!value||typeof value!=='object')return;
    if(Object.hasOwn(ops,value.opcode)||Object.hasOwn(specs,value.opcode)){
      const id=JSON.stringify([target.name,owner,path]);
      nodes.set(value,id);const row={id,reviewId:reviewId(id),kind:Object.hasOwn(specs,value.opcode)?'function':'operator',opcode:value.opcode,target:target.name,owner,path};sites.push(row);byId.set(id,row);
    }
    if(value.opcode&&value.inputs)walk(value.inputs,path+'.inputs',owner);
    else if(Array.isArray(value))value.forEach((v,i)=>walk(v,path+'.'+i,owner));
    else for(const [k,v] of Object.entries(value))walk(v,path+'.'+k,owner);
  }
  for(const s of [...target.scripts,...target.procedures])walk(s.body,'body',s.variant||s.id);
  return {nodes,sites,byId};
}
function operatorSettings(options,source) {
  const mode=options.operatorMode||'off';
  const functionMode=options.functionMode??mode;
  if(!['off','probe','guarded','trial'].includes(mode))throw Error('Invalid operator mode: '+mode);
  if(!['off','probe','guarded','trial'].includes(functionMode))throw Error('Invalid function mode: '+functionMode);
  const profile=options.operatorProfile;
  if((mode==='trial'||functionMode==='trial') && !profile)throw Error('Trial requires an observed operator profile');
  if(profile && (profile.format!=='tw2gd/operator-profile-1'||profile.source!==source))throw Error('Operator profile is for a different SB3');
  const eligible=(Object.entries(profile?.sites||{}) as [string, any][]).filter(([,v])=>v.match>0&&v.diff===0&&v.invalid===0).map(([id])=>id);
  const chosen=profile?.selected==null?eligible:profile.selected;
  if(!Array.isArray(chosen)||chosen.some(id=>!eligible.includes(id)))throw Error('Operator selection includes a rejected or unobserved site');
  const proven=new Set(chosen),decisions={};
  const byReview=new Map(Object.keys(profile?.sites||{}).map(id=>[reviewId(id),id]));
  if(options.operatorDecisions && !(mode==='trial'||functionMode==='trial'))throw Error('Review decisions require trial mode');
  for(const [key,entry] of Object.entries(options.operatorDecisions||{}) as [string, any][]){
    const id=byReview.get(key);
    if(!id||!entry||!['native','compat'].includes(entry.decision)||typeof entry.reason!=='string'||!entry.reason.trim())throw Error('Invalid review decision: '+key);
    const data=profile.sites[id];decisions[id]=entry;
    if(entry.decision==='compat'){proven.delete(id);continue;}
    if(data.invalid>0)throw Error('A native type/domain error cannot be overridden: '+key);
    if(data.diff>0&&!options.allowReviewedDeviations)throw Error('Native difference requires --allow-reviewed-deviations: '+key);
    if(!data.match&&!data.diff)throw Error('Unobserved site cannot be approved: '+key);
    proven.add(id);
  }
  return {mode,functionMode,proven,decisions,observations:profile?.sites||{},trajectoryCases:profile?.trajectoryCases||{},enabled:mode!=='off'||functionMode!=='off'};
}
function reviewId(id){return 'TW-'+createHash('sha256').update(id).digest('hex').slice(0,12);}
function operationDescription(opcode) {
 if(specs[opcode])return {...specs[opcode],reference:opcode.startsWith('list.')?'scratch-vm/src/blocks/scratch3_data.js':'scratch-vm/src/compiler/jsexecute.js'};
 const op=ops[opcode];
 return {native:'a '+op+' b',reference:'scratch-vm/src/blocks/scratch3_operators.js',compat:['op.less','op.greater','op.equals'].includes(opcode)?'sMath.compare(a,b): numeric coercion, otherwise case-insensitive text comparison':'sMath.'+names[opcode]+'(a,b): number(a) '+op+' number(b)'};
}
function review(sites,settings){
 return sites.filter(s=>settings.observations[s.id]&&(settings.observations[s.id].diff||settings.observations[s.id].invalid||settings.trajectoryCases[s.id]||settings.decisions[s.id])).map(s=>{
   const stats=settings.observations[s.id];return {...s,...operationDescription(s.opcode),counts:{match:stats.match,diff:stats.diff,invalid:stats.invalid},example:stats.example||null,trajectoryCase:settings.trajectoryCases[s.id]||null,humanDecision:settings.decisions[s.id]||null};
 });
}
function reviewMarkdown(report) {
 const lines=['# Native primitive counterexample review','',`SB3 SHA-256: ${report.source}`,'',
   'These are observed reasons to keep the original Scratch-compatible implementation. Review each example before changing the candidate profile. Unobserved sites and statically proved native expressions are not listed here.',''];
 for(const row of report.review){
   lines.push(`## ${row.reviewId} · ${row.opcode}`,'',`- Source: ${row.target} / ${row.owner} / ${row.path}`,`- Generated: ${row.file||'(unknown)'}${row.line?':'+row.line:''}`,`- Native candidate: ${row.native}`,`- Scratch-compatible implementation: ${row.compat}`,`- Original VM reference: ${row.reference}`,`- Observations: ${row.counts.match} match; ${row.counts.diff} different; ${row.counts.invalid} invalid.`);
   if(row.example){
     const payload=JSON.stringify(row.example,null,2),runs=payload.match(/`+/g)||[],fence='`'.repeat(Math.max(3,...runs.map(x=>x.length+1)));
     lines.push('',fence+'json',payload,fence);
   } else lines.push('','No saved concrete example (legacy probe or trajectory-only rejection).');
   if(row.trajectoryCase)lines.push('',`Whole-trace rejection: ${JSON.stringify(row.trajectoryCase)}`);
   if(row.humanDecision)lines.push('',`Recorded reviewer decision: ${JSON.stringify(row.humanDecision)}`);
   lines.push('','Human decision: [ ] retain compatibility  [ ] investigate alternative native implementation','');
 }
 return lines.join('\n');
}
export {ops,names,operatorSites,operatorSettings,operationDescription,reviewId,review,reviewMarkdown};
