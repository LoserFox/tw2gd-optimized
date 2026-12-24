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
// copies and finite arithmetic expressions. Type masks come from the pinned
// TW IR; NUMBER excludes NaN.
const FINITE_REPORTERS = new Set([
  'cast.toInteger', 'op.length', 'list.length', 'list.indexOf',
  'looks.costumeNumber', 'looks.backdropNumber', 'looks.size',
  'motion.x', 'motion.y', 'motion.direction',
  'mouse.x', 'mouse.y', 'timer.get', 'control.counter',
  'sensing.daysSince2000', 'sensing.year', 'sensing.month', 'sensing.date',
  'sensing.dayofweek', 'sensing.hour', 'sensing.minute', 'sensing.second',
]);

function isFiniteConstValue(v: any): boolean {
  return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e100;
}

function isNonZeroFiniteConstNode(node: any): boolean {
  if (!node || typeof node !== 'object') return false;
  const raw = node.opcode === 'cast.toNumber' ? node.inputs?.target : node;
  if (!raw || raw.opcode !== 'constant') return false;
  const v = raw.inputs?.value;
  if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) >= 1e-100 && Math.abs(v) < 1e100;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return false;
    const n = Number(trimmed);
    return Number.isFinite(n) && Math.abs(n) >= 1e-100 && Math.abs(n) < 1e100;
  }
  return false;
}

function stateTypes(targets) {
  const stage=targets.find(t=>t.stage),records=new Map();
  const ref=(t,v)=>records.get((v.scope==='stage'?stage.name:t.name)+'\0'+v.id);
  for(const t of targets)for(const v of t.vars)records.set(t.name+'\0'+v.id,{t,v,writes:[]});
  // Track every call-site argument passed to each procedure parameter so
  // finite-float variables and finite-float parameters reinforce each other.
  const paramCalls = new Map<string, Array<{t: any, ownerVariant: string | null, arg: any}>>();
  const paramKey = (t, variant, idx) => t.name + '\0' + variant + '\0' + idx;
  for (const t of targets) {
    for (const p of t.procedures) {
      for (let i = 0; i < p.args.length; i++) paramCalls.set(paramKey(t, p.variant, i), []);
    }
  }
  function walk(value,t,ownerVariant) {
    if(!value||typeof value!=='object')return;
    if(value.opcode==='var.set')ref(t,value.inputs.variable)?.writes.push({value:value.inputs.value,t,ownerVariant});
    if(value.opcode==='control.for')ref(t,value.inputs.variable)?.writes.push({value:{opcode:'constant',inputs:{value:0},type:InputType.NUMBER},t,ownerVariant});
    if(value.opcode==='procedures.call') {
      const args = value.inputs.arguments || [];
      for (let i = 0; i < args.length; i++) {
        paramCalls.get(paramKey(t, value.inputs.variant, i))?.push({t, ownerVariant, arg: args[i]});
      }
    }
    for(const child of Object.values(value))walk(child,t,ownerVariant);
  }
  for(const t of targets) {
    for(const s of t.scripts)walk(s.body,t,null);
    for(const p of t.procedures)walk(p.body,t,p.variant);
  }
  const numeric=new Set([...records.values()].filter(r=>r.v.type!=='list'&&typeof r.v.value==='number'));
  const stable=new Set([...numeric].filter(r=>isFiniteConstValue(r.v.value)));
  const numericParams=new Set([...paramCalls.entries()].filter(([,calls])=>calls.length>0).map(([k])=>k));
  const stableParams=new Set(numericParams);

  function isNumericExpr(node, t, ownerVariant): boolean {
    if (!node || typeof node !== 'object') return false;
    const op = node.opcode, a = node.inputs;
    if (op === 'var.get') return numeric.has(ref(t, a.variable));
    if (op === 'constant') return typeof a.value === 'number';
    if (op === 'procedures.argument') return ownerVariant != null && numericParams.has(paramKey(t, ownerVariant, a.index));
    return Boolean(node.type && (node.type & ~InputType.NUMBER_OR_NAN) === 0);
  }

  function isFiniteExpr(node, t, ownerVariant): boolean {
    if (!node || typeof node !== 'object') return false;
    const op = node.opcode, a = node.inputs;
    if (op === 'constant') return isFiniteConstValue(a.value);
    if (op === 'var.get') return stable.has(ref(t, a.variable));
    if (op === 'procedures.argument') return ownerVariant != null && stableParams.has(paramKey(t, ownerVariant, a.index));
    if (op === 'cast.toNumber') {
      // sMath.number() always returns a non-NaN float (NaN -> 0.0), matching
      // TurboWarp IR's own InputType.NUMBER tag on cast.toNumber.
      const target = a.target;
      if (target?.opcode === 'constant') {
        const v = target.inputs?.value;
        if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) < 1e100;
        if (typeof v === 'string') return !/^\s*[+-]?Infinity\s*$/i.test(v);
      }
      return true;
    }
    if (op === 'op.add' || op === 'op.subtract' || op === 'op.multiply') {
      return isFiniteExpr(a.left, t, ownerVariant) && isFiniteExpr(a.right, t, ownerVariant);
    }
    if (op === 'op.divide' || op === 'op.mod') {
      return isFiniteExpr(a.left, t, ownerVariant) && isNonZeroFiniteConstNode(a.right);
    }
    if (op === 'op.sin' || op === 'op.cos' || op === 'op.atan' ||
        op === 'op.abs' || op === 'op.floor' || op === 'op.ceiling' || op === 'op.round') {
      return isFiniteExpr(a.value, t, ownerVariant);
    }
    if (op === 'op.random') {
      return isFiniteExpr(a.low, t, ownerVariant) && isFiniteExpr(a.high, t, ownerVariant);
    }
    if (FINITE_REPORTERS.has(op)) return true;
    return Boolean(node.type && (node.type & ~InputType.NUMBER) === 0);
  }

  // Greatest fixed point for numeric (float, possibly NaN/Inf).
  let changed = true;
  while (changed) {
    changed = false;
    for (const r of numeric) {
      if (r.writes.some(w => !isNumericExpr(w.value, w.t, w.ownerVariant))) {
        numeric.delete(r);
        changed = true;
      }
    }
    for (const k of numericParams) {
      const calls = paramCalls.get(k)!;
      if (calls.some(c => !isNumericExpr(c.arg, c.t, c.ownerVariant))) {
        numericParams.delete(k);
        changed = true;
      }
    }
  }

  // Greatest fixed point for stable (finite non-NaN float).
  changed = true;
  while (changed) {
    changed = false;
    for (const r of stable) {
      if (r.writes.some(w => !isFiniteExpr(w.value, w.t, w.ownerVariant))) {
        stable.delete(r);
        changed = true;
      }
    }
    for (const k of stableParams) {
      const calls = paramCalls.get(k)!;
      if (calls.some(c => !isFiniteExpr(c.arg, c.t, c.ownerVariant))) {
        stableParams.delete(k);
        changed = true;
      }
    }
  }

  return {
    numeric:(t,v)=>numeric.has(ref(t,v)),
    stable:(t,v)=>stable.has(ref(t,v)),
    numericOwn:(t,id)=>numeric.has(records.get(t.name+'\0'+id)),
    stableParam:(t,variant,i)=>variant!=null&&stableParams.has(paramKey(t,variant,i)),
  };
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
