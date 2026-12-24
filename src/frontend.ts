import Zip from '@turbowarp/jszip';
import VM from 'scratch-vm/src/virtual-machine.js';
import Thread from 'scratch-vm/src/engine/thread.js';
import sb3 from 'scratch-vm/src/serialization/sb3.js';
import twIrgen from 'scratch-vm/src/compiler/irgen.js';
const { IRGenerator } = twIrgen;

// Reject cycles before entering TW's linked-stack walk. Procedure recursion
// uses calls, not block graph edges, and is handled separately in the backend.
function validateGraph(blocks) {
  const active = new Set(),
    seen = new Set();
  function visit(id) {
    if (id == null || seen.has(id)) return;
    if (active.has(id)) throw Error('Cyclic block graph at ' + id);
    const block = Object.hasOwn(blocks, id) && blocks[id];
    if (!block) throw Error('Missing block ' + id);
    active.add(id);
    visit(block.next);
    for (const input of Object.values(block.inputs || {}) as any[]) {
      for (const child of input.slice(1)) if (typeof child === 'string') visit(child);
    }
    active.delete(id);
    seen.add(id);
  }
  Object.keys(blocks).forEach(visit);
}

async function load(buffer) {
  const zip = await Zip.loadAsync(buffer);
  const data = JSON.parse(await zip.file('project.json').async('string'));
  if (data.targets.filter((t) => t.isStage).length !== 1) throw Error('Expected one stage');
  const vm = new VM();
  // Deserialize without installing extensions, loading remote URLs or executing scripts.
  const targets = data.targets.map((t) => {
    validateGraph(t.blocks);
    return { ...structuredClone(t), costumes: [], sounds: [], currentCostume: 0 };
  });
  const imported = await sb3.deserialize({ targets }, vm.runtime);
  imported.targets.forEach((target, i) => {
    const source = data.targets[i];
    target.sprite.costumes = source.costumes;
    target.sprite.sounds = source.sounds;
    target.currentCostume = source.currentCostume;
    vm.runtime.addTarget(target);
  });
  const layerByTarget=new Map<any, any>(imported.targets.map((target,i)=>[target,(imported as any).layerOrder?.[i] ?? data.targets[i].layerOrder ?? i]));
  vm.runtime.executableTargets.sort((a,b)=>layerByTarget.get(a)-layerByTarget.get(b));
  return { zip, data, vm };
}

// The JSON boundary is deliberately before TW's JS-specific optimizations.
// Only metadata and event registration come from the project, all bodies come from IR.
function lower({ vm, data }) {
  const errors = [];
  const targets = vm.runtime.targets.map((target, i) => {
    const scripts = [],
      unattached = [],
      procedures = new Map();
    const name = target.getName();
    for (const id of target.blocks.getScripts()) {
      const hat = target.blocks.getBlock(id);
      if (hat.opcode === 'procedures_definition') continue; // reached via TW dependencies
      // Scratch starts hats, not loose top-level stacks/reporters in the editor.
      // Record those native stacks for provenance instead of treating them as events.
      // Unknown extension hats remain diagnostics rather than silently omitted.
      if (
        !vm.runtime.getIsHat(hat.opcode) &&
        (/^(motion|looks|sound|control|sensing|operator|data|pen|argument)_/.test(hat.opcode) ||
          ['event_broadcast', 'event_broadcastandwait', 'procedures_call','procedures_prototype'].includes(hat.opcode))
      ) {
        unattached.push({ id, opcode: hat.opcode });
        continue;
      }
      const thread = new Thread(id);
      thread.target = target;
      thread.blockContainer = target.blocks;
      try {
        const ir = new IRGenerator(thread).generate();
        scripts.push({
          event: hat.opcode,
          key: hat.fields?.KEY_OPTION?.value,
          broadcast: hat.fields?.BROADCAST_OPTION?.value,
          backdrop: hat.fields?.BACKDROP?.value,
          ...script(ir.entry),
        });
        for (const [key, proc] of Object.entries(ir.procedures) as [string, any][]) {
          procedures.set(key, { variant: key, name: proc.procedureCode, ...script(proc) });
        }
      } catch (err) {
        errors.push({ target: name, block: id, opcode: hat.opcode, reason: err.message });
      }
    }
    const vars = (Object.entries(target.variables) as [string, any][])
      .filter(([,v]) => v.type === '' || v.type === 'list')
      .map(([key,{name,type,value}]) => ({id:key,name,type,value}));
    const { layerOrder, costumes, sounds, volume, currentCostume, rotationStyle } = data.targets[i];
    return {
      name,
      stage: target.isStage,
      vars,
      scripts,
      unattached,
      procedures: [...procedures.values()],
      x: target.x,
      y: target.y,
      direction: target.direction,
      size: target.size,
      visible: target.visible,
      layerOrder,
      costumes,
      sounds,
      volume,
      currentCostume,
      rotationStyle,
    };
  });
  for (let i=0;i<targets.length;i++) {
    targets[i].vars=(Object.entries(vm.runtime.targets[i].variables) as [string, any][])
      .filter(([,v])=>v.type===''||v.type==='list')
      .map(([key,{name,type,value}])=>({id:key,name,type,value}));
  }
  // TurboWarp persists runtime options as a JSON comment on Stage.
  // This is project data, never JavaScript; only explicit bounded options
  // are copied into the native project.
  const config={width:480,height:360,framerate:30,hq:false,fencing:true,miscLimits:true};
  const stageData=data.targets.find(t=>t.isStage);
  for(const comment of Object.values(stageData.comments||{}) as any[]){
    const line=String(comment.text||'').split('\n').find(x=>x.trim().endsWith('// _twconfig_'));
    if(!line)continue;
    try{
      const opt=JSON.parse(line.slice(0,line.lastIndexOf('// _twconfig_')).trim());
      for(const k of ['width','height'])if(Number.isInteger(opt[k])&&opt[k]>0&&opt[k]<=4096)config[k]=opt[k];
      if(Number.isInteger(opt.framerate)&&opt.framerate>0&&opt.framerate<=240)config.framerate=opt.framerate;
      if(typeof opt.hq==='boolean')config.hq=opt.hq;
      for(const k of ['fencing','miscLimits'])if(typeof opt.runtimeOptions?.[k]==='boolean')config[k]=opt.runtimeOptions[k];
    }catch(e){errors.push({target:stageData.name,opcode:'twconfig',reason:'Malformed TurboWarp settings'});}
    break;
  }
  return { format: 'tw2gd/1', targets, errors, monitors: data.monitors || [], config };
}

function script(s) {
  return {
    id: s.topBlockId,
    args: s.arguments,
    warp: s.isWarp,
    yields: s.yields,
    body: s.stack?.blocks || [],
  };
}

export { load, lower };
