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

// Canonical integer strings ("0", "1", "-5", ...) have identical behavior to
// float64 in every Scratch numeric, string (sMath.text(1.0) == "1"), boolean,
// and comparison operation — differing ONLY in name-sensitive sinks (costume,
// backdrop, sound, sprite-target names, or list items that may flow there).
export function canonicalIntString(v: any): number | null {
  if (typeof v !== 'string') return null;
  if (!/^-?(?:0|[1-9]\d{0,14})$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

function evalConstNumber(node: any): number | null {
  if (!node || typeof node !== 'object') return null;
  if (node.opcode === 'cast.toNumber') return evalConstNumber(node.inputs?.target);
  if (node.opcode === 'constant') {
    const v = node.inputs?.value;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return null;
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }
  const op = node.opcode, a = node.inputs;
  if (op === 'op.add' || op === 'op.subtract' || op === 'op.multiply' || op === 'op.divide') {
    const l = evalConstNumber(a?.left), r = evalConstNumber(a?.right);
    if (l === null || r === null) return null;
    const res = op === 'op.add' ? l + r : op === 'op.subtract' ? l - r : op === 'op.multiply' ? l * r : (r === 0 ? NaN : l / r);
    return Number.isFinite(res) ? res : null;
  }
  return null;
}

function isNonZeroFiniteConstNode(node: any): boolean {
  const n = evalConstNumber(node);
  return n !== null && Math.abs(n) >= 1e-100 && Math.abs(n) < 1e100;
}

function isInfinityConstNode(node: any): boolean {
  if (!node || typeof node !== 'object') return false;
  const raw = node.opcode === 'cast.toNumber' ? node.inputs?.target : node;
  if (!raw || raw.opcode !== 'constant') return false;
  const v = raw.inputs?.value;
  if (typeof v === 'number') return !Number.isFinite(v) || Math.abs(v) >= 1e100;
  if (typeof v === 'string') return /^\s*[+-]?Infinity\s*$/i.test(v);
  return false;
}

function stateTypes(targets, useNumericArgs = false) {
  const stage=targets.find(t=>t.stage),records=new Map();
  const ref=(t,v)=>records.get((v.scope==='stage'?stage.name:t.name)+'\0'+v.id);
  for(const t of targets)for(const v of t.vars)records.set(t.name+'\0'+v.id,{t,v,writes:[]});
  // Track every call-site argument passed to each procedure parameter so
  // finite-float variables and finite-float parameters reinforce each other.
  const paramCalls = new Map<string, Array<{t: any, ownerVariant: string | null, arg: any}>>();
  const paramKey = (t, variant, idx) => t.name + '\0' + variant + '\0' + idx;
  const coercedParams = new Set<string>();
  for (const t of targets) {
    const numUse = useNumericArgs ? numericArgumentUse(t) : null;
    for (const p of t.procedures) {
      const flags = numUse?.get(p.variant);
      for (let i = 0; i < p.args.length; i++) {
        const pk = paramKey(t, p.variant, i);
        paramCalls.set(pk, []);
        if (flags?.[i]) coercedParams.add(pk);
      }
    }
  }
  const nameSensitiveVars = new Set<any>();
  const nameSensitiveParams = new Set<string>();
  const varNumericUse = new Set<any>();
  const varCopyEdges: Array<{dst: any, src: any}> = [];
  const paramToVarEdges: Array<{dst: any, param: string}> = [];
  const varToParamEdges: Array<{param: string, src: any}> = [];
  const paramToParamEdges: Array<{dst: string, src: string}> = [];

  function markTaintedExpr(node, t, ownerVariant) {
    if (!node || typeof node !== 'object') return;
    if (node.opcode === 'var.get') {
      const r = ref(t, node.inputs.variable);
      if (r) nameSensitiveVars.add(r);
      return;
    }
    if (node.opcode === 'procedures.argument' && ownerVariant != null) {
      nameSensitiveParams.add(paramKey(t, ownerVariant, node.inputs.index));
      return;
    }
    // Arithmetic, string-building, and casts erase the string-vs-number distinction
    // of canonical integer strings ("1" vs 1.0); only direct variable/param flow preserves it.
  }

  function recordNumericRead(node, t) {
    if (!node || typeof node !== 'object') return;
    if (node.opcode === 'var.get') {
      const r = ref(t, node.inputs.variable);
      if (r) varNumericUse.add(r);
    }
  }

  const NAME_SENSITIVE_FIELDS: Record<string, string[]> = {
    'looks.switchCostume': ['costume'],
    'looks.switchBackdrop': ['backdrop'],
    'control.createClone': ['target'],
    'sensing.touching': ['object'],
    'sensing.distance': ['target'],
    'sensing.of': ['object'],
    'sensing.of.var': ['object'],
    'sensing.of.volume': ['object'],
    'sensing.of.x': ['object'],
    'sensing.of.y': ['object'],
    'sensing.of.direction': ['object'],
    'sensing.of.size': ['object'],
    'sensing.of.costumeNumber': ['object'],
    'sensing.of.costumeName': ['object'],
    'list.add': ['item'],
    'list.instert': ['item'],
    'list.replace': ['item'],
    'procedures.return': ['value'],
  };

  function walk(value,t,ownerVariant) {
    if(!value||typeof value!=='object')return;
    const op = value.opcode;
    if(op==='var.set') {
      const dst = ref(t, value.inputs.variable);
      const rhs = value.inputs.value;
      dst?.writes.push({value:rhs,t,ownerVariant});
      if (dst && rhs?.opcode === 'var.get') {
        const src = ref(t, rhs.inputs.variable);
        if (src) varCopyEdges.push({dst, src});
      } else if (dst && rhs?.opcode === 'procedures.argument' && ownerVariant != null) {
        paramToVarEdges.push({dst, param: paramKey(t, ownerVariant, rhs.inputs.index)});
      }
    }
    if(op==='control.for') {
      const r = ref(t, value.inputs.variable);
      r?.writes.push({value:{opcode:'constant',inputs:{value:0},type:InputType.NUMBER},t,ownerVariant});
      if (r) varNumericUse.add(r);
    }
    if(op==='procedures.call') {
      const args = value.inputs.arguments || [];
      for (let i = 0; i < args.length; i++) {
        const pk = paramKey(t, value.inputs.variant, i);
        paramCalls.get(pk)?.push({t, ownerVariant, arg: args[i]});
        if (coercedParams.has(pk)) recordNumericRead(args[i], t);
        if (args[i]?.opcode === 'var.get') {
          const src = ref(t, args[i].inputs.variable);
          if (src) varToParamEdges.push({param: pk, src});
        } else if (args[i]?.opcode === 'procedures.argument' && ownerVariant != null) {
          paramToParamEdges.push({dst: pk, src: paramKey(t, ownerVariant, args[i].inputs.index)});
        }
      }
    }
    if (op && Object.hasOwn(NAME_SENSITIVE_FIELDS, op)) {
      for (const f of NAME_SENSITIVE_FIELDS[op]) markTaintedExpr(value.inputs?.[f], t, ownerVariant);
    }
    if (op === 'compat') {
      const cop = value.inputs?.opcode;
      const cin = value.inputs?.inputs || {};
      if (cop === 'sound_play' || cop === 'sound_playuntildone') markTaintedExpr(cin.SOUND_MENU, t, ownerVariant);
      else if (cop === 'motion_goto' || cop === 'motion_glideto') markTaintedExpr(cin.TO, t, ownerVariant);
      else if (cop === 'motion_pointtowards') markTaintedExpr(cin.TOWARDS, t, ownerVariant);
      else if (cop === 'looks_switchbackdroptoandwait') markTaintedExpr(cin.BACKDROP, t, ownerVariant);
    }
    if (op === 'cast.toNumber') recordNumericRead(value.inputs?.target, t);
    if (op === 'op.equals' || op === 'op.less' || op === 'op.greater') {
      const l = value.inputs?.left, r = value.inputs?.right;
      if (l?.opcode === 'constant' && typeof l.inputs?.value === 'number') recordNumericRead(r, t);
      if (r?.opcode === 'constant' && typeof r.inputs?.value === 'number') recordNumericRead(l, t);
    }
    for(const child of Object.values(value))walk(child,t,ownerVariant);
  }
  for(const t of targets) {
    // Only walk procedures reachable from hat scripts; dead/uncalled procedures
    // cannot execute at runtime and should not poison variable types.
    const procByVar = new Map(t.procedures.map(p => [p.variant, p]));
    const reachable = new Set<string>();
    const queue: any[] = [];
    const scanCalls = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (node.opcode === 'procedures.call') {
        const v = node.inputs?.variant;
        if (v && procByVar.has(v) && !reachable.has(v)) {
          reachable.add(v);
          queue.push(procByVar.get(v));
        }
      }
      for (const c of Object.values(node)) scanCalls(c);
    };
    for (const s of t.scripts) {
      walk(s.body, t, null);
      scanCalls(s.body);
    }
    while (queue.length) {
      const p = queue.pop();
      walk(p.body, t, p.variant);
      scanCalls(p.body);
    }
  }
  // Propagate name-sensitivity backward through variable copies and calls.
  let taintChanged = true;
  while (taintChanged) {
    taintChanged = false;
    for (const {dst, src} of varCopyEdges) {
      if (nameSensitiveVars.has(dst) && !nameSensitiveVars.has(src)) { nameSensitiveVars.add(src); taintChanged = true; }
    }
    for (const {dst, param} of paramToVarEdges) {
      if (nameSensitiveVars.has(dst) && !nameSensitiveParams.has(param)) { nameSensitiveParams.add(param); taintChanged = true; }
    }
    for (const {param, src} of varToParamEdges) {
      if (nameSensitiveParams.has(param) && !nameSensitiveVars.has(src)) { nameSensitiveVars.add(src); taintChanged = true; }
    }
    for (const {dst, src} of paramToParamEdges) {
      if (nameSensitiveParams.has(dst) && !nameSensitiveParams.has(src)) { nameSensitiveParams.add(src); taintChanged = true; }
    }
  }
  const canCoerceInt = (r) => {
    if (nameSensitiveVars.has(r)) return false;
    return typeof r.v.value === 'number' || varNumericUse.has(r);
  };
  const numeric=new Set([...records.values()].filter(r=>r.v.type!=='list'&&(typeof r.v.value==='number'||(canCoerceInt(r)&&canonicalIntString(r.v.value)!==null))));
  const stable=new Set([...numeric].filter(r=>isFiniteConstValue(r.v.value)||(canCoerceInt(r)&&canonicalIntString(r.v.value)!==null)));
  const numericParams=new Set([...paramCalls.entries()].filter(([,calls])=>calls.length>0).map(([k])=>k));
  const stableParams=new Set(numericParams);

  function isNumericExpr(node, t, ownerVariant, allowCanonicalStr = false): boolean {
    if (!node || typeof node !== 'object') return false;
    const op = node.opcode, a = node.inputs;
    if (op === 'var.get') return numeric.has(ref(t, a.variable));
    if (op === 'constant') return typeof a.value === 'number' || (allowCanonicalStr && canonicalIntString(a.value) !== null);
    if (op === 'procedures.argument') return ownerVariant != null && numericParams.has(paramKey(t, ownerVariant, a.index));
    return Boolean(node.type && (node.type & ~InputType.NUMBER_OR_NAN) === 0);
  }

  function isFiniteExpr(node, t, ownerVariant, allowCanonicalStr = false): boolean {
    if (!node || typeof node !== 'object') return false;
    const op = node.opcode, a = node.inputs;
    if (op === 'constant') return isFiniteConstValue(a.value) || (allowCanonicalStr && canonicalIntString(a.value) !== null);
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
    if (op === 'op.atan') {
      return a.value?.opcode === 'cast.toNumber' || isFiniteExpr(a.value, t, ownerVariant);
    }
    if (op === 'op.sin' || op === 'op.cos' ||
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
      const coerce = canCoerceInt(r);
      if (r.writes.some(w => !isNumericExpr(w.value, w.t, w.ownerVariant, coerce))) {
        numeric.delete(r);
        changed = true;
      }
    }
    for (const k of numericParams) {
      if (coercedParams.has(k)) continue;
      const calls = paramCalls.get(k)!;
      if (calls.some(c => !isNumericExpr(c.arg, c.t, c.ownerVariant, false))) {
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
      const coerce = canCoerceInt(r);
      if (r.writes.some(w => !isFiniteExpr(w.value, w.t, w.ownerVariant, coerce))) {
        stable.delete(r);
        changed = true;
      }
    }
    for (const k of stableParams) {
      const calls = paramCalls.get(k)!;
      if (coercedParams.has(k)) {
        if (calls.some(c => isInfinityConstNode(c.arg))) {
          stableParams.delete(k);
          changed = true;
        }
        continue;
      }
      if (calls.some(c => !isFiniteExpr(c.arg, c.t, c.ownerVariant, false))) {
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
