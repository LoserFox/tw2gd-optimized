// Aggregate one or more complete operator-probe runs for the same SB3.
// Only sites with a positive observation count and no counterexample may
// enter an experimental direct-operator trial.
import fs from 'node:fs';
const [manifestFile,output,...logs]=process.argv.slice(2);
if(!manifestFile||!output||!logs.length)throw Error('Usage: node scripts/operator-profile.js operator-sites.json profile.json PROBE.log [PROBE2.log...]');
const manifest=JSON.parse(fs.readFileSync(manifestFile,'utf8'));
if(manifest.format!=='tw2gd/operator-sites-1'||manifest.mode!=='probe')throw Error('Expected a probe manifest');
const known=new Set(manifest.sites.map(s=>s.id)),sites={};
for(const file of logs){
  const lines=fs.readFileSync(file,'utf8').split('\n').filter(l=>l.startsWith('TW2GD_OPERATOR_REPORT '));
  if(lines.length!==1)throw Error('Expected one complete operator report in '+file);
  for(const [id,counts] of Object.entries(JSON.parse(lines[0].slice('TW2GD_OPERATOR_REPORT '.length))) as [string, any][]){
    if(!known.has(id))throw Error('Unknown operator site: '+id);
    const aggregate: Record<string, any>=sites[id]||={match:0,diff:0,invalid:0};
    for(const key of ['match','diff','invalid']){
      if(!Number.isSafeInteger(counts[key])||counts[key]<0)throw Error('Invalid observation count');
      aggregate[key]+=counts[key];
    }
    if(!aggregate.example&&counts.example)aggregate.example=counts.example;
  }
}
const observed=Object.values(sites) as any[];
const byKind={operator:{sites:0,observed:0,eligible:0},function:{sites:0,observed:0,eligible:0}};
for(const site of manifest.sites){const kind=site.kind||'operator';if(!byKind[kind])continue;byKind[kind].sites++;const v=sites[site.id];if(v){byKind[kind].observed++;if(v.match>0&&!v.diff&&!v.invalid)byKind[kind].eligible++;}}
const result={format:'tw2gd/operator-profile-1',source:manifest.source,sites,summary:{byKind,totalSites:known.size,observedSites:observed.length,trialSites:observed.filter(x=>x.match>0&&!x.diff&&!x.invalid).length,observations:observed.reduce((n,x)=>n+x.match+x.diff+x.invalid,0),matching:observed.reduce((n,x)=>n+x.match,0),different:observed.reduce((n,x)=>n+x.diff,0),invalid:observed.reduce((n,x)=>n+x.invalid,0)}};
fs.writeFileSync(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});console.log(result.summary);
