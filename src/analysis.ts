import twEnums from 'scratch-vm/src/compiler/enums.js';
const { InputType } = twEnums;

// Walk every reachable call site, including nested loop and branch bodies.
// A warp variant gets its own signature, independent of the regular version.
function numericParameters(target) {
  const masks = new Map();
  function visit(blocks) {
    for (const { opcode, inputs } of blocks) {
      if (opcode === 'procedures.call') {
        const seen = masks.get(inputs.variant) || [];
        masks.set(
          inputs.variant,
          inputs.arguments.map((arg, i) => (seen[i] || 0) | arg.type),
        );
      }
      for (const nested of [inputs.do, inputs.whenTrue, inputs.whenFalse]) {
        if (nested?.blocks) visit(nested.blocks);
      }
    }
  }
  for (const script of [...target.scripts, ...target.procedures]) visit(script.body);
  const result = new Map();
  for (const [variant, types] of masks) {
    result.set(
      variant,
      types.map((type) => type !== 0 && (type & ~InputType.NUMBER) === 0),
    );
  }
  return result;
}
export { numericParameters };

// Prove procedures do not need a scheduler context by allowing only
// operations with no suspension, thread creation, restart or cancellation.
// Unknown operations and recursive cycles always retain the context.
function contextFreeProcedures(target) {
  const procedures = new Map<string, any>(target.procedures.map(p => [p.variant,p]));
  const cache = new Map(),active=new Set();
  const safe = new Set(['control.if','control.stopScript','procedures.return','noop','var.set',
    'list.add','list.deleteAll','list.delete','list.instert','list.replace',
    'motion.changeX','motion.changeY','motion.setXY','motion.setX','motion.setY','motion.step',
    'motion.setDirection','motion.setRotationStyle','looks.show','looks.hide',
    'looks.setSize','looks.changeSize','looks.nextCostume','looks.switchCostume',
    'looks.setEffect','looks.changeEffect','looks.clearEffects','looks.say','looks.think',
    'pen.clear','pen.down','pen.up','pen.setSize','pen.changeSize','pen.setColor','pen.setParam','pen.changeParam','pen.stamp']);
  function inspect(value) {
    if (!value || typeof value !== 'object') return true;
    if (value.opcode && value.inputs) {
      if (value.opcode === 'procedures.call') return prove(value.inputs.variant) && value.inputs.arguments.every(inspect);
      // A reporter cannot invoke the scheduler except through procedures.
      // Still recursively inspect its operands for calls.
      if (value.type === undefined && !safe.has(value.opcode)) return false;
      return inspect(value.inputs);
    }
    return Object.values(value).every(inspect);
  }
  function prove(variant) {
    if (cache.has(variant)) return cache.get(variant);
    if (active.has(variant)) return false;
    const p=procedures.get(variant);
    if (!p || p.yields) return false;
    active.add(variant);
    const result=p.body.every(inspect);
    active.delete(variant);
    cache.set(variant,result);
    return result;
  }
  return new Set(target.procedures.filter(p=>prove(p.variant)).map(p=>p.variant));
}
export { contextFreeProcedures };

// Scratch command procedures have no observable return value when they are
// never used as reporters and have no explicit value-return statement.
function commandProcedures(target) {
  const commands=new Set(target.procedures.map(p=>p.variant));
  function walk(value,owner) {
    if(!value||typeof value!=='object')return;
    if(value.opcode==='procedures.call'&&value.type!==undefined)commands.delete(value.inputs.variant);
    if(value.opcode==='procedures.return'&&owner)commands.delete(owner);
    for(const child of Object.values(value))walk(child,owner);
  }
  for(const s of target.scripts)walk(s.body,null);
  for(const p of target.procedures)walk(p.body,p.variant);
  return commands;
}

// Whole-project, flow-insensitive numeric proof. Initial values and every
// reachable write (including writes by other sprites to Stage) constrain
// a variable. Iterate the greatest fixed point for variable-to-variable
// copies. Type masks come from the pinned TW IR; NUMBER excludes NaN.
function stateTypes(targets) {
  const stage=targets.find(t=>t.stage),records=new Map();
  const ref=(t,v)=>records.get((v.scope==='stage'?stage.name:t.name)+'\0'+v.id);
  for(const t of targets)for(const v of t.vars)records.set(t.name+'\0'+v.id,{t,v,writes:[]});
  function walk(value,t) {
    if(!value||typeof value!=='object')return;
    if(value.opcode==='var.set')ref(t,value.inputs.variable)?.writes.push(value.inputs.value);
    if(value.opcode==='control.for')ref(t,value.inputs.variable)?.writes.push({type:InputType.NUMBER});
    for(const child of Object.values(value))walk(child,t);
  }
  for(const t of targets)for(const s of [...t.scripts,...t.procedures])walk(s.body,t);
  const numeric=new Set([...records.values()].filter(r=>r.v.type!=='list'&&typeof r.v.value==='number'));
  const stable=new Set([...numeric].filter(r=>!Number.isNaN(r.v.value)));
  function infer(set,mask) {
    let changed=true;
    while(changed) {
      changed=false;
      for(const r of set) if(r.writes.some(value=>{
        if(value.opcode==='var.get')return !set.has(ref(r.t,value.inputs.variable));
        if(value.opcode==='constant')return typeof value.inputs.value!=='number'||(!(mask&InputType.NUMBER_NAN)&&Number.isNaN(value.inputs.value));
        return !value.type || (value.type&~mask)!==0;
      })) {set.delete(r);changed=true;}
    }
  }
  infer(numeric,InputType.NUMBER_OR_NAN);infer(stable,InputType.NUMBER);
  return {numeric:(t,v)=>numeric.has(ref(t,v)),stable:(t,v)=>stable.has(ref(t,v)),numericOwn:(t,id)=>numeric.has(records.get(t.name+'\0'+id))};
}
export { commandProcedures };
export { stateTypes };

// A Scratch custom-block argument is immutable for an invocation. If all its
// uses first convert it to a number, coerce at the call boundary once instead
// of scattering conversions inside the procedure. Preserve raw argument
// values for closure-recording builds and for any mixed/unknown use.
function numericArgumentUse(target) {
  const result=new Map();
  for(const p of target.procedures) {
    const seen=p.args.map(()=>false),bad=p.args.map(()=>false);
    function visit(value,parent) {
      if(!value||typeof value!=='object')return;
      if(value.opcode==='procedures.argument') {
        const i=value.inputs.index;seen[i]=true;
        if(parent?.opcode!=='cast.toNumber'||parent.inputs.target!==value)bad[i]=true;
        return;
      }
      if(value.opcode&&value.inputs) {
        for(const child of Object.values(value.inputs))visit(child,value);
      } else for(const child of Object.values(value))visit(child,parent);
    }
    visit(p.body,null);
    result.set(p.variant,seen.map((used,i)=>used&&!bad[i]));
  }
  return result;
}
export { numericArgumentUse };
