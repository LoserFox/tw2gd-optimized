import twEnums from 'scratch-vm/src/compiler/enums.js';
const { InputType } = twEnums;
import { numericParameters, contextFreeProcedures, commandProcedures, numericArgumentUse, canonicalIntString } from './analysis.ts';
import {specs as functionSpecs,foldDegrees} from './native-functions.ts';
import {ops as operatorSymbols,names as operatorNames,operatorSites,reviewId,operationDescription} from './operators.ts';
import { wrapLines, namespaceMath } from './readability.ts';
import {
  analyzeTargetLift,
  canUsePositionerPos,
  canSinkPositionerIntoIf,
  canUseMoverPos,
  matchProcSegment,
  matchPenDownTree,
  matchDirectSegment,
  matchLoopSegmentBatch,
  matchPenWalkRepeat,
  matchPosStrokeRepeat,
  findTrigCacheVars,
  trigExprKey,
  type TrigCacheSpec,
  type ContinuationFrame,
} from './lift-bones.ts';
const quote = JSON.stringify;
function literal(value) {
  if (Array.isArray(value)) return '[' + value.map(literal).join(', ') + ']';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return Number.isNaN(value) ? 'NAN' : value > 0 ? 'INF' : '-INF';
    if (Object.is(value, -0)) return '-0.0';
    // Godot can parse long decimal tokens one ULP away from the Scratch JS
    // double. Preserve the actual payload for high-magnitude numeric data.
    if (Math.abs(value) >= 1e15 || (!Number.isInteger(value) && (String(value).includes('e') || String(value).replace(/[^0-9]/g,'').length>16))) {
      const bytes = Buffer.alloc(8);
      bytes.writeDoubleLE(value);
      return `exact_float("${bytes.toString('hex')}")`;
    }
    return /[.e]/.test(String(value)) ? String(value) : value + '.0';
  }
  if (typeof value === 'boolean' || typeof value === 'string') return quote(value);
  throw Error('Invalid literal');
}

// Prefix all user symbols so a name can never shadow an engine member or keyword.
function symbols() {
  const used = new Set();
  return (prefix, label) => {
    const stem =
      prefix +
      label
        .replace(/%[sbn]/g, '')
        .trim()
        .replace(/[^\p{L}\p{N}_]+/gu, '_')
        .toLowerCase();
    let result = stem;
    for (let n = 2; used.has(result); n++) result = stem + '_' + n;
    used.add(result);
    return result;
  };
}
function statementExpr(value) {
  if(!value.startsWith('(')||!value.endsWith(')'))return value;
  let depth=0,quoted=false,escaped=false;
  for(let i=0;i<value.length;i++){
    const c=value[i];
    if(quoted){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')quoted=false;continue;}
    if(c==='"'){quoted=true;continue;}
    if(c==='(')depth++;
    else if(c===')'&&--depth===0&&i!==value.length-1)return value;
  }
  return depth===0?value.slice(1,-1):value;
}
function bindings(target, aliases) {
  const name = symbols();
  return new Map(target.vars.map((v) => [v.id, aliases?.variables.get(v.id) || name(v.type === 'list' ? 'list_' : 'v_', v.name)]));
}

// Only a literal assignment may intervene between samples. Preserve key reads
// and short circuiting in the original if statements, including their order.
function colorTest(block) {
  if (block.opcode !== 'control.if' || block.yields) return null;
  const {condition, whenTrue, whenFalse} = block.inputs;
  const [write] = whenTrue.blocks;
  if (whenFalse.blocks.length || whenTrue.blocks.length !== 1 ||
      write.opcode !== 'var.set' || write.inputs.variable.isCloud ||
      write.inputs.value.opcode !== 'constant') return null;
  function keysOnly(node): boolean {
    const a = node.inputs;
    switch (node.opcode) {
      case 'keyboard.pressed': return a.key.opcode === 'constant';
      case 'op.not': return keysOnly(a.operand);
      case 'op.and': case 'op.or': return keysOnly(a.left) && keysOnly(a.right);
      default: return false;
    }
  }
  const test = condition.opcode === 'op.and' && keysOnly(condition.inputs.right)
    ? condition.inputs.left : condition;
  return test.opcode === 'sensing.touchingColor' && test.inputs.color.opcode === 'constant' ? test : null;
}

function actor(t, locals, globals, errors, profile, probe = false, kernels: Map<any, any> = new Map(), scheduled = false, readability: Record<string, any> = {}, metadata: Record<string, any> = {}, types: any = null, aliases: any = null, operators: Record<string, any> = {mode:'off',proven:new Set()}, broadcasts: any = null, inputs: any = null, lift: { mode?: string; externallyObserved?: boolean } = {}) {
  const lines = ['extends "res://compat/actor.gd"', ''];
  const name = symbols();
  const costumeIndices = new Map<string, number>();
  t.costumes.forEach((c, i) => {
    if (!costumeIndices.has(c.name)) costumeIndices.set(c.name, i);
  });
  const colorReads = new WeakMap<object, string>();
  const operatorMap=operators.enabled?operatorSites(t):null;
  if(operatorMap){metadata.operatorSites=operatorMap.sites;for(const row of operatorMap.sites)row.file=metadata.file;}
  const free = readability.contextFreeProcedures ? contextFreeProcedures(t) : new Set();
  const liftFree = lift?.mode === 'bones' && !probe ? (readability.contextFreeProcedures ? free : contextFreeProcedures(t)) : free;
  const liftPlan = analyzeTargetLift(t, Boolean(lift?.externallyObserved), liftFree as Set<string>, lift?.mode === 'bones' && !probe);
  let activeTrigCache: Map<string, TrigCacheSpec> | null = null;
  let pendingTrigAfterBlock: Map<any, TrigCacheSpec[]> | null = null;
  function emitTrigSpecPrelude(spec: TrigCacheSpec, indent = '    ') {
    if (spec.kind === 'var' && types?.stable(t, spec.variable)) {
      const vExpr = ref(spec.variable);
      lines.push(`${indent}if ${vExpr} != _trig_ang_${spec.slot}: _sync_trig_${spec.slot}(${vExpr})`);
      return;
    }
    let aExpr: string;
    if (spec.kind === 'sub90_arg') {
      const pName = params[spec.argIndex!];
      const numP = (numericArg(owner?.variant, spec.argIndex!) || inlineNonNaNArgs?.has(spec.argIndex!)) ? pName : `number(${pName})`;
      aExpr = `(90.0 - ${numP})`;
    } else if (spec.kind === 'sub90_var') {
      const vExpr = ref(spec.variable);
      const numV = types?.stable(t, spec.variable) ? vExpr : `number(${vExpr})`;
      aExpr = `(90.0 - ${numV})`;
    } else {
      const vExpr = ref(spec.variable);
      aExpr = `number(${vExpr})`;
    }
    const aTmp = name('_ta_', String(spec.slot));
    lines.push(`${indent}var ${aTmp}: float = ${aExpr}`);
    lines.push(`${indent}if ${aTmp} != _trig_ang_${spec.slot}: _sync_trig_${spec.slot}(${aTmp})`);
  }
  const trigCacheDecls: string[] = [];
  const trigCacheByProc = new Map<string, Map<string, TrigCacheSpec>>();
  let nextTrigSlot = 0;
  const trigSlotByKey = new Map<string, number>();
  let foldedInitialDir: number | null = null;
  let positionFnOverride: string | null = null;
  let skipVisualInVariant: 0 | 1 | 2 = 0;
  let skipStampIfIndex = -1;
  let skipStampIfDepth = 1;
  let inlineDepth = 0;
  let insideNoFencingGuard = false;
  const inlineStack = new Set<string>();
  let inlineConstArgs: Map<number, any> | null = null;
  let inlineFloatArgs: Set<number> | null = null;
  let inlineNonNaNArgs: Set<number> | null = null;
  let inlineAnyFloatArgs: Set<number> | null = null;
  let inlineStringArgs: Set<number> | null = null;
  let activeSegBatch: string | null = null;
  let activeSegCallNodes: Map<any, '__seg' | '__seg_vis'> | null = null;
  let activeSkipPenUpNodes: Set<any> | null = null;
  const liftConts: ContinuationFrame[] = [];
  const commands=readability.commandProcedures?commandProcedures(t):new Set();
  const context = variant => scheduled && !free.has(variant);
  if (readability.sourceMap) {
    lines.push('# Actor: ' + quote(t.name), '# Original Scratch script and block locations: source-map.json', '');
    metadata.functions = []; metadata.blocks = [];
    metadata.variables = t.vars.map(v=>({id:v.id,label:v.name,name:locals.get(v.id)}));
  }
  if (readability.splitAssets&&!readability.nativeAssetResources) lines.push('const Assets = preload("res://' + metadata.assets + '")', '');
  const procs = new Map<string, any>(t.procedures.map((p) => [p.variant, { ...p, fn: aliases?.procedures.get(p.variant)?.name || name('proc_', p.name) }]));
  const flags = [],
    keyHats = [],
    clickHats = [],
    broadcastHats = [], cloneHats = [], backdropHats = [], edgeHats = [];
  const signatures = profile.numericParameters ? numericParameters(t) : new Map();
  const numericUse = readability.numericArguments && !probe ? numericArgumentUse(t) : new Map();
  const numericArg = (variant,i) => signatures.get(variant)?.[i] || numericUse.get(variant)?.[i] || (profile.numericParameters && Boolean(types?.stableParam(t, variant, i)));
  const tempFloat = new Set<string>();
  const tempNonNaN = new Set<string>();
  const tempAnyFloat = new Set<string>();
  const tempString = new Set<string>();
  const FINITE_REPORTERS = new Set([
    'cast.toInteger', 'op.length', 'list.length', 'list.indexOf',
    'looks.costumeNumber', 'looks.backdropNumber', 'looks.size',
    'motion.x', 'motion.y', 'motion.direction',
    'mouse.x', 'mouse.y', 'timer.get', 'control.counter',
    'sensing.daysSince2000', 'sensing.year', 'sensing.month', 'sensing.date',
    'sensing.dayofweek', 'sensing.hour', 'sensing.minute', 'sensing.second',
  ]);
  const FLOAT_RESULT_OPS = new Set([
    'op.add', 'op.subtract', 'op.multiply', 'op.divide', 'op.mod',
    'op.sin', 'op.cos', 'op.tan', 'op.asin', 'op.acos', 'op.atan',
    'op.abs', 'op.floor', 'op.ceiling', 'op.round', 'op.sqrt',
    'op.ln', 'op.log', 'op.e^', 'op.10^', 'op.random', 'cast.toNumber',
    ...FINITE_REPORTERS,
  ]);
  const nonZeroConst = (x) => {
    if (!x || typeof x !== 'object') return false;
    const raw = x.opcode === 'cast.toNumber' ? x.inputs?.target : x;
    if (!raw || raw.opcode !== 'constant') return false;
    const v = raw.inputs?.value;
    if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) >= 1e-100 && Math.abs(v) < 1e100;
    if (typeof v === 'string') {
      const s = v.trim();
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return false;
      const n = Number(s);
      return Number.isFinite(n) && Math.abs(n) >= 1e-100 && Math.abs(n) < 1e100;
    }
    return false;
  };
  const finiteStringConst = (v: any): number | null => {
    if (typeof v !== 'string') return null;
    if (v === '') return 0;
    const s = v.trim();
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) && Math.abs(n) < 1e100 ? n : null;
  };
  const knownFloatVars = new Set<string>();
  const procLocalWrites = new Map<string, Set<string>>();
  {
    const isFloatPreservingExpr = (x: any, selfVarId: string, variant: string): boolean => {
      if (!x || typeof x !== 'object') return false;
      const raw = x.opcode === 'cast.toNumber' ? x.inputs?.target : x;
      if (!raw || typeof raw !== 'object') return false;
      const op = raw.opcode, a = raw.inputs;
      if (op === 'constant') {
        if (typeof a.value === 'number') return Number.isFinite(a.value) && Math.abs(a.value) < 1e100;
        if (x.opcode === 'cast.toNumber' && typeof a.value === 'string') {
          const trimmed = a.value.trim();
          if (trimmed === '') return true;
          const n = Number(trimmed);
          return Number.isFinite(n) && Math.abs(n) < 1e100;
        }
        return false;
      }
      if (op === 'var.get') {
        const v = a.variable;
        if (!v) return false;
        if (types?.stable(t, v)) return true;
        return v.scope !== 'stage' && String(v.id) === selfVarId;
      }
      if (op === 'procedures.argument') return Boolean(numericArg(variant, a.index));
      if (op === 'cast.toNumber') return isFloatPreservingExpr(a.target, selfVarId, variant);
      if (op === 'op.add' || op === 'op.subtract' || op === 'op.multiply') {
        return isFloatPreservingExpr(a.left, selfVarId, variant) && isFloatPreservingExpr(a.right, selfVarId, variant);
      }
      if (op === 'op.sin' || op === 'op.cos' || op === 'op.abs' || op === 'op.floor' || op === 'op.ceiling' || op === 'op.round') {
        return isFloatPreservingExpr(a.value, selfVarId, variant);
      }
      if (op === 'op.divide' || op === 'op.mod') {
        const r = a.right?.opcode === 'cast.toNumber' ? a.right.inputs?.target : a.right;
        const rn = r?.opcode === 'constant' ? Number(r.inputs?.value) : NaN;
        return isFloatPreservingExpr(a.left, selfVarId, variant) && Number.isFinite(rn) && rn !== 0 && Math.abs(rn) < 1e100;
      }
      return false;
    };
    const computeWrites = (variant: string, visiting = new Set<string>()): Set<string> | null => {
      if (procLocalWrites.has(variant)) return procLocalWrites.get(variant)!;
      if (!free.has(variant) || visiting.has(variant)) return null;
      const p = procs.get(variant);
      if (!p) return null;
      visiting.add(variant);
      const killed = new Set<string>();
      const scan = (node: any): boolean => {
        if (!node || typeof node !== 'object') return true;
        if (Array.isArray(node)) return node.every(scan);
        if (node.opcode === 'var.set') {
          const v = node.inputs?.variable;
          if (v && v.scope !== 'stage') {
            const id = String(v.id);
            if (!isFloatPreservingExpr(node.inputs?.value, id, variant)) killed.add(id);
          }
        } else if (node.opcode === 'control.for') {
          const v = node.inputs?.variable;
          if (v && v.scope !== 'stage') killed.add(String(v.id));
        } else if (node.opcode === 'procedures.call') {
          const sub = computeWrites(node.inputs.variant, visiting);
          if (!sub) return false;
          for (const id of sub) killed.add(id);
        }
        return Object.values(node).every(scan);
      };
      const ok = scan(p.body);
      visiting.delete(variant);
      if (!ok) return null;
      procLocalWrites.set(variant, killed);
      return killed;
    };
    for (const p of t.procedures) computeWrites(p.variant);
  }
  const invalidateKnownForCall = (variant: string) => {
    const writes = procLocalWrites.get(variant);
    if (writes) {
      for (const id of writes) knownFloatVars.delete(id);
    } else {
      knownFloatVars.clear();
    }
  };
  const isCaselessNonNumericString = (v: any): boolean => {
    if (typeof v !== 'string') return false;
    if (v === '') return true;
    if (v.includes('\t')) return false;
    if (v.toLowerCase() !== v.toUpperCase()) return false;
    if (/^[0-9.+\-]+$/.test(v)) return false;
    const trimmed = v.trim();
    if (trimmed !== '' && !Number.isNaN(Number(trimmed))) return false;
    return true;
  };
  const smallIntConst = (node: any): number | null => {
    if (!node || node.opcode !== 'constant') return null;
    const v = node.inputs?.value;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 9) return v;
    if (typeof v === 'string' && /^[0-9]$/.test(v)) return Number(v);
    return null;
  };
  const isSimpleRead = (node: any): boolean =>
    Boolean(node && (node.opcode === 'var.get' || node.opcode === 'procedures.argument' || node.opcode === 'temporary'));
  const isStaticString = (node: any): boolean => {
    if (!node || typeof node !== 'object') return false;
    const op = node.opcode;
    if (op === 'constant') return typeof node.inputs?.value === 'string';
    if (op === 'temporary') return tempString.has(node.inputs?.name);
    if (op === 'procedures.argument') return Boolean(inlineStringArgs?.has(node.inputs?.index));
    return op === 'cast.toString' || op === 'op.join' || op === 'op.letterOf' ||
      op === 'looks.costumeName' || op === 'looks.backdropName' || op === 'sensing.answer' ||
      op === 'list.contents';
  };
  const costumeHint = (node: any): number | undefined => {
    if (!node || typeof node !== 'object') return undefined;
    if (node.opcode === 'constant') return costumeIndices.get(node.inputs?.value);
    if (node.opcode === 'procedures.argument' && inlineConstArgs?.has(node.inputs?.index)) {
      return costumeIndices.get(inlineConstArgs.get(node.inputs.index));
    }
    return undefined;
  };
  const isStaticFloat = (x, allowCast = true): boolean => {
    if (!x || typeof x !== 'object') return false;
    const raw = allowCast && x.opcode === 'cast.toNumber' ? x.inputs?.target : x;
    if (!raw || typeof raw !== 'object') return false;
    const op = raw.opcode, a = raw.inputs;
    if (op === 'constant') {
      if (typeof a.value === 'number') return Number.isFinite(a.value) && Math.abs(a.value) < 1e100;
      if (allowCast && x.opcode === 'cast.toNumber') return finiteStringConst(a.value) !== null;
      return false;
    }
    if (op === 'temporary') return tempFloat.has(a.name);
    if (op === 'var.get') return Boolean(types?.stable(t, a.variable) || (a.variable.scope !== 'stage' && knownFloatVars.has(String(a.variable.id))));
    if (op === 'procedures.argument') return Boolean(numericArg(owner?.variant, a.index) || inlineFloatArgs?.has(a.index));
    if (op === 'cast.toNumber') {
      if (a.target?.opcode === 'constant' && finiteStringConst(a.target.inputs?.value) !== null) return true;
      return isStaticFloat(a.target, true);
    }
    if (op === 'op.add' || op === 'op.subtract' || op === 'op.multiply') {
      return isStaticFloat(a.left, true) && isStaticFloat(a.right, true);
    }
    if (op === 'op.divide' || op === 'op.mod') {
      return isStaticFloat(a.left, true) && nonZeroConst(a.right);
    }
    if (op === 'op.atan') {
      return isNonNaNFloat(a.value, true);
    }
    if (op === 'op.sin' || op === 'op.cos' ||
        op === 'op.abs' || op === 'op.floor' || op === 'op.ceiling' || op === 'op.round') {
      return isStaticFloat(a.value, true);
    }
    if (op === 'op.random') {
      return isStaticFloat(a.low, true) && isStaticFloat(a.high, true);
    }
    if (FINITE_REPORTERS.has(op)) return true;
    return raw.type !== undefined && raw.type !== 0 && (raw.type & ~InputType.NUMBER) === 0;
  };
  const posConst = (x): boolean => {
    if (!x || typeof x !== 'object') return false;
    const raw = x.opcode === 'cast.toNumber' ? x.inputs?.target : x;
    if (!raw || raw.opcode !== 'constant') return false;
    const v = raw.inputs?.value;
    if (typeof v === 'number') return Number.isFinite(v) && v >= 1e-100 && v < 1e100;
    const parsed = finiteStringConst(v);
    return parsed !== null && parsed >= 1e-100 && parsed < 1e100;
  };
  const isNonNaNFloat = (x, allowCast = true): boolean => {
    if (!x || typeof x !== 'object') return false;
    if (isStaticFloat(x, allowCast)) return true;
    const op = x.opcode, a = x.inputs;
    if (op === 'cast.toNumber') return true;
    if (op === 'temporary') return tempNonNaN.has(a.name);
    if (op === 'procedures.argument') return Boolean(numericArg(owner?.variant, a.index) || inlineNonNaNArgs?.has(a.index));
    if (op === 'op.add' || op === 'op.subtract') {
      return (isStaticFloat(a.left, true) && isNonNaNFloat(a.right, true)) ||
        (isNonNaNFloat(a.left, true) && isStaticFloat(a.right, true));
    }
    if (op === 'op.multiply') {
      return (nonZeroConst(a.left) && isNonNaNFloat(a.right, true)) ||
        (isNonNaNFloat(a.left, true) && nonZeroConst(a.right));
    }
    if (op === 'op.divide') {
      return isNonNaNFloat(a.left, true) && nonZeroConst(a.right);
    }
    if (op === 'op.abs' || op === 'op.floor' || op === 'op.ceiling' || op === 'op.round') {
      return isNonNaNFloat(a.value, true);
    }
    return false;
  };
  const isCheapNonNaN = (x): boolean => {
    if (!x || typeof x !== 'object') return false;
    if (isNonNaNFloat(x, false)) return true;
    if (x.opcode === 'cast.toNumber') {
      const target = x.inputs?.target;
      if (!target || typeof target !== 'object') return false;
      if (isNonNaNFloat(target, false)) return true;
      if (target.opcode === 'constant' && (typeof target.inputs?.value === 'number' || finiteStringConst(target.inputs?.value) !== null)) return true;
      if (target.opcode === 'list.get' && isStaticFloat(target.inputs?.index, true)) return true;
    }
    return false;
  };
  const isFloatResult = (x): boolean => {
    if (!x || typeof x !== 'object') return false;
    if (isStaticFloat(x, false)) return true;
    if (x.opcode === 'temporary') return tempAnyFloat.has(x.inputs?.name);
    if (x.opcode === 'procedures.argument') return Boolean(inlineAnyFloatArgs?.has(x.inputs?.index));
    if (x.opcode === 'var.get') return Boolean(readability.typedState && types?.numeric(t, x.inputs.variable));
    return FLOAT_RESULT_OPS.has(x.opcode);
  };
  let params, current, owner;
  function error(opcode, reason = 'Unsupported TurboWarp IR') {
    errors.push({ target: t.name, block: current, opcode, reason });
    return 'null';
  }
  function listArrExpr(listVar: any): string {
    return hoistedLists.get(String(listVar.id))?.arrVar ?? ref(listVar);
  }
  type ListBaseEntry = { biVar: string; okVar: string; baseExpr: string; deps: Set<string>; listId: string; minOff: number; maxOff: number };
  type ListBasePlan = { count: number; minOff: number; maxOff: number };
  let listBaseCache = new Map<string, ListBaseEntry>();
  let listBasePlan = new Map<string, ListBasePlan>();
  function countListBases(blocks: any[]): Map<string, ListBasePlan> {
    const plan = new Map<string, ListBasePlan>();
    const visit = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const c of node) visit(c); return; }
      const op = node.opcode;
      if ((op === 'list.get' || op === 'list.replace') && node.inputs?.list && isStaticFloat(node.inputs?.index, true)) {
        const off = parseListOffset(node.inputs.index);
        if (off && off.baseKey !== '' && off.baseNode && Number.isInteger(off.offset) && Math.abs(off.offset) < 1000000 && isStaticFloat(off.baseNode, true)) {
          const k = `${node.inputs.list.id}|${off.baseKey}`;
          const prev = plan.get(k);
          if (prev) {
            prev.count++;
            if (off.offset < prev.minOff) prev.minOff = off.offset;
            if (off.offset > prev.maxOff) prev.maxOff = off.offset;
          } else {
            plan.set(k, { count: 1, minOff: off.offset, maxOff: off.offset });
          }
        }
      }
      if (op === 'control.repeat' || op === 'control.while' || op === 'control.for') {
        if (node.inputs?.times) visit(node.inputs.times);
        if (node.inputs?.condition) visit(node.inputs.condition);
        if (node.inputs?.count) visit(node.inputs.count);
        return;
      }
      if (node.inputs) {
        for (const [k, child] of Object.entries(node.inputs)) {
          if (k !== 'variable' && k !== 'list') visit(child);
        }
      } else if (node.blocks) {
        visit(node.blocks);
      }
    };
    visit(blocks);
    return plan;
  }
  function resolveListBase(listVar: any, idxNode: any): { entry: ListBaseEntry; offset: number } | null {
    if (!readability.collapseCasts || operators.mode === 'probe' || !exprEmit || !reuseActive || inShortCircuit) return null;
    const off = parseListOffset(idxNode);
    if (!off || off.baseKey === '' || !off.baseNode || !Number.isInteger(off.offset) || Math.abs(off.offset) >= 1000000 || !isStaticFloat(off.baseNode, true)) return null;
    const listId = String(listVar.id);
    const key = `${listId}|${off.baseKey}`;
    const existing = listBaseCache.get(key);
    if (existing) {
      if (off.offset >= existing.minOff && off.offset <= existing.maxOff) return { entry: existing, offset: off.offset };
      return null;
    }
    const plan = listBasePlan.get(key);
    if (!plan || plan.count < 2 || off.offset < plan.minOff || off.offset > plan.maxOff) return null;
    const bInfo = pureInfoOf(off.baseNode);
    if (!bInfo || bInfo.lists.size > 0) return null;
    const baseRaw = expr(off.baseNode);
    const baseExpr = /^[A-Za-z_][A-Za-z0-9_]*$/.test(baseRaw) ? baseRaw : freeze(baseRaw, 'float');
    const arr = listArrExpr(listVar);
    const h = hoistedLists.get(listId);
    const sizeExpr = h?.sizeVar ?? `${arr}.size()`;
    const biVar = name('_bi_', 'idx');
    const okVar = name('_bok_', 'ok');
    const loBound = 1 - plan.minOff;
    const hiExpr = plan.maxOff === 0 ? sizeExpr : (plan.maxOff > 0 ? `(${sizeExpr} - ${plan.maxOff})` : `(${sizeExpr} + ${-plan.maxOff})`);
    exprEmit(`var ${biVar}: int = floori(${baseExpr})`);
    exprEmit(`var ${okVar}: bool = (float(${biVar}) == ${baseExpr} and ${biVar} >= ${loBound} and ${biVar} <= ${hiExpr})`);
    const entry: ListBaseEntry = { biVar, okVar, baseExpr, deps: bInfo.deps, listId, minOff: plan.minOff, maxOff: plan.maxOff };
    listBaseCache.set(key, entry);
    return { entry, offset: off.offset };
  }
  function formatListBaseIdx(biVar: string, offset: number): string {
    const d = offset - 1;
    if (d === 0) return biVar;
    return d > 0 ? `${biVar} + ${d}` : `${biVar} - ${-d}`;
  }
  function formatListBaseFb(baseExpr: string, offset: number): string {
    if (offset === 0) return baseExpr;
    return offset > 0 ? `${baseExpr} + ${literal(offset)}` : `${baseExpr} - ${literal(-offset)}`;
  }
  function inlineListRead(listVar: any, idxNode: any, fallbackLit: string): string {
    const arr = listArrExpr(listVar);
    const h = hoistedLists.get(String(listVar.id));
    const kc = constFiniteNum(idxNode);
    if (kc !== null && Number.isInteger(kc) && kc >= 1 && kc < 2147483647) {
      if (h?.lenVar) return `(${arr}[${kc - 1}] if ${kc}.0 < ${h.lenVar} else ${fallbackLit})`;
      return `(${arr}[${kc - 1}] if ${arr}.size() >= ${kc} else ${fallbackLit})`;
    }
    const lb = resolveListBase(listVar, idxNode);
    if (lb) {
      return `(${arr}[${formatListBaseIdx(lb.entry.biVar, lb.offset)}] if ${lb.entry.okVar} else list_get(${arr}, ${formatListBaseFb(lb.entry.baseExpr, lb.offset)}))`;
    }
    const idxRaw = expr(idxNode);
    const idxVar = /^[A-Za-z_][A-Za-z0-9_]*$/.test(idxRaw) ? idxRaw : freeze(idxRaw, 'float');
    const lenExpr = h?.lenVar ?? `float(${arr}.size()) + 1.0`;
    return `(${arr}[floori(${idxVar}) - 1] if ${idxVar} >= 1.0 and ${idxVar} < ${lenExpr} else ${fallbackLit})`;
  }
  function ref(v) {
    const global = v.scope === 'stage';
    const ident = (global ? globals : locals).get(String(v.id));
    if (!ident) return error(v.name, 'Unbound variable');
    return (global ? 'stage.' : '') + ident;
  }
  let exprEmit;
  type ListAccessKey = { listId: string; baseKey: string; offset: number };
  let reuseCache = new Map<string, {name:string, deps:Set<string>, lists:Set<string>, arg:boolean, listAccess?:ListAccessKey|null}>();
  let reuseCounts = new Map<string, number>();
  let reuseActive = false;
  let inShortCircuit = false;
  let loopTemps = new Map<string, string>();
  let hoistedLists = new Map<string, { arrVar: string; lenVar: string | null; sizeVar: string | null }>();
  let lastPoseInfo: { lineIdx: number; indent: string; sizeCode: string; hasPostSize: boolean; hasStamp: boolean } | null = null;
  let stepperMode = false;
  const finish = () => stepperMode ? 'return false' : (owner.variant && !commands.has(owner.variant) ? 'return ""' : 'return');
  function containsReporter(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.opcode === 'procedures.call' && node.type !== undefined) return true;
    return Object.values(node).some(containsReporter);
  }
  function freeze(value, type = 'Variant') {
    if (!exprEmit) return error('procedures.call','Reporter in an unsupported event predicate');
    const temp = name('value_', 'tmp');
    exprEmit(`var ${temp}: ${type} = ${value}`);
    if (type === 'float') tempAnyFloat.add(temp);
    return temp;
  }
  // Pure expressions can be evaluated once and reused across non-mutating
  // statements. Anything that writes a variable or list invalidates only the
  // cache entries depending on that variable or list.
  const pureOps = new Set(['op.add','op.subtract','op.multiply','op.divide','op.mod','op.round',
    'op.mathop','op.sin','op.cos','op.tan','op.asin','op.acos','op.atan','op.ln','op.log',
    'op.e^','op.10^','op.sqrt','op.abs','op.floor','op.ceiling','cast.toNumber','cast.toInteger',
    'cast.toString','op.letterOf','op.join']);
  const costlyOps = new Set(['op.sin','op.cos','op.tan','op.asin','op.acos','op.atan','op.ln',
    'op.log','op.e^','op.10^','op.sqrt','op.mathop']);
  const midOps = new Set(['op.divide','op.mod','op.letterOf','cast.toString']);
  function constFiniteNum(n: any): number | null {
    if (!n || typeof n !== 'object') return null;
    const raw = n.opcode === 'cast.toNumber' ? n.inputs?.target : n;
    if (!raw || raw.opcode !== 'constant') return null;
    const v = raw.inputs?.value;
    if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) < 1e15 ? v : null;
    const s = finiteStringConst(v);
    return s !== null && Math.abs(s) < 1e15 ? s : null;
  }
  function parseListOffset(idxNode: any): { baseKey: string; baseNode?: any; offset: number } | null {
    if (!idxNode || typeof idxNode !== 'object') return null;
    const raw = idxNode.opcode === 'cast.toNumber' ? idxNode.inputs?.target : idxNode;
    if (!raw || typeof raw !== 'object') return null;
    const kc = constFiniteNum(raw);
    if (kc !== null) return { baseKey: '', offset: kc };
    if (raw.opcode === 'op.add') {
      const lc = constFiniteNum(raw.inputs?.left);
      const rc = constFiniteNum(raw.inputs?.right);
      if (rc !== null && pureInfoOf(raw.inputs.left)) {
        const lRaw = raw.inputs.left.opcode === 'cast.toNumber' ? raw.inputs.left.inputs.target : raw.inputs.left;
        return { baseKey: canonical(lRaw), baseNode: raw.inputs.left, offset: rc };
      }
      if (lc !== null && pureInfoOf(raw.inputs.right)) {
        const rRaw = raw.inputs.right.opcode === 'cast.toNumber' ? raw.inputs.right.inputs.target : raw.inputs.right;
        return { baseKey: canonical(rRaw), baseNode: raw.inputs.right, offset: lc };
      }
    } else if (raw.opcode === 'op.subtract') {
      const rc = constFiniteNum(raw.inputs?.right);
      if (rc !== null && pureInfoOf(raw.inputs.left)) {
        const lRaw = raw.inputs.left.opcode === 'cast.toNumber' ? raw.inputs.left.inputs.target : raw.inputs.left;
        return { baseKey: canonical(lRaw), baseNode: raw.inputs.left, offset: -rc };
      }
    }
    if (pureInfoOf(raw)) return { baseKey: canonical(raw), baseNode: idxNode, offset: 0 };
    return null;
  }
  function listAccessOf(node: any): ListAccessKey | null {
    if (!node || typeof node !== 'object') return null;
    const raw = node.opcode === 'cast.toNumber' ? node.inputs?.target : node;
    if (!raw || raw.opcode !== 'list.get') return null;
    const listId = raw.inputs?.list ? String(raw.inputs.list.id) : null;
    if (!listId) return null;
    const off = parseListOffset(raw.inputs?.index);
    return off ? { listId, baseKey: off.baseKey, offset: off.offset } : null;
  }
  function pureInfo(node, deps = new Set<string>(), state = {arg:false, global:false, lists:new Set<string>()}) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    const op = node.opcode;
    if (op === 'constant') {
      if (typeof node.inputs?.value !== 'number' && typeof node.inputs?.value !== 'string') return null;
      return {weight: 0};
    }
    if (op === 'var.get') {
      const v = node.inputs?.variable;
      if (!v || v.type === 'list' || v.isCloud) return null;
      deps.add(String(v.id));
      if (v.scope === 'stage') state.global = true;
      return {weight: 0};
    }
    if (op === 'procedures.argument') { state.arg = true; return {weight: 0}; }
    if (op.startsWith('list.')) {
      const v = node.inputs?.list;
      if (!v || v.isCloud ||
          !['list.get','list.length','list.indexOf','list.contains','list.contents'].includes(op)) return null;
      state.lists.add(String(v.id));
      let weight = 2;
      for (const [key, value] of Object.entries(node.inputs || {})) {
        if (key === 'list') continue;
        const child = pureInfo(value, deps, state);
        if (!child) return null;
        weight += child.weight;
      }
      return {weight};
    }
    if (!pureOps.has(op)) return null;
    let weight = (op === 'cast.toNumber' || op === 'cast.toInteger') ? 0 : costlyOps.has(op) ? 3 : midOps.has(op) ? 2 : 1;
    for (const value of Object.values(node.inputs || {})) {
      const child = pureInfo(value, deps, state);
      if (!child) return null;
      weight += child.weight;
    }
    return {weight};
  }
  function pureInfoOf(node) {
    const deps = new Set<string>(), state = {arg:false, global:false, lists:new Set<string>()};
    const info = pureInfo(node, deps, state);
    return info && {...info, key: canonical(node), deps, lists: state.lists, arg: state.arg, global: state.global};
  }
  // Type bitmasks and block metadata differ per use even when the arithmetic
  // is identical, so key only on the operation tree itself.
  function canonical(node) {
    if (node.opcode === 'constant') return 'c:' + JSON.stringify(node.inputs.value);
    if (node.opcode === 'var.get') return 'v:' + node.inputs.variable.id;
    if (node.opcode === 'procedures.argument') return 'a:' + node.inputs.index;
    const parts = Object.keys(node.inputs).sort().map(key => {
      const value = node.inputs[key];
      return key + '=' + (value && typeof value === 'object' && value.opcode ? canonical(value) : JSON.stringify(value));
    });
    return node.opcode + '(' + parts.join(',') + ')';
  }
  function countPure(blocks, counts = new Map<string, number>()) {
    function walk(value) {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { for (const child of value) walk(child); return; }
      if (value.opcode) {
        const info = pureInfoOf(value);
        if (info) counts.set(info.key, (counts.get(info.key) || 0) + 1);
        if (value.opcode === 'procedures.call' && Array.isArray(value.inputs?.arguments)) {
          for (let i = 0; i < value.inputs.arguments.length; i++) {
            const arg = value.inputs.arguments[i];
            if (arg?.opcode === 'list.get' && numericArg(value.inputs.variant, i)) {
              const synth = { opcode: 'cast.toNumber', inputs: { target: arg } };
              const sInfo = pureInfoOf(synth);
              if (sInfo) counts.set(sInfo.key, (counts.get(sInfo.key) || 0) + 1);
            }
          }
        }
        if (value.opcode === 'control.if') {
          walk(value.inputs?.condition);
          for (const b of value.inputs?.whenTrue?.blocks || []) walk(b);
          for (const b of value.inputs?.whenFalse?.blocks || []) walk(b);
          return;
        }
      }
      for (const [key, child] of Object.entries(value))
        if (key !== 'blocks' && key !== 'variable') walk(child);
    }
    for (const block of blocks || []) {
      if (block.opcode === 'control.if' || block.opcode === 'procedures.call') walk(block);
      else walk(block.inputs);
    }
    return counts;
  }
  // Compute transitive side-effects per procedure on this target so loops
  // calling pure-visual/local procedures can hoist loop-invariant globals.
  const LIST_MUTATORS = new Set(['list.add', 'list.delete', 'list.deleteAll', 'list.insert', 'list.instert', 'list.replace']);
  const LIST_RESIZERS = new Set(['list.add', 'list.delete', 'list.deleteAll', 'list.insert', 'list.instert']);
  function scanEffects(blocks, effects, procCallsOut?: Set<string>) {
    function scanExpr(node) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const c of node) scanExpr(c); return; }
      if (node.opcode === 'procedures.call') {
        if (procCallsOut) procCallsOut.add(node.inputs.variant);
        else {
          const pe = procEffects.get(node.inputs.variant);
          if (pe) {
            for (const id of pe.written) effects.written.add(id);
            for (const id of pe.listsWritten) effects.listsWritten.add(id);
            for (const id of pe.listsResized) {
              effects.listsResized.add(id);
              effects.listsResizedByCall?.add(id);
            }
            if (pe.unsafe) effects.unsafe = true;
            if (pe.unknown) effects.unknown = true;
          } else {
            effects.unsafe = true;
          }
        }
      }
      for (const [k, child] of Object.entries(node)) {
        if (k !== 'blocks' && k !== 'variable' && k !== 'list') scanExpr(child);
      }
    }
    for (const block of blocks || []) {
      const op = block.opcode;
      if (op === 'var.set' || op === 'var.change' || op === 'control.for') {
        const v = block.inputs.variable;
        if (v) {
          effects.written.add(String(v.id));
          if (!t.vars.some(own => String(own.id) === String(v.id))) effects.unknown = true;
        }
      } else if (op && LIST_MUTATORS.has(op)) {
        const v = block.inputs.list;
        if (v) {
          effects.listsWritten.add(String(v.id));
          if (LIST_RESIZERS.has(op)) effects.listsResized.add(String(v.id));
        }
      } else if (op === 'procedures.call') {
        if (procCallsOut) procCallsOut.add(block.inputs.variant);
        else {
          const pe = procEffects.get(block.inputs.variant);
          if (pe) {
            for (const id of pe.written) effects.written.add(id);
            for (const id of pe.listsWritten) effects.listsWritten.add(id);
            for (const id of pe.listsResized) {
              effects.listsResized.add(id);
              effects.listsResizedByCall?.add(id);
            }
            if (pe.unsafe) effects.unsafe = true;
            if (pe.unknown) effects.unknown = true;
          } else {
            effects.unsafe = true;
          }
        }
      } else if (op && !op.startsWith('motion.') && !op.startsWith('looks.') &&
                 !op.startsWith('pen.') && op !== 'control.if' &&
                 op !== 'control.repeat' && op !== 'control.while' && op !== 'control.for' &&
                 op !== 'control.stopScript' && op !== 'noop') {
        effects.unsafe = true;
      }
      if (block.inputs) {
        for (const [k, child] of Object.entries(block.inputs)) {
          if (k !== 'whenTrue' && k !== 'whenFalse' && k !== 'do' && k !== 'variable' && k !== 'list') scanExpr(child);
        }
      }
      if (op === 'control.if') {
        scanEffects(block.inputs.whenTrue?.blocks, effects, procCallsOut);
        scanEffects(block.inputs.whenFalse?.blocks, effects, procCallsOut);
      } else if (op === 'control.repeat' || op === 'control.while' || op === 'control.for') {
        scanEffects(block.inputs.do?.blocks, effects, procCallsOut);
      }
      if (block.yields) effects.unsafe = true;
    }
    return effects;
  }
  const procEffects = new Map<string, {written: Set<string>, listsWritten: Set<string>, listsResized: Set<string>, unsafe: boolean, unknown: boolean, calls: Set<string>}>();
  for (const p of t.procedures) {
    const eff = {written: new Set<string>(), listsWritten: new Set<string>(), listsResized: new Set<string>(), unsafe: Boolean(p.yields), unknown: false, calls: new Set<string>()};
    scanEffects(Array.isArray(p.body) ? p.body : p.body?.blocks, eff, eff.calls);
    procEffects.set(p.variant, eff);
  }
  let peChanged = true;
  while (peChanged) {
    peChanged = false;
    for (const [, eff] of procEffects) {
      for (const callee of eff.calls) {
        const ce = procEffects.get(callee);
        if (!ce) {
          if (!eff.unsafe) { eff.unsafe = true; peChanged = true; }
          continue;
        }
        for (const id of ce.written) if (!eff.written.has(id)) { eff.written.add(id); peChanged = true; }
        for (const id of ce.listsWritten) if (!eff.listsWritten.has(id)) { eff.listsWritten.add(id); peChanged = true; }
        for (const id of ce.listsResized) if (!eff.listsResized.has(id)) { eff.listsResized.add(id); peChanged = true; }
        if (ce.unsafe && !eff.unsafe) { eff.unsafe = true; peChanged = true; }
        if (ce.unknown && !eff.unknown) { eff.unknown = true; peChanged = true; }
      }
    }
  }
  // Loop-invariant expressions may move before the loop only when nothing in
  // the body can change their inputs. Calls, list writes and yields can run
  // other scripts, so those cases may only hoist non-global, non-argument math.
  function loopEffects(blocks, effects = {written:new Set<string>(), listsWritten:new Set<string>(), listsResized:new Set<string>(), listsResizedByCall:new Set<string>(), unsafe:false, unknown:false}) {
    return scanEffects(blocks, effects);
  }
  function hoistLoopInvariants(blocks, yields) {
    const effects = loopEffects(blocks);
    const found = new Map<string, any>();
    function walk(value) {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { for (const child of value) walk(child); return; }
      if (value.opcode) {
        const info = pureInfoOf(value);
        // A number() wrapper is cheap; hoist the value it wraps instead so the
        // same temp serves both numeric call arguments and raw arithmetic.
        if (value.opcode !== 'cast.toNumber' && info && info.weight >= 2 && !found.has(info.key))
          found.set(info.key, {node:value, info});
      }
      for (const [key, child] of Object.entries(value))
        if (key !== 'blocks' && key !== 'variable') walk(child);
    }
    for (const block of blocks || []) walk(block.inputs);
    const result = [];
    const kept = [];
    // A nested expression is already computed by the larger hoist that
    // contains it, so emitting both would only add redundant locals.
    for (const [key, {node, info}] of [...found].sort((a, b) => b[0].length - a[0].length)) {
      if ([...info.deps].some(id => effects.written.has(id))) continue;
      if ([...info.lists].some(id => effects.listsWritten.has(id))) continue;
      const mayRunOthers = yields || effects.unsafe;
      if (mayRunOthers && (info.global || info.lists.size)) continue;
      if (effects.unknown && info.global) continue;
      if (kept.some(parent => parent.includes(key))) continue;
      kept.push(key);
      result.push({key, node, info});
    }
    return result;
  }
  function procCall(a, asInput, fnSuffix = '') {
    const p = procs.get(a.variant);
    if (!p) return error('procedures.call','Missing ' + a.variant);
    if (!scheduled && p.yields) return error('procedures.call','Yielding call requires scheduler');
    const recursive = scheduled && !owner.warp && owner.name === p.name;
    const capture = recursive || a.arguments.some(containsReporter);
    const args = a.arguments.map((arg,i) => {
      if (numericUse.get(p.variant)?.[i]) {
        if (arg.opcode === 'constant') {
          const folded = finiteStringConst(arg.inputs.value);
          if (folded !== null) return literal(folded);
        }
        if (arg.opcode === 'list.get' && isStaticFloat(arg.inputs?.index, true)) {
          const fused = expr({ opcode: 'cast.toNumber', inputs: { target: arg } });
          return capture ? freeze(fused, 'float') : fused;
        }
        const value = capture ? freeze(expr(arg)) : expr(arg);
        if (isNonNaNFloat(arg, true)) return value;
        if (readability.collapseCasts && isFloatResult(arg)) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) return `(0.0 if ${value} != ${value} else ${value})`;
          if (exprEmit) {
            const ft = freeze(value, 'float');
            return `(0.0 if ${ft} != ${ft} else ${ft})`;
          }
        }
        if (!arg.type || (arg.type & ~InputType.NUMBER) !== 0) return `number(${value})`;
        return value;
      }
      return capture ? freeze(expr(arg)) : expr(arg);
    });
    if (recursive) {
      exprEmit('await clock.yield_thread(_ctx)');
      exprEmit('if _ctx.stopped: '+finish());
    }
    const call = `${p.yields ? 'await ' : ''}${p.fn}${fnSuffix}(${[...(context(p.variant)?['_ctx']:[]),...args].join(', ')})`;
    if (asInput) {
      const temp = freeze(call);
      if (context(p.variant)) exprEmit('if _ctx.stopped: '+finish());
      return temp;
    }
    return call;
  }
  // A rotation often uses the same sine, cosine and offsets in both axes.
  // Hoist only within a single atomic move. No lists, RNG, timers, reporters,
  // short circuits or probe sites are allowed in this region.
  let coordinateTemps: WeakMap<object, string> | undefined;
  function emitPosition(x, y, emit, fnName = positionFnOverride || 'set_xy') {
      // The move-scoped hoist below already covers repeated math inside one
      // position; keep the block-level reuse cache out of this statement.
      const reuseWasActive = reuseActive;
      reuseActive = false;
    const groups = new Map<string, any[]>();
    function collect(n): boolean {
      switch (n.opcode) {
        case 'constant': case 'var.get': case 'procedures.argument': return true;
        case 'cast.toNumber': return collect(n.inputs.target);
        case 'op.sin': case 'op.cos':
        case 'op.add': case 'op.subtract': case 'op.multiply':
          if (!Object.values(n.inputs).every(collect)) return false;
          break;
        default: return false;
      }
      const key = JSON.stringify(n);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(n);
      return true;
    }
    if (!probe && operators.mode !== 'probe' && operators.functionMode !== 'probe' &&
        collect(x) && collect(y)) {
      coordinateTemps = new WeakMap();
      for (const nodes of groups.values()) {
        if (nodes.length < 2) continue;
        // Two identical IR trees can have different PGO decisions.
        const value = expr(nodes[0]);
        if (!nodes.every(n => expr(n) === value)) continue;
        // Already materialized (loop hoist, reuse temp or plain variable).
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
          for (const n of nodes) coordinateTemps.set(n, value);
          continue;
        }
        const local = name('move_', nodes[0].opcode.slice(3));
        const isFl = isFloatResult(nodes[0]);
        emit(`var ${local}${isFl ? ': float' : ''} = ${value}`);
        if (isFl) tempAnyFloat.add(local);
        if (isStaticFloat(nodes[0], false)) tempFloat.add(local);
        if (isNonNaNFloat(nodes[0], false)) tempNonNaN.add(local);
        for (const n of nodes) coordinateTemps.set(n, local);
      }
    }
    emit(`${fnName}(${expr(x)}, ${expr(y)})`);
    coordinateTemps = undefined;
      reuseActive = reuseWasActive;
  }
  function expr(node) {
    const local = coordinateTemps?.get(node);
    if (local) return local;
    if (loopTemps.size && node && typeof node === 'object' && node.opcode) {
      const hoisted = loopTemps.get(canonical(node));
      if (hoisted) return hoisted;
    }
    const info = node && typeof node === 'object' ? pureInfoOf(node) : null;
    if (info && reuseActive && exprEmit) {
      const hit = reuseCache.get(info.key);
      if (hit) return hit.name;
      // A cheap expression shared many times is worth one temp; an expensive
      // one only needs a second use. Compare the saved work, not just weight.
      if (!inShortCircuit && info.weight * ((reuseCounts.get(info.key) || 0) - 1) >= 2) {
        const source = rawExpr(node);
        // Never emit a redundant alias temp for an already-trivial identifier or literal.
        if (/^[A-Za-z0-9_.\u0080-\uffff]+$/.test(source)) return source;
        const temp = name('reuse_', node.opcode.startsWith('op.') ? node.opcode.slice(3) : 'value');
        const isFl = isFloatResult(node);
        const isStr = !isFl && isStaticString(node);
        exprEmit(`var ${temp}${isFl ? ': float' : isStr ? ': String' : ''} = ${source}`);
        if (isFl) tempAnyFloat.add(temp);
        if (isStaticFloat(node, false)) tempFloat.add(temp);
        if (isNonNaNFloat(node, false)) tempNonNaN.add(temp);
        if (isStr) tempString.add(temp);
        reuseCache.set(info.key, {name:temp, deps:info.deps, lists:info.lists, arg:info.arg, listAccess: listAccessOf(node)});
        return temp;
      }
    }
    if (!containsReporter(node)) return rawExpr(node);
    if (!exprEmit) return error('procedures.call','Reporter in an unsupported event predicate');
    if (node.opcode === 'procedures.call') return procCall(node.inputs,true);
    if (node.opcode === 'op.and' || node.opcode === 'op.or') {
      const a = node.inputs;
      const temp = freeze(expr(a.left));
      const prev = exprEmit;
      prev(`if ${node.opcode==='op.or'?'not ':''}truth(${temp}):`);
      exprEmit = line => prev('    '+line);
      const rhs = expr(a.right);
      exprEmit(`${temp} = ${rhs}`);
      exprEmit = prev;
      return temp;
    }
    // Once there is a reporter anywhere in an input expression, materialize
    // operands in source order. This keeps reads before calls that write their
    // variables and permits cancellation before committing parent side effects.
    function ordered(value) {
      if (!value || typeof value !== 'object') return value;
      if (Array.isArray(value)) return value.map(ordered);
      if (value.opcode && value.inputs) return {opcode:'temporary',inputs:{name:freeze(expr(value))}};
      return Object.fromEntries(Object.entries(value).map(([key,child])=>[key,ordered(child)]));
    }
    return rawExpr({...node,inputs:ordered(node.inputs)});
  }
  const explained=new Set();
  function explainFallback(id,opcode) {
    const counts=operators.observations?.[id];
    if(!readability.sourceMap||!exprEmit||!id||explained.has(id)||(!counts?.diff&&!counts?.invalid&&!operators.trajectoryCases?.[id]&&!operators.decisions?.[id]))return;
    explained.add(id);
    const desc=operationDescription(opcode);
    exprEmit('# Scratch semantics: '+desc.compat+'; native '+desc.native+' rejected ['+reviewId(id)+']');
  }
  function explainReviewed(id) {
    if(readability.sourceMap&&exprEmit&&operators.decisions?.[id]?.decision==='native'&&operators.observations?.[id]?.diff&&!explained.has(id)){
      explained.add(id);
      exprEmit('# Explicit human-reviewed native deviation ['+reviewId(id)+']; see operator-review.json.');
    }
  }
  function rawExpr(node) {
    const { opcode: op, inputs: a } = node;
    const site=operatorMap?.byId.get(operatorMap.nodes.get(node));
    if(site)site.line=lines.length+1;
    if (activeTrigCache && (op === 'op.sin' || op === 'op.cos')) {
      const tk = trigExprKey(a.value);
      if (tk) {
        const spec = activeTrigCache.get(tk.key);
        if (spec) return `_trig_${op.slice(3)}_${spec.slot}`;
      }
    }
    // Optional counterexample-driven native-operator experiment. No
    // duplicated operand evaluation: the probe/guard receives each raw
    // operand once, and a trial writes the actual native GDScript operator.
    if(operatorMap && operators.mode!=='off' && Object.hasOwn(operatorSymbols,op) && !containsReporter(node)) {
      const id=operatorMap.nodes.get(node);
      const comparison=['op.less','op.greater','op.equals'].includes(op);
      const cast=x=>x.opcode==='cast.toNumber';
      const safe=x=>cast(x)||(x.type&&(x.type&~InputType.NUMBER)===0);
      if(id && (comparison || (safe(a.left)&&safe(a.right)))) {
        const operand=x=>expr(!comparison&&cast(x)?x.inputs.target:x);
        if(operators.mode==='probe')return `probe_operator(${quote(id)}, ${quote(operatorNames[op])}, ${operand(a.left)}, ${operand(a.right)})`;
        const accepted = operators.mode === 'trial' && operators.proven.has(id);
        if (accepted) explainReviewed(id);
        if(operators.mode==='guarded' || accepted) {
          const numeric=x=>{
            if (isStaticFloat(x, !comparison)) return true;
            const raw=!comparison&&cast(x)?x.inputs.target:x;
            if(raw.opcode==='constant')return typeof raw.inputs.value==='number'&&!Number.isNaN(raw.inputs.value);
            if(raw.opcode==='var.get')return types?.stable(t,raw.inputs.variable);
            if(raw.opcode==='procedures.argument')return numericArg(owner.variant,raw.inputs.index);
            return raw.opcode==='cast.toNumber'||(raw.type&&(raw.type&~InputType.NUMBER)===0);
          };
          if(numeric(a.left)&&numeric(a.right))return `(${comparison ? expr(a.left) : expr(a.left)} ${operatorSymbols[op]} ${comparison ? expr(a.right) : expr(a.right)})`;
          if (accepted) {
            // PGO samples are not a type proof. A later wave can put strings
            // into a previously numeric list. Never duplicate effectful reads.
            const left = operand(a.left), right = operand(a.right);
            const fallback = `scratch_${operatorNames[op]}(${left}, ${right})`;
            if (comparison && a.left.opcode === 'var.get' && a.right.opcode === 'constant' && numeric(a.right)) {
              return `((${left} ${operatorSymbols[op]} ${right}) if ${left} is float and ${left} == ${left} else ${fallback})`;
            }
            return fallback;
          }
          return `native_operator(${quote(operatorNames[op])}, ${operand(a.left)}, ${operand(a.right)})`;
        }
        if(operators.mode==='trial')explainFallback(id,op);
        // Missing, unobserved or differing nodes go through normal emission.
      }
    }
    if(operatorMap && operators.functionMode!=='off' && Object.hasOwn(functionSpecs,op)&&!containsReporter(node)){
      const id=operatorMap.nodes.get(node), spec=functionSpecs[op];
      // Direct String.substr reverses receiver and index evaluation. Do not
      // speculate across RNG, list-random indexing or custom reporter calls.
      const noEffects=x=>!x||typeof x!=='object'||(!['op.random','procedures.call','list.get','compat'].includes(x.opcode)&&Object.values(x).every(noEffects));
      if(id&&(op!=='op.letterOf'||(noEffects(a.letter)&&noEffects(a.string)))){
        let args;
        if(op==='op.mod')args=[expr(a.left),expr(a.right)];
        else if(op==='op.length')args=[expr(a.string)];
        else if(op==='op.letterOf')args=[expr(a.letter.opcode==='cast.toInteger'?a.letter.inputs.target:a.letter),expr(a.string)];
        else if(op.startsWith('list.'))args=[ref(a.list),expr(op==='list.get'?a.index:a.item)];
        else args=[expr(a.value)];
        if(operators.functionMode==='probe')return `probe_native_function(${quote(id)}, ${quote(spec.name)}, [${args.join(', ')}])`;
        if(operators.functionMode==='guarded')return `native_function(${quote(spec.name)}, [${args.join(', ')}])`;
        if(operators.functionMode==='trial'&&operators.proven.has(id)){
          explainReviewed(id);
          const [x,y]=args;
          switch(op){
            case 'op.round': return `roundf(${x})`;
            case 'op.sin':case 'op.cos':case 'op.tan': {
              const folded=readability.foldDegrees?foldDegrees(a.value):null;
              if(folded!==null&&readability.sourceMap&&exprEmit)exprEmit('# foldDegrees: constant mathematical angle; equivalent radians, not sprite heading.');
              return `${spec.name}(${folded??`deg_to_rad(${x})`})`;
            }
            case 'op.asin':case 'op.acos':case 'op.atan':return `rad_to_deg(${spec.name}(${x}))`;
            case 'op.mod':return `fmod(${x}, ${y})`;
            case 'op.length':return `float((${x}).length())`;
            case 'op.letterOf': {
              const idxNode = a.letter.opcode === 'cast.toInteger' ? a.letter.inputs.target : a.letter;
              const idxExpr = isStaticFloat(idxNode) ? x : `number(${x})`;
              return `(${y}).substr(int(${idxExpr}) - 1, 1)`;
            }
            case 'list.get':return `list_get(${x}, ${y})`;
            case 'list.indexOf':return `float(${x}.find(${y}) + 1)`;
            case 'list.contains':return `${x}.has(${y})`;
          }
        }
        if(operators.functionMode==='trial')explainFallback(id,op);
      }
    }
    const infix = {
      'op.add': '+',
      'op.subtract': '-',
      'op.multiply': '*',
      'op.divide': '/',
      'op.and': 'and',
      'op.or': 'or',
      'op.join': '+',
    };
    if (Object.hasOwn(infix, op)) {
      const helper={'op.add':'scratch_add','op.subtract':'scratch_subtract','op.multiply':'scratch_multiply','op.divide':'scratch_divide'}[op];
      // Upgrade statically proved finite-float arithmetic directly to native
      // GDScript operators; downgrade uncertain/Variant sites to sMath helpers.
      if(readability.arithmeticHelpers && helper && !containsReporter(node)) {
        const cast=x=>x.opcode==='cast.toNumber';
        const safe=x=>cast(x)||(x.type && (x.type&~InputType.NUMBER)===0);
        const operand=x=>expr(cast(x)?x.inputs.target:x);
        if(readability.collapseCasts && isCheapNonNaN(a.left) && isCheapNonNaN(a.right)) {
          return `(${expr(a.left)} ${infix[op]} ${expr(a.right)})`;
        }
        if((cast(a.left)||cast(a.right)) && safe(a.left) && safe(a.right)) {
          return `${helper}(${operand(a.left)}, ${operand(a.right)})`;
        }
      }
      if (op === 'op.and' || op === 'op.or') {
        const lx = expr(a.left);
        const prevSC = inShortCircuit;
        inShortCircuit = true;
        const rx = expr(a.right);
        inShortCircuit = prevSC;
        return `(${lx} ${infix[op]} ${rx})`;
      }
      return `(${expr(a.left)} ${infix[op]} ${expr(a.right)})`;
    }
    const cmp = { 'op.less': '<', 'op.greater': '>', 'op.equals': '==' };
    if (Object.hasOwn(cmp, op)) {
      if(readability.collapseCasts&&isNonNaNFloat(a.left,false)&&isNonNaNFloat(a.right,false))return `(${expr(a.left)} ${cmp[op]} ${expr(a.right)})`;
      if (readability.collapseCasts && operators.mode !== 'probe') {
        if (isFloatResult(a.left) && isNonNaNFloat(a.right, false)) {
          const lx = expr(a.left), rx = expr(a.right);
          if (op === 'op.greater') return `(not (${lx} <= ${rx}))`;
          return `(${lx} ${cmp[op]} ${rx})`;
        }
        if (isNonNaNFloat(a.left, false) && isFloatResult(a.right)) {
          const lx = expr(a.left), rx = expr(a.right);
          if (op === 'op.less') return `(not (${lx} >= ${rx}))`;
          return `(${lx} ${cmp[op]} ${rx})`;
        }
      }
      if (op === 'op.equals' && readability.collapseCasts && operators.mode !== 'probe' && !containsReporter(node)) {
        const readFastVar = (other: any, fallbackLit = '""'): string | null => {
          if (isSimpleRead(other)) return expr(other);
          if (other?.opcode === 'list.get' && isStaticFloat(other.inputs?.index, true) && exprEmit && reuseActive && !inShortCircuit) {
            const info = pureInfoOf(other);
            if (info && reuseCache.has(info.key)) return reuseCache.get(info.key)!.name;
            if (info && info.weight * ((reuseCounts.get(info.key) || 0) - 1) >= 2) {
              const e = expr(other);
              if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(e)) return e;
            }
            return freeze(inlineListRead(other.inputs.list, other.inputs.index, fallbackLit));
          }
          return null;
        };
        // Exact inline fast path for caseless non-numeric string literals ("", " ", "@", "左", "披风", ...).
        const tryConstStr = (other, cNode) => {
          if (cNode?.opcode !== 'constant' || !isCaselessNonNumericString(cNode.inputs?.value)) return null;
          const cLit = literal(cNode.inputs.value);
          if (isStaticString(other)) return `(${expr(other)} == ${cLit})`;
          if (isFloatResult(other) && isSimpleRead(other)) return 'false';
          const ox = readFastVar(other, '""');
          if (ox !== null) return `(${ox} is String and ${ox} == ${cLit})`;
          return null;
        };
        const fastStr = tryConstStr(a.left, a.right) ?? tryConstStr(a.right, a.left);
        if (fastStr) return fastStr;
        // Exact inline fast path for small integer constants 0..9 against a simple Variant read or inline list.get.
        const trySmallInt = (other, cNode) => {
          const k = smallIntConst(cNode);
          if (k === null) return null;
          if (isSimpleRead(other) && isFloatResult(other)) return `(${expr(other)} == ${k}.0)`;
          const ox = readFastVar(other, '""');
          if (ox === null) return null;
          const strGuard = k === 0 ? `${ox} is String and ${ox}.length() <= 1 and ${ox} != "\\t"` : `${ox} is String and ${ox}.length() <= 1`;
          const fb = readability.arithmeticHelpers ? `scratch_equal(${ox}, ${k}.0)` : `compare(${ox}, ${k}.0) == 0`;
          return `((${ox} == ${k}.0) if ${ox} is float else ((${ox} == "${k}") if ${strGuard} else ${fb}))`;
        };
        const fastInt = trySmallInt(a.left, a.right) ?? trySmallInt(a.right, a.left);
        if (fastInt) return fastInt;
        // Fast path for Variant-vs-Variant equality when both operands are cheap/list reads (e.g. list_攻击[...] == arg_层).
        const lxFast = readFastVar(a.left, '""');
        const rxFast = lxFast !== null ? readFastVar(a.right, '""') : null;
        if (lxFast !== null && rxFast !== null) {
          const fb = readability.arithmeticHelpers ? `scratch_equal(${lxFast}, ${rxFast})` : `compare(${lxFast}, ${rxFast}) == 0`;
          const lNum = isFloatResult(a.left);
          const rNum = isFloatResult(a.right);
          const guard = (lNum ? `${lxFast} == ${lxFast}` : `${lxFast} is float and ${lxFast} == ${lxFast}`)
            + ' and ' + (rNum ? `${rxFast} == ${rxFast}` : `${rxFast} is float and ${rxFast} == ${rxFast}`);
          return `((${lxFast} == ${rxFast}) if ${guard} else ${fb})`;
        }
      }
      if ((op === 'op.greater' || op === 'op.less') && readability.collapseCasts && operators.mode !== 'probe' && !containsReporter(node)) {
        const isZeroConst = (n) => n?.opcode === 'constant' && (n.inputs?.value === 0 || (typeof n.inputs?.value === 'string' && finiteStringConst(n.inputs.value) === 0));
        const readFastNumCmp = (other: any): string | null => {
          if (isSimpleRead(other) && !isFloatResult(other)) return expr(other);
          if (other?.opcode === 'list.get' && isStaticFloat(other.inputs?.index, true) && exprEmit && reuseActive && !inShortCircuit) {
            const info = pureInfoOf(other);
            if (info && reuseCache.has(info.key)) return reuseCache.get(info.key)!.name;
            return freeze(inlineListRead(other.inputs.list, other.inputs.index, '""'));
          }
          return null;
        };
        if (isZeroConst(a.right)) {
          const ox = readFastNumCmp(a.left);
          if (ox !== null) {
            const fb = readability.arithmeticHelpers ? `scratch_${op === 'op.greater' ? 'greater' : 'less'}(${ox}, 0.0)` : `compare(${ox}, 0.0) ${cmp[op]} 0`;
            return `((${ox} ${cmp[op]} 0.0) if ${ox} is float and ${ox} == ${ox} else ${fb})`;
          }
        }
        if (isZeroConst(a.left)) {
          const ox = readFastNumCmp(a.right);
          if (ox !== null) {
            const fb = readability.arithmeticHelpers ? `scratch_${op === 'op.greater' ? 'greater' : 'less'}(0.0, ${ox})` : `compare(0.0, ${ox}) ${cmp[op]} 0`;
            return `((0.0 ${cmp[op]} ${ox}) if ${ox} is float and ${ox} == ${ox} else ${fb})`;
          }
        }
      }
      if(readability.arithmeticHelpers)return `scratch_${({ 'op.less':'less','op.greater':'greater','op.equals':'equal'})[op]}(${expr(a.left)}, ${expr(a.right)})`;
      return `compare(${expr(a.left)}, ${expr(a.right)}) ${cmp[op]} 0`;
    }
    const fn = {
      'op.round': 'scratch_round',
      'op.abs': 'absf',
      'op.floor': 'floorf',
      'op.ceiling': 'ceilf',
      'op.sqrt': 'sqrt',
    };
    if (Object.hasOwn(fn, op)) return `${fn[op]}(${expr(a.value)})`;
    switch (op) {
      case 'constant':
        return literal(a.value);
      case 'temporary': return a.name;
      case 'noop': return '""';
      case 'var.get':
        return ref(a.variable);
      case 'procedures.argument':
        return params[a.index] ?? error(op, 'Missing argument');
      case 'cast.toInteger':
        return `scratch_int32(${expr(a.target)})`;
      case 'control.counter': return 'float(clock.counter)';
      case 'sensing.answer': return 'clock.answer';
      case 'cast.toNumber':
        if(readability.collapseCasts) {
          const target=a.target;
          // NUMBER (not NUMBER_OR_NAN) guarantees the conversion is identity.
          if(target.opcode==='constant' && typeof target.inputs.value==='number' && !Number.isNaN(target.inputs.value))return expr(target);
          if(target.opcode==='constant' && finiteStringConst(target.inputs.value) !== null) return literal(finiteStringConst(target.inputs.value));
          if(target.opcode==='cast.toNumber')return expr(target);
          if(isNonNaNFloat(target, false)) return expr(target);
          if(target.opcode==='list.get' && isStaticFloat(target.inputs?.index, true)) {
            if (exprEmit && reuseActive && !inShortCircuit) {
              const lv = freeze(inlineListRead(target.inputs.list, target.inputs.index, '0.0'));
              return `((0.0 if ${lv} != ${lv} else ${lv}) if ${lv} is float else number(${lv}))`;
            }
            return `list_get_num(${listArrExpr(target.inputs.list)}, ${expr(target.inputs.index)})`;
          }
          if(target.opcode==='var.get' && types?.stable(t,target.inputs.variable))return expr(target);
          if(target.type && (target.type&~InputType.NUMBER)===0 && ['cast.toInteger','op.length','list.length','list.indexOf','op.abs','op.floor','op.ceiling','op.round','op.add','op.subtract','op.multiply','op.divide','op.mod','op.random','op.sin','op.cos','op.tan','op.asin','op.acos','op.atan','op.sqrt','op.ln','op.log','op.e^','op.10^','motion.x','motion.y','motion.direction','looks.size','looks.costumeNumber','looks.backdropNumber','timer.get'].includes(target.opcode))return expr(target);
        }
        if (
          a.target.opcode === 'procedures.argument' &&
          numericArg(owner.variant,a.target.inputs.index)
        )
          return expr(a.target);
        if (readability.collapseCasts && isFloatResult(a.target)) {
          const v = expr(a.target);
          if (tempNonNaN.has(v)) return v;
          if (isSimpleRead(a.target) || /^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) {
            return `(0.0 if ${v} != ${v} else ${v})`;
          }
          if (exprEmit && reuseActive && !inShortCircuit) {
            const ft = freeze(v, 'float');
            return `(0.0 if ${ft} != ${ft} else ${ft})`;
          }
          return `number(${v})`;
        }
        if (readability.collapseCasts && operators.mode !== 'probe' && isSimpleRead(a.target)) {
          const v = expr(a.target);
          return `((0.0 if ${v} != ${v} else ${v}) if ${v} is float else number(${v}))`;
        }
        return `number(${expr(a.target)})`;
      case 'cast.toString': {
        if (isStaticString(a.target)) return expr(a.target);
        const v = expr(a.target);
        if (readability.collapseCasts && operators.mode !== 'probe' && !isStaticFloat(a.target, false) &&
            !tempFloat.has(v) && !tempAnyFloat.has(v) &&
            (isSimpleRead(a.target) || /^[A-Za-z_][A-Za-z0-9_]*$/.test(v))) {
          return `(${v} if ${v} is String else text_of(${v}))`;
        }
        return `text_of(${v})`;
      }
      case 'cast.toBoolean':
        return `truth(${expr(a.target)})`;
      case 'op.sin':
        if (readability.mathHelpers) return `scratch_sin(${expr(a.value)})`;
        return `scratch_round(sin(PI * ${expr(a.value)} / 180.0) * 1.0e10) / 1.0e10`;
      case 'op.cos':
        if (readability.mathHelpers) return `scratch_cos(${expr(a.value)})`;
        return `scratch_round(cos(PI * ${expr(a.value)} / 180.0) * 1.0e10) / 1.0e10`;
      case 'op.tan':
        return `scratch_tan(${expr(a.value)})`;
      case 'op.asin': case 'op.acos':
        return `scratch_${op.slice(3)}(${expr(a.value)})`;
      case 'op.atan':
        return `(atan(${expr(a.value)}) * 180.0 / PI)`;
      case 'op.ln':
        return `log(${expr(a.value)})`;
      case 'op.log':
        return `(log(${expr(a.value)}) / log(10.0))`;
      case 'op.e^':
        return `exp(${expr(a.value)})`;
      case 'op.10^':
        return `pow(10.0, ${expr(a.value)})`;
      case 'op.letterOf':
        return `letter_of(${expr(a.letter.opcode==='cast.toInteger'?a.letter.inputs.target:a.letter)}, ${expr(a.string)})`;
      case 'list.contents':
        return `list_contents(${ref(a.list)})`;
      case 'sensing.year': case 'sensing.month': case 'sensing.date':
      case 'sensing.dayofweek': case 'sensing.hour': case 'sensing.minute': case 'sensing.second':
        return `calendar_value(${literal(op.slice(8))})`;
      case 'sensing.daysSince2000':
        return 'clock.days_since_2000()';
      case 'compat':
        if (a.opcode === 'sound_volume') return 'sound_volume';
        if (['sensing_userid','motion_xscroll','motion_yscroll'].includes(a.opcode)) return 'null'; // pinned TW primitives return undefined
        if (a.opcode === 'event_whengreaterthan') {
          const menu = a.fields.WHENGREATERTHANMENU;
          const threshold = expr(a.inputs.VALUE);
          if (menu === 'TIMER') return `(clock.timer_value() > number(${threshold}))`;
          if (menu === 'LOUDNESS') return error(a.opcode, 'Microphone loudness input not implemented');
        }
        return error(a.opcode || op);
      case 'cast.toColor': return `Collision.rgb(${expr(a.target)})`;
      case 'sensing.touching': return `Collision.touching_object(self, ${expr(a.object)})`;
      case 'sensing.touchingColor': return colorReads.get(node) ?? `Collision.touching_color(self, ${expr(a.color)})`;
      case 'sensing.colorTouchingColor': return `Collision.touching_color(self, ${expr(a.target)}, ${expr(a.mask)})`;
      case 'sensing.distance':
        return `distance_to_target(${expr(a.target)})`;
      case 'sensing.of.backdropNumber': return 'float(stage.costume + 1)';
      case 'sensing.of.backdropName': return 'stage.outfits[stage.costume][4]';
      case 'sensing.of':
      case 'sensing.of.var':
      case 'sensing.of.volume':
        return `read_of(${expr(a.object)}, ${literal(a.property)})`;
      case 'sensing.of.x': case 'sensing.of.y':
      case 'sensing.of.direction': case 'sensing.of.size':
      case 'sensing.of.costumeNumber': case 'sensing.of.costumeName': {
        const prop={'sensing.of.x':'x position','sensing.of.y':'y position','sensing.of.direction':'direction',
          'sensing.of.size':'size','sensing.of.costumeNumber':'costume #','sensing.of.costumeName':'costume name'}[op];
        return `read_of(${expr(a.object)}, ${literal(prop)})`;
      }
      case 'op.random': {
        if (readability.collapseCasts && operators.mode !== 'probe') {
          const lo = constFiniteNum(a.low);
          const hi = constFiniteNum(a.high);
          if (lo !== null && hi !== null) {
            if (lo === hi) return literal(lo);
            const low = Math.min(lo, hi);
            const high = Math.max(lo, hi);
            if (a.useInts && Number.isInteger(lo) && Number.isInteger(hi)) {
              return `(floorf(clock.random_unit() * ${literal((high + 1) - low)}) + ${literal(low)})`;
            }
            if (a.useFloats) {
              return `(clock.random_unit() * ${literal(high - low)} + ${literal(low)})`;
            }
          }
        }
        return `scratch_random(${expr(a.low)}, ${expr(a.high)}, ${a.useInts}, ${a.useFloats})`;
      }
      case 'op.mod':
        if (readability.collapseCasts && isStaticFloat(a.left, true) && posConst(a.right))
          return `fposmod(${expr(a.left)}, ${expr(a.right)})`;
        return `scratch_mod(${expr(a.left)}, ${expr(a.right)})`;
      case 'op.not':
        return `(not (${expr(a.operand)}))`;
      case 'op.length':
        return `float(utf16_length(${expr(a.string)}))`;
      case 'op.contains':
        return `(${expr(a.contains)}.to_lower() in ${expr(a.string)}.to_lower())`;
      case 'list.get':
        if (readability.collapseCasts && operators.mode !== 'probe' && isStaticFloat(a.index, true) && exprEmit && reuseActive && !inShortCircuit) {
          return inlineListRead(a.list, a.index, '""');
        }
        return `list_get(${listArrExpr(a.list)}, ${expr(a.index)})`;
      case 'list.length': {
        const h = hoistedLists.get(String(a.list.id));
        if (h?.lenVar) return `(${h.lenVar} - 1.0)`;
        return `float(${listArrExpr(a.list)}.size())`;
      }
      case 'list.indexOf':
        return `float(list_find(${ref(a.list)}, ${expr(a.item)}))`;
      case 'list.contains':
        return `(list_find(${ref(a.list)}, ${expr(a.item)}) > 0)`;
      case 'motion.x':
        return 'limit_precision(scratch_x)';
      case 'motion.y':
        return 'limit_precision(scratch_y)';
      case 'motion.direction':
        return foldedInitialDir !== null ? literal(foldedInitialDir) : 'heading';
      case 'mouse.x':
        return 'clock.mouse_scratch.x';
      case 'mouse.y':
        return 'clock.mouse_scratch.y';
      case 'mouse.down':
        return 'clock.mouse_down_state';
      case 'keyboard.pressed': {
        let n=a.key;
        if(n?.opcode==='cast.toString')n=n.inputs.target;
        const key=n?.opcode==='constant'&&typeof n.inputs.value==='string'?n.inputs.value.toLowerCase():null;
        const action=inputs?.get(key)?.action;
        if(action)return `clock.action_pressed(${literal(action)}, ${literal(key)})`;
        return 'key_pressed(' + expr(a.key) + ')';
      }
      case 'timer.get':
        return 'clock.timer_value()';
      case 'looks.size':
        return 'scratch_round(size_percent)';
      case 'looks.costumeNumber':
        return 'float(costume + 1)';
      case 'looks.backdropNumber':
        return 'float(stage.costume + 1)';
      case 'looks.costumeName':
        return 'outfits[costume][4]';
      case 'looks.backdropName':
        return 'stage.outfits[stage.costume][4]';
      default:
        return error(a.opcode || op);
    }
  }
  function invalidateReuseForEffects(eff: { written: Set<string>; listsWritten: Set<string>; listsResized?: Set<string>; unsafe: boolean } | undefined) {
    if (eff && !eff.unsafe) {
      for (const [key, entry] of reuseCache) {
        let dirty = false;
        for (const dep of entry.deps) if (eff.written.has(dep)) { dirty = true; break; }
        if (!dirty) for (const lid of entry.lists) if (eff.listsWritten.has(lid)) { dirty = true; break; }
        if (dirty) reuseCache.delete(key);
      }
      for (const [key, entry] of listBaseCache) {
        let dirty = eff.listsResized ? eff.listsResized.has(entry.listId) : eff.listsWritten.has(entry.listId);
        if (!dirty) for (const dep of entry.deps) if (eff.written.has(dep)) { dirty = true; break; }
        if (dirty) listBaseCache.delete(key);
      }
    } else {
      reuseCache.clear();
      listBaseCache.clear();
    }
  }
  function invalidateReuseForCall(variant: string) {
    invalidateReuseForEffects(procEffects.get(variant));
  }
  function invalidateTrigForVar(id: string) {
    if (!activeTrigCache) return;
    for (const [key, spec] of activeTrigCache) {
      if (spec.variable && String(spec.variable.id) === id) activeTrigCache.delete(key);
    }
  }
  function invalidateTrigForEffects(eff: { written: Set<string>; unsafe: boolean } | undefined) {
    if (!activeTrigCache) return;
    if (!eff || eff.unsafe) {
      for (const [key, spec] of activeTrigCache) {
        if (spec.kind !== 'sub90_arg') activeTrigCache.delete(key);
      }
    } else {
      for (const [key, spec] of activeTrigCache) {
        if (spec.variable && eff.written.has(String(spec.variable.id))) activeTrigCache.delete(key);
      }
    }
  }
  function isPureCondition(node: any): boolean {
    if (!node || typeof node !== 'object') return true;
    if (Array.isArray(node)) return node.every(isPureCondition);
    if (node.opcode === 'procedures.call' || node.opcode === 'op.random' || node.opcode === 'compat') return false;
    return Object.values(node).every(isPureCondition);
  }
  function stripBlockIds(val: any): any {
    if (!val || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(stripBlockIds);
    const out: Record<string, any> = {};
    for (const k of Object.keys(val).sort()) {
      if (k === 'blockId' || k === 'id') continue;
      out[k] = stripBlockIds(val[k]);
    }
    return out;
  }
  function blocksStructurallyEqual(aBlocks: any[], bBlocks: any[]): boolean {
    if (aBlocks.length !== bBlocks.length || aBlocks.length === 0) return false;
    return JSON.stringify(stripBlockIds(aBlocks)) === JSON.stringify(stripBlockIds(bBlocks));
  }
  const INLINE_FORBIDDEN_OPS = new Set([
    'control.repeat', 'control.while', 'control.for',
    'control.stopScript', 'control.stopAll', 'control.stopOther',
    'control.deleteClone', 'procedures.return',
    'control.wait', 'control.waitUntil',
    'events.broadcastAndWait', 'sensing.askAndWait', 'sound.playAndWait',
  ]);
  const MAX_INLINE_BLOCKS = 12;
  const MAX_INLINE_DEPTH = 3;
  function canInlineProc(p: any, fnSuffix: string): boolean {
    if (!owner?.variant || probe || inlineDepth >= MAX_INLINE_DEPTH) return false;
    if (!p || inlineStack.has(p.variant) || p.yields || context(p.variant) || !commands.has(p.variant)) return false;
    if (kernels.has(p.variant)) return false;
    if (!Array.isArray(p.body) || p.body.length === 0) return false;
    if (fnSuffix) {
      if (fnSuffix === '__pos_dir') {
        if (!liftPlan.positioners.has(p.variant)) return false;
      } else if (fnSuffix === '__pos' || fnSuffix === '__seg' || fnSuffix === '__seg_vis') {
        if (!liftPlan.positioners.has(p.variant) && !liftPlan.movers.has(p.variant)) return false;
      } else {
        return false;
      }
    }
    let count = 0;
    const checkBlocks = (blks: any[]): boolean => {
      for (const blk of blks || []) {
        count++;
        if (count > MAX_INLINE_BLOCKS) return false;
        if (INLINE_FORBIDDEN_OPS.has(blk.opcode)) return false;
        if (blk.opcode === 'control.if') {
          if (!checkBlocks(blk.inputs?.whenTrue?.blocks)) return false;
          if (!checkBlocks(blk.inputs?.whenFalse?.blocks)) return false;
        }
      }
      return true;
    };
    return checkBlocks(p.body);
  }
  function tryInlineProcCall(a: any, fnSuffix: string, depth: number, emit: (s: string) => void, forceNoFencing = false): boolean {
    const p = procs.get(a.variant);
    if (!canInlineProc(p, fnSuffix)) return false;
    const prevExprEmit = exprEmit;
    exprEmit = emit;
    // Evaluate all arguments in caller's context before switching to callee.
    const inlinedParams: string[] = [];
    const nextConstArgs = new Map<number, any>();
    const nextFloatArgs = new Set<number>();
    const nextNonNaNArgs = new Set<number>();
    const nextAnyFloatArgs = new Set<number>();
    const nextStringArgs = new Set<number>();
    const rawArgNodes: any[] = a.arguments || [];
    for (let i = 0; i < rawArgNodes.length; i++) {
      const arg = rawArgNodes[i];
      const calleeNum = Boolean(numericArg(p.variant, i));
      if (arg.opcode === 'constant') {
        if (calleeNum) {
          const folded = finiteStringConst(arg.inputs.value);
          if (folded !== null) {
            inlinedParams.push(literal(folded));
            nextConstArgs.set(i, folded);
            nextFloatArgs.add(i);
            nextNonNaNArgs.add(i);
            nextAnyFloatArgs.add(i);
            continue;
          }
          if (typeof arg.inputs.value === 'number' && !Number.isNaN(arg.inputs.value)) {
            inlinedParams.push(literal(arg.inputs.value));
            nextConstArgs.set(i, arg.inputs.value);
            if (Number.isFinite(arg.inputs.value) && Math.abs(arg.inputs.value) < 1e100) nextFloatArgs.add(i);
            nextNonNaNArgs.add(i);
            nextAnyFloatArgs.add(i);
            continue;
          }
        } else {
          inlinedParams.push(literal(arg.inputs.value));
          nextConstArgs.set(i, arg.inputs.value);
          if (typeof arg.inputs.value === 'number') {
            nextAnyFloatArgs.add(i);
            if (!Number.isNaN(arg.inputs.value)) nextNonNaNArgs.add(i);
            if (Number.isFinite(arg.inputs.value) && Math.abs(arg.inputs.value) < 1e100) nextFloatArgs.add(i);
          } else if (typeof arg.inputs.value === 'string') {
            nextStringArgs.add(i);
          }
          continue;
        }
      }
      if (arg.opcode === 'procedures.argument') {
        const ci = arg.inputs.index;
        if (!calleeNum || isNonNaNFloat(arg, true)) {
          inlinedParams.push(params[ci]);
          if (inlineConstArgs?.has(ci)) nextConstArgs.set(i, inlineConstArgs.get(ci));
          if (numericArg(owner?.variant, ci) || inlineFloatArgs?.has(ci)) nextFloatArgs.add(i);
          if (numericArg(owner?.variant, ci) || inlineNonNaNArgs?.has(ci)) nextNonNaNArgs.add(i);
          if (numericArg(owner?.variant, ci) || inlineAnyFloatArgs?.has(ci)) nextAnyFloatArgs.add(i);
          if (inlineStringArgs?.has(ci)) nextStringArgs.add(i);
          continue;
        }
      }
      const tName = name('inl_', 'arg');
      if (calleeNum) {
        if (arg.opcode === 'list.get' && isStaticFloat(arg.inputs?.index, true)) {
          const val = expr({ opcode: 'cast.toNumber', inputs: { target: arg } });
          emit(`var ${tName}: float = ${val}`);
        } else {
          const val = expr(arg);
          if (isNonNaNFloat(arg, true)) {
            emit(`var ${tName}: float = ${val}`);
          } else if (readability.collapseCasts && isFloatResult(arg)) {
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(val)) {
              emit(`var ${tName}: float = (0.0 if ${val} != ${val} else ${val})`);
            } else {
              const rName = name('inl_r_', 'f');
              emit(`var ${rName}: float = ${val}`);
              emit(`var ${tName}: float = (0.0 if ${rName} != ${rName} else ${rName})`);
            }
          } else {
            emit(`var ${tName}: float = number(${val})`);
          }
        }
        inlinedParams.push(tName);
        if (isStaticFloat(arg, true)) nextFloatArgs.add(i);
        nextNonNaNArgs.add(i);
        nextAnyFloatArgs.add(i);
      } else {
        const isFl = isStaticFloat(arg, false);
        const isNN = isNonNaNFloat(arg, false);
        const isAnyFl = isFloatResult(arg);
        const isStr = !isAnyFl && isStaticString(arg);
        emit(`var ${tName}${isAnyFl ? ': float' : isStr ? ': String' : ''} = ${expr(arg)}`);
        inlinedParams.push(tName);
        if (isFl) nextFloatArgs.add(i);
        if (isNN) nextNonNaNArgs.add(i);
        if (isAnyFl) nextAnyFloatArgs.add(i);
        if (isStr) nextStringArgs.add(i);
      }
    }

    const savedOwner = owner;
    const savedParams = params;
    const savedPosOverride = positionFnOverride;
    const savedSkipVis = skipVisualInVariant;
    const savedSkipStamp = skipStampIfIndex;
    const savedSkipStampDepth = skipStampIfDepth;
    const savedFoldDir = foldedInitialDir;
    const savedTrig = activeTrigCache;
    const savedPendingTrig = pendingTrigAfterBlock;
    const savedLoopTemps = loopTemps;
    const savedSegNodes = activeSegCallNodes;
    const savedSkipPenUp = activeSkipPenUpNodes;
    const savedNoFence = insideNoFencingGuard;
    const savedConstArgs = inlineConstArgs;
    const savedFloatArgs = inlineFloatArgs;
    const savedNonNaNArgs = inlineNonNaNArgs;
    const savedAnyFloatArgs = inlineAnyFloatArgs;
    const savedStringArgs = inlineStringArgs;
    const savedLiftConts = liftConts.splice(0, liftConts.length);

    inlineDepth++;
    inlineStack.add(p.variant);
    owner = p;
    params = inlinedParams;
    loopTemps = new Map();
    activeSegCallNodes = null;
    activeSkipPenUpNodes = null;
    inlineConstArgs = nextConstArgs;
    inlineFloatArgs = nextFloatArgs;
    inlineNonNaNArgs = nextNonNaNArgs;
    inlineAnyFloatArgs = nextAnyFloatArgs;
    inlineStringArgs = nextStringArgs;
    if (forceNoFencing) insideNoFencingGuard = true;

    const pe = procEffects.get(p.variant);
    const setupChildTrig = (bodyIndent: string, propagateToCaller: boolean) => {
      const childTrig = new Map<string, TrigCacheSpec>();
      if (savedTrig && pe && !pe.unsafe) {
        for (const [k, spec] of savedTrig) {
          if ((spec.kind === 'var' || spec.kind === 'sub90_var') && spec.variable && !pe.written.has(String(spec.variable.id))) {
            childTrig.set(k, spec);
          }
        }
      }
      let childPending: Map<any, TrigCacheSpec[]> | null = null;
      const calleeTrig = trigCacheByProc.get(p.variant);
      if (calleeTrig) {
        for (const [k, spec] of calleeTrig) {
          if (spec.afterBlock) {
            if (!childPending) childPending = new Map();
            const list = childPending.get(spec.afterBlock);
            if (list) list.push(spec);
            else childPending.set(spec.afterBlock, [spec]);
            continue;
          }
          if (spec.kind === 'var' || spec.kind === 'sub90_var') {
            if (childTrig.has(k)) continue;
            emitTrigSpecPrelude(spec, bodyIndent);
            childTrig.set(k, spec);
            if (propagateToCaller && savedTrig !== undefined) {
              if (!savedTrig) {
                // callerTrig will be created below via callerNewTrig
              }
            }
          } else if (spec.kind === 'sub90_arg') {
            // Check if the caller already cached sub90 for the variable/arg passed here!
            let reusedSpec: TrigCacheSpec | null = null;
            const rawArg = rawArgNodes[spec.argIndex!];
            const unwrapped = rawArg?.opcode === 'cast.toNumber' ? rawArg.inputs?.target : rawArg;
            if (savedTrig && unwrapped?.opcode === 'var.get' && unwrapped.inputs?.variable) {
              const v = unwrapped.inputs.variable;
              const vk = `sub90:var:${v.scope}:${String(v.id)}`;
              const hit = savedTrig.get(vk);
              if (hit && hit.nativeTrig === spec.nativeTrig) reusedSpec = hit;
            } else if (savedTrig && unwrapped?.opcode === 'procedures.argument') {
              const ak = `sub90:arg:${unwrapped.inputs.index}`;
              const hit = savedTrig.get(ak);
              if (hit && hit.nativeTrig === spec.nativeTrig) reusedSpec = hit;
            }
            if (reusedSpec) {
              childTrig.set(k, reusedSpec);
            } else {
              emitTrigSpecPrelude(spec, bodyIndent);
              childTrig.set(k, spec);
            }
          }
        }
      }
      activeTrigCache = childTrig.size ? childTrig : null;
      pendingTrigAfterBlock = childPending;
      return childTrig;
    };

    const promoteVarTrigToCaller = (childTrig: Map<string, TrigCacheSpec>) => {
      let nextCallerTrig = savedTrig;
      if (depth === 1 && !insideNoFencingGuard && inlineDepth === 1) {
        for (const [k, spec] of childTrig) {
          if (spec.kind === 'var' || spec.kind === 'sub90_var') {
            if (!nextCallerTrig) nextCallerTrig = new Map();
            if (!nextCallerTrig.has(k)) nextCallerTrig.set(k, spec);
          }
        }
      }
      return nextCallerTrig;
    };

    let updatedCallerTrig = savedTrig;
    const isMover = fnSuffix !== '' && liftPlan.movers.has(p.variant);
    const isPositioner = fnSuffix !== '' && !isMover && liftPlan.positioners.has(p.variant);

    if (isMover) {
      const mv = liftPlan.movers.get(p.variant)!;
      setupChildTrig('    '.repeat(depth), false);
      positionFnOverride = null;
      skipVisualInVariant = 0;
      skipStampIfIndex = -1;
      foldedInitialDir = null;
      if (mv.callIndex > 0) stack(p.body.slice(0, mv.callIndex), depth, false);
      const callBlock = p.body[mv.callIndex];
      const innerEmit = (s: string) => lines.push('    '.repeat(depth) + s);
      if (!tryInlineProcCall(callBlock.inputs, fnSuffix, depth, innerEmit, insideNoFencingGuard)) {
        exprEmit = innerEmit;
        innerEmit(procCall(callBlock.inputs, false, fnSuffix));
        invalidateKnownForCall(callBlock.inputs.variant);
      }
    } else if (isPositioner) {
      const info = liftPlan.positioners.get(p.variant)!;
      const posFn = (fnSuffix === '__seg' || fnSuffix === '__seg_vis') ? 'pen_draw_segment_from_current' : 'set_xy_fast';
      const skipVis: 0 | 1 | 2 = fnSuffix === '__pos_dir' ? 2 : fnSuffix === '__seg_vis' ? 0 : 1;
      const emitPositionerBody = (bodyDepth: number) => {
        const bodyIndent = '    '.repeat(bodyDepth);
        setupChildTrig(bodyIndent, false);
        positionFnOverride = posFn;
        skipVisualInVariant = skipVis;
        skipStampIfIndex = info.stampIfIndex;
        skipStampIfDepth = bodyDepth;
        let bodyToEmit = p.body;
        if (skipVis !== 1 && liftPlan.deadInitialTurns.has(p.variant)) {
          foldedInitialDir = liftPlan.deadInitialTurns.get(p.variant)!;
          bodyToEmit = p.body.slice(1);
        } else {
          foldedInitialDir = null;
        }
        stack(bodyToEmit, bodyDepth, false);
      };
      if (!insideNoFencingGuard) {
        const savedKnownBefore = new Set(knownFloatVars);
        emit('if clock.renderer_semantics and clock.renderer_fencing:');
        if (fnSuffix === '__seg' || fnSuffix === '__seg_vis') {
          emit('    pen_down()');
          emit(`    ${p.fn}(${inlinedParams.join(', ')})`);
          emit('    pen_up()');
        } else {
          emit(`    ${p.fn}(${inlinedParams.join(', ')})`);
        }
        emit('else:');
        insideNoFencingGuard = true;
        emitPositionerBody(depth + 1);
        // Intersect knownFloatVars with fallback branch effect
        const fallbackKnown = new Set(savedKnownBefore);
        const writes = procLocalWrites.get(p.variant);
        if (writes) {
          for (const id of writes) fallbackKnown.delete(id);
        } else {
          fallbackKnown.clear();
        }
        for (const k of [...knownFloatVars]) if (!fallbackKnown.has(k)) knownFloatVars.delete(k);
      } else {
        emitPositionerBody(depth);
      }
    } else {
      // Normal command procedure inline (fnSuffix === '')
      const bodyIndent = '    '.repeat(depth);
      const childTrig = setupChildTrig(bodyIndent, true);
      positionFnOverride = null;
      skipVisualInVariant = 0;
      skipStampIfIndex = -1;
      let bodyToEmit = p.body;
      if (liftPlan.enabled && liftPlan.deadInitialTurns.has(p.variant)) {
        const dirConst = liftPlan.deadInitialTurns.get(p.variant)!;
        if (!insideNoFencingGuard) {
          emit(`if clock.renderer_semantics and clock.renderer_fencing: turn_to(${literal(dirConst)})`);
        }
        foldedInitialDir = dirConst;
        bodyToEmit = p.body.slice(1);
      } else {
        foldedInitialDir = null;
      }
      stack(bodyToEmit, depth, false);
      updatedCallerTrig = promoteVarTrigToCaller(childTrig);
    }

    inlineStack.delete(p.variant);
    inlineDepth--;
    owner = savedOwner;
    params = savedParams;
    positionFnOverride = savedPosOverride;
    skipVisualInVariant = savedSkipVis;
    skipStampIfIndex = savedSkipStamp;
    skipStampIfDepth = savedSkipStampDepth;
    foldedInitialDir = (isPositioner && fnSuffix !== '__pos_dir' && fnSuffix !== '__seg_vis') ? savedFoldDir : null;
    activeTrigCache = updatedCallerTrig;
    pendingTrigAfterBlock = savedPendingTrig;
    loopTemps = savedLoopTemps;
    activeSegCallNodes = savedSegNodes;
    activeSkipPenUpNodes = savedSkipPenUp;
    insideNoFencingGuard = savedNoFence;
    inlineConstArgs = savedConstArgs;
    inlineFloatArgs = savedFloatArgs;
    inlineNonNaNArgs = savedNonNaNArgs;
    inlineAnyFloatArgs = savedAnyFloatArgs;
    inlineStringArgs = savedStringArgs;
    liftConts.push(...savedLiftConts);
    exprEmit = prevExprEmit;
    invalidateReuseForCall(p.variant);
    invalidateTrigForEffects(pe);
    return true;
  }
  function readsPoseState(node: any, allowDir: boolean): boolean {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(c => readsPoseState(c, allowDir));
    const op = node.opcode;
    if (op === 'procedures.call' || op === 'motion.x' || op === 'motion.y' ||
        op === 'looks.size' || op === 'looks.costumeNumber' || op === 'looks.costumeName' ||
        (!allowDir && op === 'motion.direction')) return true;
    return Object.values(node).some(c => readsPoseState(c, allowDir));
  }
  function stack(blocks, depth = 1, inheritCache = false) {
    const yieldCode = scheduled ? 'await clock.yield_thread(_ctx)' : 'await clock.tick';
    const indent = '    '.repeat(depth);
    const emit = (s) => lines.push(indent + s);
    const outerCache = reuseCache, outerCounts = reuseCounts, outerActive = reuseActive;
    const outerListBaseCache = listBaseCache, outerListBasePlan = listBasePlan;
    reuseCache = inheritCache ? new Map(outerCache) : new Map();
    listBaseCache = inheritCache ? new Map(outerListBaseCache) : new Map();
    listBasePlan = inheritCache ? outerListBasePlan : countListBases(blocks);
    reuseCounts = countPure(blocks);
    reuseActive = true;
    const emittedBefore = lines.length;
    let groupedUntil = 0;
    for (let index = 0; index < blocks.length; index++) {
      const b = blocks[index];
      exprEmit = emit;
      current = b.blockId;
      if (readability.sourceMap && current != null) metadata.blocks.push({id:current,owner:owner.variant||owner.id,line:lines.length+1});
      const a = b.inputs;
      if (skipVisualInVariant) {
        if ((skipVisualInVariant === 1 && b.opcode === 'motion.setDirection') ||
            b.opcode === 'looks.setSize' ||
            b.opcode === 'looks.changeSize' || b.opcode === 'looks.switchCostume' ||
            b.opcode === 'looks.nextCostume') {
          continue;
        }
      }
      if (depth === skipStampIfDepth && index === skipStampIfIndex && b.opcode === 'control.if') {
        continue;
      }
      if (activeSkipPenUpNodes?.has(b)) {
        continue;
      }
      const prevPose = lastPoseInfo;
      lastPoseInfo = null;
      if (prevPose && !prevPose.hasStamp && prevPose.indent === indent && prevPose.lineIdx === lines.length - 1 &&
          !probe && !skipVisualInVariant && !positionFnOverride && !activeSegBatch) {
        const tail = prevPose.hasPostSize ? ', false, true)' : ', false)';
        if (lines[prevPose.lineIdx].endsWith(tail)) {
          if (b.opcode === 'looks.setSize' && !prevPose.hasPostSize && pureInfoOf(a.size) && !readsPoseState(a, false)) {
            const savedLen = lines.length;
            const nextSz = expr(a.size);
            if (lines.length === savedLen && nextSz === prevPose.sizeCode) {
              lines[prevPose.lineIdx] = lines[prevPose.lineIdx].slice(0, -tail.length) + ', false, true)';
              lastPoseInfo = { ...prevPose, hasPostSize: true };
              continue;
            }
            emit(`set_sprite_size(${nextSz})`);
            continue;
          }
          if (b.opcode === 'pen.stamp') {
            lines[prevPose.lineIdx] = lines[prevPose.lineIdx].slice(0, -tail.length) + (prevPose.hasPostSize ? ', true, true)' : ', true)');
            continue;
          }
          if (b.opcode === 'control.if' && !a.whenFalse?.blocks?.length &&
              a.whenTrue?.blocks?.length === 1 && a.whenTrue.blocks[0].opcode === 'pen.stamp' &&
              !readsPoseState(a.condition, false)) {
            const poseLine = lines.pop()!;
            const condStr = expr(a.condition);
            lines.push(poseLine.slice(0, -tail.length) + (prevPose.hasPostSize ? `, ${condStr}, true)` : `, ${condStr})`));
            continue;
          }
        }
      }
      if (activeSegCallNodes?.has(b)) {
        const segSuffix = activeSegCallNodes.get(b)!;
        if (!tryInlineProcCall(a, segSuffix, depth, emit)) {
          emit(procCall(a, false, segSuffix));
          invalidateReuseForCall(a.variant);
          invalidateKnownForCall(a.variant);
          invalidateTrigForEffects(procEffects.get(a.variant));
        }
        continue;
      }
      if (liftPlan.enabled && !probe && !skipVisualInVariant && !positionFnOverride) {
        const procSeg = matchProcSegment(blocks, index, liftPlan, owner?.variant || null, liftConts);
        if (procSeg) {
          const segSuffix = procSeg.visualDeadAfter ? '__seg' : '__seg_vis';
          if (!tryInlineProcCall(procSeg.callBlock.inputs, segSuffix, depth, emit)) {
            emit(procCall(procSeg.callBlock.inputs, false, segSuffix));
            invalidateReuseForCall(procSeg.callBlock.inputs.variant);
            invalidateKnownForCall(procSeg.callBlock.inputs.variant);
            invalidateTrigForEffects(procEffects.get(procSeg.callBlock.inputs.variant));
          }
          index = procSeg.endIndex;
          continue;
        }
        const treeSeg = matchPenDownTree(blocks, index, liftPlan, owner?.variant || null, liftConts);
        if (treeSeg) {
          const prevSeg = activeSegCallNodes;
          const prevSkip = activeSkipPenUpNodes;
          activeSegCallNodes = treeSeg.segCalls;
          activeSkipPenUpNodes = treeSeg.skipPenUps;
          liftConts.push({ kind: 'seq', blocks, index: treeSeg.endIndex + 1 });
          stack([treeSeg.treeBlock], depth);
          liftConts.pop();
          activeSegCallNodes = prevSeg;
          activeSkipPenUpNodes = prevSkip;
          reuseCache.clear();
          listBaseCache.clear();
          index = treeSeg.endIndex;
          continue;
        }
        if (b.opcode === 'procedures.call') {
          const posInfo = canUsePositionerPos(blocks, index, b, liftPlan, owner?.variant || null, liftConts);
          if (posInfo) {
            if (!tryInlineProcCall(a, '__pos', depth, emit)) {
              emit(procCall(a, false, '__pos'));
              invalidateReuseForCall(a.variant);
              invalidateKnownForCall(a.variant);
              invalidateTrigForEffects(procEffects.get(a.variant));
            }
            continue;
          }
          const sinkPos = canSinkPositionerIntoIf(blocks, index, b, liftPlan, owner?.variant || null, liftConts, procEffects.get(a.variant)?.written);
          if (sinkPos) {
            const ifBlock = blocks[index + 1];
            const ia = ifBlock.inputs;
            emit(`if ${readability.formatData ? statementExpr(expr(ia.condition)) : expr(ia.condition)}:`);
            const savedFoldDir = foldedInitialDir;
            const savedKnown = new Set(knownFloatVars);
            liftConts.push({ kind: 'seq', blocks, index: index + 2 });
            stack([b, ...(ia.whenTrue?.blocks || [])], depth + 1, true);
            const afterTrue = new Set(knownFloatVars);
            knownFloatVars.clear();
            for (const k of savedKnown) knownFloatVars.add(k);
            foldedInitialDir = savedFoldDir;
            emit('else:');
            stack([b, ...(ia.whenFalse?.blocks || [])], depth + 1, true);
            const afterFalse = new Set(knownFloatVars);
            knownFloatVars.clear();
            for (const k of afterTrue) if (afterFalse.has(k)) knownFloatVars.add(k);
            liftConts.pop();
            foldedInitialDir = null;
            reuseCache.clear();
            listBaseCache.clear();
            index += 1;
            continue;
          }
          const moverPos = canUseMoverPos(blocks, index, b, liftPlan, owner?.variant || null, liftConts);
          if (moverPos) {
            if (!tryInlineProcCall(a, '__pos', depth, emit)) {
              emit(procCall(a, false, '__pos'));
              invalidateReuseForCall(a.variant);
              invalidateKnownForCall(a.variant);
              invalidateTrigForEffects(procEffects.get(a.variant));
            }
            continue;
          }
        }
        const directSeg = matchDirectSegment(blocks, index, liftPlan, owner?.variant || null);
        if (directSeg) {
          for (const pOp of directSeg.prefixOps) {
            stack([pOp], depth);
          }
          let curX = directSeg.startX ? expr(directSeg.startX) : 'scratch_x';
          let curY = directSeg.startY ? expr(directSeg.startY) : 'scratch_y';
          const needsStep = directSeg.moves.some(m => m.opcode === 'motion.step');
          let stepDirExpr = 'heading';
          if (directSeg.direction !== null && needsStep) {
            const dirTmp = name('seg_', 'dir');
            emit(`var ${dirTmp}: float = ${expr(directSeg.direction)}`);
            emit(`if is_finite(${dirTmp}): ${dirTmp} = fposmod(${dirTmp} + 179.0, 360.0) - 179.0`);
            stepDirExpr = dirTmp;
          }
          if (directSeg.moves.length > 1 || needsStep) {
            const xTmp = name('seg_', 'x');
            const yTmp = name('seg_', 'y');
            emit(`var ${xTmp}: float = ${curX}`);
            emit(`var ${yTmp}: float = ${curY}`);
            curX = xTmp;
            curY = yTmp;
          }
          for (const mv of directSeg.moves) {
            let nextX = curX, nextY = curY;
            if (mv.opcode === 'motion.step') {
              const distTmp = name('seg_', 'dist');
              const radTmp = name('seg_', 'rad');
              const nxTmp = name('seg_', 'nx');
              const nyTmp = name('seg_', 'ny');
              emit(`var ${distTmp}: float = ${expr(mv.inputs.steps)}`);
              emit(`var ${radTmp}: float = deg_to_rad(90.0 - ${stepDirExpr})`);
              emit(`var ${nxTmp}: float = ${curX} + cos(${radTmp}) * ${distTmp}`);
              emit(`var ${nyTmp}: float = ${curY} + sin(${radTmp}) * ${distTmp}`);
              nextX = nxTmp;
              nextY = nyTmp;
            } else if (mv.opcode === 'motion.setXY') {
              nextX = expr(mv.inputs.x);
              nextY = expr(mv.inputs.y);
            } else if (mv.opcode === 'motion.changeX') {
              nextX = `(${curX} + ${expr(mv.inputs.dx)})`;
            } else if (mv.opcode === 'motion.changeY') {
              nextY = `(${curY} + ${expr(mv.inputs.dy)})`;
            } else if (mv.opcode === 'motion.setX') {
              nextX = expr(mv.inputs.x);
            } else if (mv.opcode === 'motion.setY') {
              nextY = expr(mv.inputs.y);
            }
            if (activeSegBatch && directSeg.moves.length === 1) {
              emit(`${activeSegBatch}.append(Vector2(${curX}, ${curY}))`);
              emit(`${activeSegBatch}.append(Vector2(${nextX}, ${nextY}))`);
            } else {
              emit(`pen_draw_segment(${curX}, ${curY}, ${nextX}, ${nextY})`);
            }
            if (directSeg.moves.length > 1) {
              emit(`${curX} = ${nextX}`);
              emit(`${curY} = ${nextY}`);
            }
          }
          if (directSeg.hasStamp || !directSeg.visualDeadAfter) {
            if (directSeg.direction !== null) {
              emit(needsStep ? `set_heading(${stepDirExpr})` : `turn_to(${expr(directSeg.direction)})`);
            }
            if (directSeg.size !== null) emit(`set_sprite_size(${expr(directSeg.size)})`);
            if (directSeg.costume !== null) {
              const hint = costumeHint(directSeg.costume);
              emit(`switch_costume(${expr(directSeg.costume)}${hint === undefined ? '' : ', ' + hint})`);
            }
            if (directSeg.hasStamp) emit('pen_stamp()');
          }
          reuseCache.clear();
          index = directSeg.endIndex;
          continue;
        }
      }
      // Fuse contiguous setXY -> setDirection -> setSize -> switchCostume [-> stamp]
      // into a single Actor.set_pose() call to eliminate 4-5 GDScript method dispatches.
      if (!skipVisualInVariant && !positionFnOverride && !probe && !activeSegBatch && index + 3 < blocks.length &&
          b.opcode === 'motion.setXY' &&
          blocks[index + 1].opcode === 'motion.setDirection' &&
          blocks[index + 2].opcode === 'looks.setSize' &&
          blocks[index + 3].opcode === 'looks.switchCostume') {
        const bXY = b, bDir = blocks[index + 1], bSz = blocks[index + 2], bCos = blocks[index + 3];
        if (!readsPoseState(bXY.inputs, true) &&
            !readsPoseState(bDir.inputs, foldedInitialDir !== null) &&
            !readsPoseState(bSz.inputs, false) &&
            !readsPoseState(bCos.inputs, false)) {
          let stampExpr = 'false';
          let postSize = false;
          let consumed = 4;
          const b4 = blocks[index + 4];
          if (b4?.opcode === 'looks.setSize' &&
              pureInfoOf(bSz.inputs.size) &&
              canonical(b4.inputs.size) === canonical(bSz.inputs.size) &&
              !readsPoseState(b4.inputs, false)) {
            postSize = true;
            consumed = 5;
          }
          const bStamp = blocks[index + consumed];
          if (bStamp?.opcode === 'pen.stamp') {
            stampExpr = 'true';
            consumed += 1;
          } else if (bStamp?.opcode === 'control.if' &&
              !bStamp.inputs.whenFalse?.blocks?.length &&
              bStamp.inputs.whenTrue?.blocks?.length === 1 &&
              bStamp.inputs.whenTrue.blocks[0].opcode === 'pen.stamp' &&
              !readsPoseState(bStamp.inputs.condition, false)) {
            stampExpr = expr(bStamp.inputs.condition);
            consumed += 1;
          }
          const reuseWasActive = reuseActive;
          reuseActive = false;
          const groups = new Map<string, any[]>();
          const collectXY = (n: any): boolean => {
            switch (n?.opcode) {
              case 'constant': case 'var.get': case 'procedures.argument': return true;
              case 'cast.toNumber': return collectXY(n.inputs.target);
              case 'op.sin': case 'op.cos':
              case 'op.add': case 'op.subtract': case 'op.multiply':
                if (!Object.values(n.inputs).every(collectXY)) return false;
                break;
              default: return false;
            }
            const key = JSON.stringify(n);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key)!.push(n);
            return true;
          };
          if (operators.mode !== 'probe' && operators.functionMode !== 'probe' &&
              collectXY(bXY.inputs.x) && collectXY(bXY.inputs.y)) {
            coordinateTemps = new WeakMap();
            for (const nodes of groups.values()) {
              if (nodes.length < 2) continue;
              const value = expr(nodes[0]);
              if (!nodes.every(n => expr(n) === value)) continue;
              if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
                for (const n of nodes) coordinateTemps.set(n, value);
                continue;
              }
              const local = name('move_', nodes[0].opcode.slice(3));
              const isFl = isFloatResult(nodes[0]);
              emit(`var ${local}${isFl ? ': float' : ''} = ${value}`);
              if (isStaticFloat(nodes[0], false)) tempFloat.add(local);
              if (isNonNaNFloat(nodes[0], false)) tempNonNaN.add(local);
              for (const n of nodes) coordinateTemps.set(n, local);
            }
          }
          const xStr = expr(bXY.inputs.x);
          const yStr = expr(bXY.inputs.y);
          coordinateTemps = undefined;
          reuseActive = reuseWasActive;
          const dirStr = expr(bDir.inputs.direction);
          foldedInitialDir = null;
          const szStr = expr(bSz.inputs.size);
          const cosStr = expr(bCos.inputs.costume);
          const hint = costumeHint(bCos.inputs.costume);
          emit(`set_pose(${xStr}, ${yStr}, ${dirStr}, ${szStr}, ${cosStr}, ${hint === undefined ? -1 : hint}, ${stampExpr}${postSize ? ', true' : ''})`);
          if (stampExpr === 'false') {
            lastPoseInfo = { lineIdx: lines.length - 1, indent, sizeCode: szStr, hasPostSize: postSize, hasStamp: false };
          }
          index += consumed - 1;
          continue;
        }
      }
      switch (b.opcode) {
        case 'control.if': {
          // Fuse consecutive mutually-exclusive `if x == k1` / `if x == k2` / ... into if/elif.
          const extractEqConst = (blk: any): { varKey: string; varId: string | null; valKey: string } | null => {
            if (!blk || blk.opcode !== 'control.if' || blk.inputs.whenFalse?.blocks?.length) return null;
            const c = blk.inputs.condition;
            if (!c || c.opcode !== 'op.equals') return null;
            const checkPair = (lhs: any, rhs: any) => {
              if (rhs?.opcode !== 'constant') return null;
              const v = rhs.inputs?.value;
              const numVal = typeof v === 'number' && Number.isFinite(v) ? v
                : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
              const valKey = numVal !== null ? 'n:' + numVal : (typeof v === 'string' ? 's:' + v.toLowerCase() : null);
              if (!valKey) return null;
              if (lhs?.opcode === 'procedures.argument') return { varKey: 'a:' + lhs.inputs.index, varId: null, valKey };
              if (lhs?.opcode === 'var.get' && lhs.inputs?.variable) return { varKey: 'v:' + lhs.inputs.variable.id, varId: String(lhs.inputs.variable.id), valKey };
              return null;
            };
            return checkPair(c.inputs.left, c.inputs.right) || checkPair(c.inputs.right, c.inputs.left);
          };
          const firstEq = !probe && index >= groupedUntil ? extractEqConst(b) : null;
          if (firstEq) {
            const seenVals = new Set<string>([firstEq.valKey]);
            const chain = [b];
            for (let j = index + 1; j < blocks.length; j++) {
              const prevEff = loopEffects(chain[chain.length - 1].inputs.whenTrue.blocks);
              if (firstEq.varId !== null && (prevEff.unsafe || prevEff.unknown || prevEff.written.has(firstEq.varId))) break;
              const nextEq = extractEqConst(blocks[j]);
              if (!nextEq || nextEq.varKey !== firstEq.varKey || seenVals.has(nextEq.valKey)) break;
              seenVals.add(nextEq.valKey);
              chain.push(blocks[j]);
            }
            if (chain.length > 1) {
              const savedFoldDir = foldedInitialDir;
              const savedKnown = new Set(knownFloatVars);
              let commonKnown: Set<string> | null = null;
              liftConts.push({ kind: 'seq', blocks, index: index + chain.length });
              for (let ci = 0; ci < chain.length; ci++) {
                const cb = chain[ci];
                foldedInitialDir = savedFoldDir;
                knownFloatVars.clear();
                for (const k of savedKnown) knownFloatVars.add(k);
                const condCode = readability.formatData ? statementExpr(expr(cb.inputs.condition)) : expr(cb.inputs.condition);
                emit(`${ci === 0 ? 'if' : 'elif'} ${condCode}:`);
                stack(cb.inputs.whenTrue.blocks, depth + 1, true);
                if (commonKnown === null) commonKnown = new Set(knownFloatVars);
                else for (const k of [...commonKnown]) if (!knownFloatVars.has(k)) commonKnown.delete(k);
              }
              knownFloatVars.clear();
              for (const k of savedKnown) if (commonKnown?.has(k)) knownFloatVars.add(k);
              liftConts.pop();
              foldedInitialDir = null;
              const chainBodies = chain.flatMap(cb => cb.inputs.whenTrue.blocks || []);
              const chainEff = loopEffects(chainBodies);
              invalidateReuseForEffects(chainEff);
              invalidateTrigForEffects(chainEff);
              index += chain.length - 1;
              continue;
            }
          }
          if (!probe && a.whenFalse.blocks.length && isPureCondition(a.condition) &&
              blocksStructurallyEqual(a.whenTrue.blocks, a.whenFalse.blocks)) {
            liftConts.push({ kind: 'seq', blocks, index: index + 1 });
            stack(a.whenTrue.blocks, depth, true);
            liftConts.pop();
            const ifEff = loopEffects(a.whenTrue.blocks);
            invalidateReuseForEffects(ifEff);
            invalidateTrigForEffects(ifEff);
            foldedInitialDir = null;
            continue;
          }
          if (index >= groupedUntil && !probe) {
            const tests = [];
            for (let i = index; i < blocks.length; i++) {
              const test = colorTest(blocks[i]);
              if (!test) break;
              tests.push(test);
            }
            if (tests.length > 1) {
              const batch = name('hits_', 'colors');
              emit(`var ${batch} := Collision.touching_colors(self, ${literal(tests.map(test => test.inputs.color.inputs.value))})`);
              tests.forEach((test, i) => colorReads.set(test, `${batch}[${i}]`));
              groupedUntil = index + tests.length;
            }
          }
          emit(`if ${readability.formatData?statementExpr(expr(a.condition)):expr(a.condition)}:`);
          const test = colorTest(b);
          if (test) colorReads.delete(test);
          const savedFoldDir = foldedInitialDir;
          const savedKnown = new Set(knownFloatVars);
          liftConts.push({ kind: 'seq', blocks, index: index + 1 });
          stack(a.whenTrue.blocks, depth + 1, true);
          const afterTrue = new Set(knownFloatVars);
          knownFloatVars.clear();
          for (const k of savedKnown) knownFloatVars.add(k);
          if (a.whenFalse.blocks.length) {
            foldedInitialDir = savedFoldDir;
            emit('else:');
            stack(a.whenFalse.blocks, depth + 1, true);
          }
          const afterFalse = new Set(knownFloatVars);
          knownFloatVars.clear();
          for (const k of afterTrue) if (afterFalse.has(k)) knownFloatVars.add(k);
          liftConts.pop();
          foldedInitialDir = null;
          break;
        }
        case 'control.repeat':
        case 'control.while': {
          const willYield = scheduled ? (!owner.warp || Boolean(a.warpTimer)) : Boolean(b.yields);
          const penWalk = (b.opcode === 'control.repeat' && !skipVisualInVariant && !activeSegBatch && !probe)
            ? matchPenWalkRepeat(a.do.blocks, willYield, liftPlan) : null;
          const posStroke = (!penWalk && b.opcode === 'control.repeat' && !skipVisualInVariant && !activeSegBatch && !probe)
            ? matchPosStrokeRepeat(blocks, index, a.do.blocks, willYield, liftPlan, owner?.variant || null, liftConts) : null;
          if (penWalk || posStroke) {
            const hoists = hoistLoopInvariants(a.do.blocks, willYield);
            const savedTemps = loopTemps;
            loopTemps = new Map(savedTemps);
            for (const hoist of hoists) {
              const temp = name('hoist_', hoist.node.opcode.startsWith('op.') ? hoist.node.opcode.slice(3) : 'value');
              const isFl = isFloatResult(hoist.node);
              const isStr = !isFl && isStaticString(hoist.node);
              emit(`var ${temp}${isFl ? ': float' : isStr ? ': String' : ''} = ${expr(hoist.node)}`);
              if (isStaticFloat(hoist.node, false)) tempFloat.add(temp);
              if (isNonNaNFloat(hoist.node, false)) tempNonNaN.add(temp);
              if (isStr) tempString.add(temp);
              loopTemps.set(hoist.key, temp);
            }
            const n = a.times;
            const direct = profile.literalRepeat && n.opcode === 'constant' &&
              (n.type & ~InputType.NUMBER_WHOLE) === 0 && Number.isSafeInteger(n.inputs.value);
            const countExpr = direct ? String(n.inputs.value) : `int(scratch_round(${expr(n)}))`;
            const nVar = name('walk_n_', 'count');
            const needFuel = Boolean(scheduled && owner.warp && !a.warpTimer);
            emit(`var ${nVar}: int = ${countExpr}`);
            const fuelGuard = needFuel ? ` and _ctx.fuel >= ${nVar}` : '';
            emit(`if not (clock.renderer_semantics and clock.renderer_fencing) and not (pen_comp and pen_comp.pen_is_down)${fuelGuard}:`);
            if (penWalk) {
              emit(`    if ${nVar} > 0:`);
              if (needFuel) emit(`        _ctx.fuel -= ${nVar}`);
              const ptsVar = name('walk_pts_', 'pts');
              const cxVar = name('walk_x_', 'x');
              const cyVar = name('walk_y_', 'y');
              const chVar = name('walk_h_', 'h');
              const piVar = name('walk_i_', 'i');
              emit(`        var ${ptsVar} := PackedVector2Array()`);
              emit(`        ${ptsVar}.resize(${nVar} * ${penWalk.segsPerIter * 2})`);
              emit(`        var ${cxVar}: float = scratch_x`);
              emit(`        var ${cyVar}: float = scratch_y`);
              emit(`        var ${chVar}: float = heading`);
              const stepVars: { dx: string; dy: string; penDown: boolean }[] = [];
              const prevEmit = exprEmit;
              exprEmit = (line) => emit('        ' + line);
              for (let oi = 0; oi < penWalk.ops.length; oi++) {
                const op = penWalk.ops[oi];
                if (op.kind === 'turn') {
                  emit(`        ${chVar} = fposmod(${chVar} + (${literal(op.delta!)}) + 179.0, 360.0) - 179.0`);
                } else {
                  const radV = name('walk_r_', 'rad');
                  const dV = name('walk_d_', 'dist');
                  const dxV = name('walk_dx_', 'dx');
                  const dyV = name('walk_dy_', 'dy');
                  emit(`        var ${radV}: float = deg_to_rad(90.0 - ${chVar})`);
                  emit(`        var ${dV}: float = ${expr(op.distExpr)}`);
                  emit(`        var ${dxV}: float = cos(${radV}) * ${dV}`);
                  emit(`        var ${dyV}: float = sin(${radV}) * ${dV}`);
                  stepVars.push({ dx: dxV, dy: dyV, penDown: Boolean(op.penDown) });
                }
              }
              exprEmit = prevEmit;
              emit(`        var ${piVar}: int = 0`);
              emit(`        for _i${depth} in range(${nVar}):`);
              for (const sv of stepVars) {
                if (sv.penDown) {
                  emit(`            ${ptsVar}[${piVar}] = Vector2(${cxVar}, ${cyVar})`);
                  emit(`            ${cxVar} += ${sv.dx}`);
                  emit(`            ${cyVar} += ${sv.dy}`);
                  emit(`            ${ptsVar}[${piVar} + 1] = Vector2(${cxVar}, ${cyVar})`);
                  emit(`            ${piVar} += 2`);
                } else {
                  emit(`            ${cxVar} += ${sv.dx}`);
                  emit(`            ${cyVar} += ${sv.dy}`);
                }
              }
              emit(`        turn_to(${chVar})`);
              emit(`        set_xy_fast(${cxVar}, ${cyVar})`);
              emit(`        pen_draw_segments(${ptsVar})`);
            } else if (posStroke) {
              emit(`    if ${nVar} > 0:`);
              if (needFuel) emit(`        _ctx.fuel -= ${nVar}`);
              const ptsVar = name('stroke_pts_', 'pts');
              const piVar = name('stroke_i_', 'i');
              const hPrevVar = name('stroke_h_', 'h');
              const hCosVar = name('stroke_hc_', 'hc');
              const hSinVar = name('stroke_hs_', 'hs');
              emit(`        var ${ptsVar} := PackedVector2Array()`);
              emit(`        ${ptsVar}.resize(${nVar} * 2)`);
              emit(`        var ${piVar}: int = 0`);
              emit(`        var ${hPrevVar}: float = NAN`);
              emit(`        var ${hCosVar}: float = 0.0`);
              emit(`        var ${hSinVar}: float = 0.0`);
              const loopEff = loopEffects(a.do.blocks);
              const savedStrokeTrig = activeTrigCache;
              if (!loopEff.unsafe) {
                const posVar = posStroke.posCall.inputs?.variant;
                const cTrig = posVar ? trigCacheByProc.get(posVar) : null;
                if (cTrig) {
                  activeTrigCache = activeTrigCache ? new Map(activeTrigCache) : new Map();
                  for (const [tk, spec] of cTrig) {
                    if (!spec.afterBlock && (spec.kind === 'var' || spec.kind === 'sub90_var') &&
                        spec.variable && !loopEff.written.has(String(spec.variable.id)) &&
                        !activeTrigCache.has(tk)) {
                      emitTrigSpecPrelude(spec, indent + '        ');
                      activeTrigCache.set(tk, spec);
                    }
                  }
                }
              }
              emit(`        for _i${depth} in range(${nVar}):`);
              if (loopEff.unsafe || loopEff.unknown) knownFloatVars.clear();
              else for (const id of loopEff.written) knownFloatVars.delete(id);
              const prevEmit = exprEmit;
              const strokeEmit = (line: string) => emit('            ' + line);
              exprEmit = strokeEmit;
              if (!tryInlineProcCall(posStroke.posCall.inputs, '__pos_dir', depth + 3, strokeEmit, true)) {
                strokeEmit(procCall(posStroke.posCall.inputs, false, '__pos_dir'));
              }
              const radV = name('stroke_r_', 'rad');
              const dV = name('stroke_d_', 'dist');
              const nxV = name('stroke_nx_', 'nx');
              const nyV = name('stroke_ny_', 'ny');
              emit(`            if heading != ${hPrevVar}:`);
              emit(`                ${hPrevVar} = heading`);
              emit(`                var ${radV}: float = deg_to_rad(90.0 - heading)`);
              emit(`                ${hCosVar} = cos(${radV})`);
              emit(`                ${hSinVar} = sin(${radV})`);
              emit(`            var ${dV}: float = ${expr(posStroke.stepExpr)}`);
              emit(`            var ${nxV}: float = scratch_x + ${hCosVar} * ${dV}`);
              emit(`            var ${nyV}: float = scratch_y + ${hSinVar} * ${dV}`);
              if (posStroke.penCond) {
                const condExpr = expr(posStroke.penCond);
                const condTest = posStroke.drawWhenTrue ? condExpr : `not (${condExpr})`;
                emit(`            if ${condTest}:`);
                emit(`                ${ptsVar}[${piVar}] = Vector2(scratch_x, scratch_y)`);
                emit(`                ${ptsVar}[${piVar} + 1] = Vector2(${nxV}, ${nyV})`);
                emit(`                ${piVar} += 2`);
              } else {
                emit(`            ${ptsVar}[${piVar}] = Vector2(scratch_x, scratch_y)`);
                emit(`            ${ptsVar}[${piVar} + 1] = Vector2(${nxV}, ${nyV})`);
                emit(`            ${piVar} += 2`);
              }
              emit(`            scratch_x = ${nxV}`);
              emit(`            scratch_y = ${nyV}`);
              exprEmit = prevEmit;
              if (posStroke.trailingBlocks.length) {
                stack(posStroke.trailingBlocks, depth + 3);
              }
              activeTrigCache = savedStrokeTrig;
              emit(`        if ${piVar} < ${ptsVar}.size():`);
              emit(`            ${ptsVar}.resize(${piVar})`);
              emit(`        if ${piVar} >= 2:`);
              emit(`            pen_draw_segments(${ptsVar})`);
              emit(`        if visible and clock:`);
              emit(`            clock.mark_redraw()`);
            }
            emit('else:');
            emit(`    for _i${depth} in range(${nVar}):`);
            if (needFuel) {
              emit('        _ctx.fuel -= 1');
              emit('        if _ctx.fuel < 0:');
              emit('            clock.exhaust_fuel(_ctx)');
              emit('            ' + finish());
            }
            const loopEff = loopEffects(a.do.blocks);
            if (willYield || loopEff.unsafe || loopEff.unknown) knownFloatVars.clear();
            else for (const id of loopEff.written) knownFloatVars.delete(id);
            liftConts.push({ kind: 'loop', blocks, index: index + 1, loopBody: a.do.blocks });
            stack(a.do.blocks, depth + 2);
            liftConts.pop();
            if (willYield || loopEff.unsafe || loopEff.unknown) knownFloatVars.clear();
            else for (const id of loopEff.written) knownFloatVars.delete(id);
            loopTemps = savedTemps;
            break;
          }
          const loopBatch = (b.opcode === 'control.repeat' && !skipVisualInVariant && !activeSegBatch)
            ? matchLoopSegmentBatch(a.do.blocks, willYield, liftPlan) : null;
          let batchVar: string | null = null;
          if (loopBatch) {
            batchVar = name('seg_batch_', 'pts');
            emit(`var ${batchVar} := PackedVector2Array()`);
          }
          const loopEff = loopEffects(a.do.blocks);
          const savedHoistedLists = hoistedLists;
          hoistedLists = new Map();
          if (!willYield && !loopEff.unsafe) {
            for (const [lid, entry] of savedHoistedLists) {
              const resized = loopEff.listsResizedByCall.has(lid);
              hoistedLists.set(lid, { arrVar: entry.arrVar, lenVar: resized ? null : entry.lenVar, sizeVar: resized ? null : entry.sizeVar });
            }
            const usedLists = new Map<string, any>();
            const seenListProcs = new Set<string>();
            const scanListRefs = (node: any, cDepth: number) => {
              if (!node || typeof node !== 'object') return;
              if (Array.isArray(node)) { for (const c of node) scanListRefs(c, cDepth); return; }
              const op = node.opcode;
              if (op === 'list.get' || op === 'list.length' || op === 'list.replace') {
                const lv = node.inputs?.list;
                if (lv && lv.id != null && !usedLists.has(String(lv.id))) usedLists.set(String(lv.id), lv);
              } else if (op === 'procedures.call' && cDepth < MAX_INLINE_DEPTH) {
                const v = node.inputs?.variant;
                const cp = v ? procs.get(v) : null;
                if (cp && !seenListProcs.has(v) && canInlineProc(cp, '')) {
                  seenListProcs.add(v);
                  scanListRefs(cp.body, cDepth + 1);
                }
              }
              if (node.inputs) {
                for (const [k, child] of Object.entries(node.inputs)) {
                  if (k !== 'variable' && k !== 'list') scanListRefs(child, cDepth);
                }
              }
            };
            if (b.opcode === 'control.while') scanListRefs(a.condition, 0);
            scanListRefs(a.do.blocks, 0);
            for (const [lid, lv] of usedLists) {
              const existing = hoistedLists.get(lid);
              let arrVar = existing?.arrVar;
              let lenVar = existing?.lenVar ?? null;
              let sizeVar = existing?.sizeVar ?? null;
              if (!arrVar) {
                arrVar = name('_la_', 'list');
                emit(`var ${arrVar}: Array = ${ref(lv)}`);
              }
              if (!lenVar && !loopEff.listsResizedByCall.has(lid)) {
                sizeVar = name('_ls_', 'size');
                emit(`var ${sizeVar}: int = ${arrVar}.size()`);
                lenVar = name('_ln_', 'len');
                emit(`var ${lenVar}: float = float(${sizeVar}) + 1.0`);
              }
              hoistedLists.set(lid, { arrVar, lenVar, sizeVar });
            }
          }
            const hoists = hoistLoopInvariants(a.do.blocks, willYield);
            const savedTemps = loopTemps;
            loopTemps = new Map(savedTemps);
            for (const hoist of hoists) {
              const temp = name('hoist_', hoist.node.opcode.startsWith('op.') ? hoist.node.opcode.slice(3) : 'value');
              const isFl = isFloatResult(hoist.node);
              const isStr = !isFl && isStaticString(hoist.node);
              emit(`var ${temp}${isFl ? ': float' : isStr ? ': String' : ''} = ${expr(hoist.node)}`);
              if (isStaticFloat(hoist.node, false)) tempFloat.add(temp);
              if (isNonNaNFloat(hoist.node, false)) tempNonNaN.add(temp);
              if (isStr) tempString.add(temp);
              loopTemps.set(hoist.key, temp);
            }
          // Hoist loop-invariant variable trig syncs needed by inlineable callees inside the loop.
          if (!willYield && !loopEff.unsafe) {
            const seenVariants = new Set<string>();
            const collectLoopCalleeTrig = (blks: any[], cDepth: number) => {
              if (cDepth > MAX_INLINE_DEPTH) return;
              for (const blk of blks || []) {
                if (blk.opcode === 'procedures.call') {
                  const v = blk.inputs?.variant;
                  const cp = v ? procs.get(v) : null;
                  if (cp && !seenVariants.has(v) && canInlineProc(cp, '')) {
                    seenVariants.add(v);
                    const cTrig = trigCacheByProc.get(v);
                    if (cTrig) {
                      for (const [tk, spec] of cTrig) {
                        if (!spec.afterBlock && (spec.kind === 'var' || spec.kind === 'sub90_var') &&
                            spec.variable && !loopEff.written.has(String(spec.variable.id))) {
                          if (!activeTrigCache) activeTrigCache = new Map();
                          if (!activeTrigCache.has(tk)) {
                            emitTrigSpecPrelude(spec, indent);
                            activeTrigCache.set(tk, spec);
                          }
                        }
                      }
                    }
                    collectLoopCalleeTrig(cp.body, cDepth + 1);
                  }
                } else if (blk.opcode === 'control.if') {
                  collectLoopCalleeTrig(blk.inputs?.whenTrue?.blocks, cDepth);
                  collectLoopCalleeTrig(blk.inputs?.whenFalse?.blocks, cDepth);
                }
              }
            };
            collectLoopCalleeTrig(a.do.blocks, 0);
          }
          const bodyUsesCtxOrStop = (blks: any[]): boolean => {
            const checkNode = (node: any): boolean => {
              if (!node || typeof node !== 'object') return false;
              if (Array.isArray(node)) return node.some(checkNode);
              if (node.opcode === 'procedures.call') {
                const cp = procs.get(node.inputs?.variant);
                if (!cp || cp.yields || context(node.inputs.variant)) return true;
              }
              return Object.values(node).some(checkNode);
            };
            for (const blk of blks || []) {
              const bop = blk.opcode;
              if (bop === 'control.while' || bop === 'control.for' || bop === 'control.repeat' ||
                  bop === 'control.wait' || bop === 'control.waitUntil' ||
                  bop === 'control.stopScript' || bop === 'control.stopAll' ||
                  bop === 'control.stopOther' || bop === 'control.deleteClone' ||
                  bop === 'events.broadcastAndWait' || bop === 'sensing.askAndWait' ||
                  bop === 'sound.playAndWait') return true;
              if (bop === 'procedures.call') {
                const cp = procs.get(blk.inputs?.variant);
                if (!cp || cp.yields || context(blk.inputs.variant)) return true;
              }
              if (bop === 'control.if') {
                if (checkNode(blk.inputs?.condition)) return true;
                if (bodyUsesCtxOrStop(blk.inputs?.whenTrue?.blocks)) return true;
                if (bodyUsesCtxOrStop(blk.inputs?.whenFalse?.blocks)) return true;
                continue;
              }
              if (checkNode(blk.inputs)) return true;
            }
            return false;
          };
          const hoistRepeatFuel = b.opcode === 'control.repeat' && scheduled && owner.warp &&
            !a.warpTimer && !willYield && !bodyUsesCtxOrStop(a.do.blocks);
          let fuelTotalVar: string | null = null;
          let fuelCapVar: string | null = null;
          if (b.opcode === 'control.repeat') {
            const n = a.times;
            const direct = profile.literalRepeat && n.opcode === 'constant' &&
              (n.type & ~InputType.NUMBER_WHOLE) === 0 && Number.isSafeInteger(n.inputs.value);
            const count = direct ? String(n.inputs.value) : `int(scratch_round(${expr(n)}))`;
            if (hoistRepeatFuel) {
              fuelTotalVar = name('_rn_', String(depth));
              fuelCapVar = name('_rf_', String(depth));
              emit(`var ${fuelTotalVar}: int = ${count}`);
              emit(`var ${fuelCapVar}: int = ${fuelTotalVar}`);
              emit(`if ${fuelCapVar} > _ctx.fuel: ${fuelCapVar} = _ctx.fuel`);
              emit(`if ${fuelCapVar} > 0: _ctx.fuel -= ${fuelCapVar}`);
              emit(`for _i${depth} in range(${fuelCapVar}):`);
            } else {
              emit(`for _i${depth} in range(${count}):`);
            }
          } else {
            if (!scheduled && (!b.yields || a.warpTimer))
              error(b.opcode, 'Unbounded warp loop needs a scheduler budget');
            const prevReuse = reuseActive;
            reuseActive = false;
            if (containsReporter(a.condition)) {
              emit('while true:');
              exprEmit = s => emit('    '+s);
              const condition=expr(a.condition);
              exprEmit(`if not (${condition}): break`);
              exprEmit=emit;
            } else emit(`while ${readability.formatData?statementExpr(expr(a.condition)):expr(a.condition)}:`);
            reuseActive = prevReuse;
          }
          if (scheduled && owner.warp && !a.warpTimer && !hoistRepeatFuel) {
            emit('    _ctx.fuel -= 1');
            emit('    if _ctx.fuel < 0:');
            emit('        clock.exhaust_fuel(_ctx)');
            emit('        ' + finish());
          }
          if (willYield || loopEff.unsafe || loopEff.unknown) knownFloatVars.clear();
          else for (const id of loopEff.written) knownFloatVars.delete(id);
          const savedSegBatch = activeSegBatch;
          if (batchVar) activeSegBatch = batchVar;
          liftConts.push({ kind: 'loop', blocks, index: index + 1, loopBody: a.do.blocks });
          stack(a.do.blocks, depth + 1);
          liftConts.pop();
          if (willYield || loopEff.unsafe || loopEff.unknown) knownFloatVars.clear();
          else for (const id of loopEff.written) knownFloatVars.delete(id);
          activeSegBatch = savedSegBatch;
          if (scheduled && owner.warp && a.warpTimer) {
            emit('    if clock.warp_stuck():');
            emit('        '+yieldCode);
            emit('        if _ctx.stopped: '+finish());
          } else if (scheduled ? !owner.warp : b.yields) {
            emit('    '+yieldCode);
            if (scheduled) emit('    if _ctx.stopped: '+finish());
          }
          if (hoistRepeatFuel) {
            emit(`if ${fuelTotalVar} > ${fuelCapVar}:`);
            emit('    _ctx.fuel = -1');
            emit('    clock.exhaust_fuel(_ctx)');
            emit('    ' + finish());
          }
          if (batchVar) emit(`pen_draw_segments(${batchVar})`);
            hoistedLists = savedHoistedLists;
            loopTemps = savedTemps;
          break;
        }
        case 'control.for': {
            const savedHoistedListsFor = hoistedLists;
            hoistedLists = new Map();
            const hoists = hoistLoopInvariants(a.do.blocks, Boolean(b.yields));
            const savedTemps = loopTemps;
            loopTemps = new Map(savedTemps);
            for (const hoist of hoists) {
              const temp = name('hoist_', hoist.node.opcode.startsWith('op.') ? hoist.node.opcode.slice(3) : 'value');
              const isFl = isFloatResult(hoist.node);
              const isStr = !isFl && isStaticString(hoist.node);
              emit(`var ${temp}${isFl ? ': float' : isStr ? ': String' : ''} = ${expr(hoist.node)}`);
              if (isStaticFloat(hoist.node, false)) tempFloat.add(temp);
              if (isNonNaNFloat(hoist.node, false)) tempNonNaN.add(temp);
              if (isStr) tempString.add(temp);
              loopTemps.set(hoist.key, temp);
            }
          const loop = name('loop_', 'index');
          emit(`var ${loop} := 0`);
          const prevReuseFor = reuseActive;
          reuseActive = false;
          if (containsReporter(a.count)) {
            emit('while true:');
            exprEmit=s=>emit('    '+s);
            const limit=expr(a.count);
            exprEmit(`if not (${loop} < ${limit}): break`);
            exprEmit=emit;
          } else emit(`while ${loop} < ${expr(a.count)}:`);
          reuseActive = prevReuseFor;
          emit(`    ${loop} += 1`);
          emit(`    ${ref(a.variable)} = float(${loop})`);
          if (!b.yields) {
            emit('    _ctx.fuel -= 1');
            emit('    if _ctx.fuel < 0:');
            emit('        clock.exhaust_fuel(_ctx)');
            emit('        ' + finish());
          }
          knownFloatVars.clear();
          stack(a.do.blocks,depth+1);
          knownFloatVars.clear();
          if (b.yields) { emit('    '+yieldCode); emit('    if _ctx.stopped: '+finish()); }
            hoistedLists = savedHoistedListsFor;
            loopTemps = savedTemps;
          break;
        }
        case 'control.wait':
          emit(scheduled ? `await clock.wait_thread_seconds(_ctx, ${expr(a.seconds)}, ${owner.warp})` : `await clock.wait_seconds(${expr(a.seconds)})`);
          if (scheduled) emit('if _ctx.stopped: '+finish());
          knownFloatVars.clear();
          break;
        case 'control.waitUntil': {
          const prevReuseWait = reuseActive;
          reuseActive = false;
          if (containsReporter(a.condition)) {
            emit('while true:');
            exprEmit=s=>emit('    '+s);
            const condition=expr(a.condition);
            exprEmit(`if ${condition}: break`);
            exprEmit=emit;
          } else if(readability.collapseCasts && a.condition.opcode==='op.not')emit(`while ${expr(a.condition.inputs.operand)}:`);
          else emit(`while not (${expr(a.condition)}):`);
          reuseActive = prevReuseWait;
          emit('    '+yieldCode);
          if (scheduled) emit('    if _ctx.stopped: '+finish());
          knownFloatVars.clear();
          break;
        }
        case 'control.stopScript':
          // TurboWarp stop-this-script normally returns from a custom
          // command (not its calling script). At a hat it retires the thread.
          emit(finish());
          break;
        case 'control.stopAll':
          emit('clock.stop_all(_ctx)');
          emit(finish());
          break;
        case 'control.stopOthers':
          emit('clock.stop_others(self, _ctx)');
          break;
        case 'event.broadcast':
        case 'event.broadcastAndWait': {
          const wait=b.opcode==='event.broadcastAndWait';
          let n=a.broadcast;
          if(n.opcode==='cast.toString')n=n.inputs.target;
          const signal=n.opcode==='constant'&&typeof n.inputs.value==='string'?broadcasts?.get(n.inputs.value.toLowerCase()):null;
          if(signal){
            if(wait){
              const jobs=name('jobs_',signal);
              emit(`var ${jobs}: Array = []`);
              emit(`clock.events.${signal}.emit(${jobs})`);
              emit(`await clock.wait_threads(_ctx, ${jobs})`);
            }else emit(`clock.events.${signal}.emit(clock._discard_jobs)`);
          }else{
            const sender=broadcasts?'clock.events.send':'clock.broadcast_message';
            const call=`${sender}(${expr(a.broadcast)})`;
            emit(wait?`await clock.wait_threads(_ctx, ${call})`:call);
          }
          if(wait) { emit('if _ctx.stopped: '+finish()); knownFloatVars.clear(); }
          break;
        }
        case 'control.createClone':
          emit(`clock.create_clone(self,${expr(a.target)})`);
          break;
        case 'control.deleteClone':
          emit('if is_clone:');
          emit('    clock.remove_clone(self, _ctx)');
          emit('    '+finish());
          break;
        case 'procedures.call':
          if (!tryInlineProcCall(a, '', depth, emit)) {
            emit(procCall(a,false));
            if(context(a.variant)) emit('if _ctx.stopped: '+finish());
            invalidateKnownForCall(a.variant);
          }
          break;
        case 'procedures.return':
          if(owner.variant) emit('return '+expr(a.value));
          else emit(finish());
          break;
        case 'noop':
          emit('pass');
          break;
        case 'var.show': case 'var.hide':
        case 'list.show': case 'list.hide':
          emit(`clock.set_monitor_visibility(${literal((a.variable || a.list).id)}, ${b.opcode.endsWith('.show')})`);
          break;
        case 'control.counterClear':
          emit('clock.counter = 0');
          break;
        case 'control.counterIncr':
          emit('clock.counter += 1');
          break;
        case 'var.set': {
          const value=a.value;
          const left=value.inputs?.left;
          const read=left?.opcode==='cast.toNumber'?left.inputs.target:left;
          const sign={'op.add':'+','op.subtract':'-','op.multiply':'*','op.divide':'/'}[value.opcode];
          const selfRead=sign && read?.opcode==='var.get' && read.inputs.variable.id===a.variable.id && read.inputs.variable.scope===a.variable.scope && !containsReporter(value.inputs.right);
          const directTrial=operators.mode==='trial'&&operatorMap&&operators.proven.has(operatorMap.nodes.get(value));
          const coercedInt = (readability.typedState && types?.numeric(t, a.variable) && value.opcode === 'constant')
            ? canonicalIntString(value.inputs.value) : null;
          let assignsFiniteFloat = false;
          if(coercedInt !== null) {
            emit(`${ref(a.variable)} = ${literal(coercedInt)}`);
            assignsFiniteFloat = true;
          } else if(selfRead && directTrial && types?.stable(t,a.variable) && !containsReporter(value)) {
            explainReviewed(operatorMap.nodes.get(value));
            const right=value.inputs.right;
            emit(`${ref(a.variable)} ${sign}= ${statementExpr(expr(right))}`);
            assignsFiniteFloat = true;
          } else if(operators.mode!=='probe' && readability.collapseCasts && selfRead && types?.stable(t,a.variable) && isStaticFloat(value.inputs.right)) {
            emit(`${ref(a.variable)} ${sign}= ${statementExpr(expr(value.inputs.right))}`);
            assignsFiniteFloat = true;
          } else {
            assignsFiniteFloat = isStaticFloat(value, false);
            const generated=expr(value);
            emit(`${ref(a.variable)} = ${readability.formatData?statementExpr(generated):generated}`);
          }
          if (a.variable.scope !== 'stage') {
            if (assignsFiniteFloat) knownFloatVars.add(String(a.variable.id));
            else knownFloatVars.delete(String(a.variable.id));
          }
          break;
        }
        case 'list.add': {
          const arr = listArrExpr(a.list);
          emit(`${arr}.append(${expr(a.item)})`);
          const h = hoistedLists.get(String(a.list.id));
          if (h?.sizeVar) emit(`${h.sizeVar} = ${arr}.size()`);
          if (h?.lenVar) emit(`${h.lenVar} = float(${h.sizeVar ?? `${arr}.size()`}) + 1.0`);
          break;
        }
        case 'list.deleteAll': {
          const arr = listArrExpr(a.list);
          emit(`${arr}.clear()`);
          const h = hoistedLists.get(String(a.list.id));
          if (h?.sizeVar) emit(`${h.sizeVar} = 0`);
          if (h?.lenVar) emit(`${h.lenVar} = 1.0`);
          break;
        }
        case 'list.delete': {
          const arr = listArrExpr(a.list);
          emit(`list_delete(${arr}, ${expr(a.index)})`);
          const h = hoistedLists.get(String(a.list.id));
          if (h?.sizeVar) emit(`${h.sizeVar} = ${arr}.size()`);
          if (h?.lenVar) emit(`${h.lenVar} = float(${h.sizeVar ?? `${arr}.size()`}) + 1.0`);
          break;
        }
        case 'list.instert': {
          const arr = listArrExpr(a.list);
          emit(`list_insert(${arr}, ${expr(a.index)}, ${expr(a.item)})`);
          const h = hoistedLists.get(String(a.list.id));
          if (h?.sizeVar) emit(`${h.sizeVar} = ${arr}.size()`);
          if (h?.lenVar) emit(`${h.lenVar} = float(${h.sizeVar ?? `${arr}.size()`}) + 1.0`);
          break;
        }
        case 'list.replace':
          if (readability.collapseCasts && isStaticFloat(a.index, true) && !containsReporter(b)) {
            const arr = listArrExpr(a.list);
            const h = hoistedLists.get(String(a.list.id));
            const kc = constFiniteNum(a.index);
            const valStr = expr(a.item);
            if (kc !== null && Number.isInteger(kc) && kc >= 1 && kc < 2147483647) {
              if (h?.lenVar) emit(`if ${kc}.0 < ${h.lenVar}: ${arr}[${kc - 1}] = ${valStr}`);
              else emit(`if ${arr}.size() >= ${kc}: ${arr}[${kc - 1}] = ${valStr}`);
            } else {
              const lb = resolveListBase(a.list, a.index);
              if (lb) {
                emit(`if ${lb.entry.okVar}: ${arr}[${formatListBaseIdx(lb.entry.biVar, lb.offset)}] = ${valStr}`);
                emit(`else: list_replace(${arr}, ${formatListBaseFb(lb.entry.baseExpr, lb.offset)}, ${valStr})`);
              } else {
                const idxRaw = expr(a.index);
                const idxVar = /^[A-Za-z_][A-Za-z0-9_]*$/.test(idxRaw) ? idxRaw : freeze(idxRaw, 'float');
                const lenExpr = h?.lenVar ?? `float(${arr}.size()) + 1.0`;
                emit(`if ${idxVar} >= 1.0 and ${idxVar} < ${lenExpr}: ${arr}[floori(${idxVar}) - 1] = ${valStr}`);
              }
            }
          } else {
            emit(`list_replace(${listArrExpr(a.list)}, ${expr(a.index)}, ${expr(a.item)})`);
          }
          break;
        case 'motion.changeX':
          emit(`set_x(scratch_x + ${expr(a.dx)})`);
          break;
        case 'motion.changeY':
          emit(`set_y(scratch_y + ${expr(a.dy)})`);
          break;
        case 'motion.setXY':
        case 'motion.setX':
        case 'motion.setY':
          if (a.x && a.y) emitPosition(a.x, a.y, emit);
          else if (a.x) emit(`set_x(${expr(a.x)})`);
          else emit(`set_y(${expr(a.y)})`);
          break;
        case 'motion.step':
          emit(`move_steps(${expr(a.steps)})`);
          break;
        case 'motion.setDirection':
          emit(`turn_to(${expr(a.direction)})`);
          foldedInitialDir = null;
          break;
        case 'motion.ifOnEdgeBounce':
          emit('bounce_at_edge()');
          break;
        case 'looks.forwardLayers':
        case 'looks.backwardLayers':
          emit(`clock.move_layers(self, ${b.opcode==='looks.backwardLayers'?'-':''}${expr(a.layers)})`);
          break;
        case 'looks.switchBackdrop':
          emit(`clock.switch_backdrop(${expr(a.backdrop)})`);
          break;
        case 'looks.nextBackdrop':
          emit('clock.switch_backdrop("next backdrop")');
          break;
        case 'looks.goToFront':
        case 'looks.goToBack':
          emit(`clock.move_layer(self, ${b.opcode === 'looks.goToFront'})`);
          break;
        case 'compat': {
          // Explicitly lower selected TW compatibility nodes; never execute JS.
          const inputs = a.inputs;
          if (a.opcode === 'motion_goto') emit(`go_to_target(${expr(inputs.TO)})`);
          else if (a.opcode === 'motion_pointtowards')
            emit(`point_towards(${expr(inputs.TOWARDS)})`);
          else if (a.opcode === 'motion_glidesecstoxy' || a.opcode === 'motion_glideto') {
            const destination = a.opcode === 'motion_glideto' ? `target_position(${expr(inputs.TO)})` : `Vector2(number(${expr(inputs.X)}), number(${expr(inputs.Y)}))`;
            emit(`await clock.glide_thread(_ctx, number(${expr(inputs.SECS)}), ${destination})`);
            emit('if _ctx.stopped: '+finish());
          }
          else if (['motion_scroll_right','motion_scroll_up','motion_align_scene','looks_setstretchto','looks_changestretchby','looks_hideallsprites'].includes(a.opcode)) {
            // These specific obsolete primitives are no-ops in the pinned VM;
            // their inputs are still evaluated for side effects.
            for(const item of Object.values(inputs)) freeze(expr(item));
            emit('pass');
          }
          else if (a.opcode === 'sound_stopallsounds') emit('clock.stop_all_audio()');
          else if (a.opcode === 'sound_cleareffects') emit('clear_sound_effects()');
          else if (a.opcode === 'sound_seteffectto' || a.opcode === 'sound_changeeffectby') {
            const sv = isNonNaNFloat(inputs.VALUE, true) ? expr(inputs.VALUE) : `number(${expr(inputs.VALUE)})`;
            emit(`set_sound_effect(${literal(a.fields.EFFECT.toLowerCase())}, ${sv}, ${a.opcode === 'sound_changeeffectby'})`);
            emit('if clock.misc_limits:');
            emit('    await clock.wait_thread_seconds(_ctx, 0.0, false)');
            emit('    if _ctx.stopped: '+finish());
            emit('else: clock.mark_redraw(true)');
          }
          else if (a.opcode === 'sound_setvolumeto' || a.opcode === 'sound_changevolumeby') {
            const sv = isNonNaNFloat(inputs.VOLUME, true) ? expr(inputs.VOLUME) : `number(${expr(inputs.VOLUME)})`;
            emit(`set_sound_volume(${sv}, ${a.opcode === 'sound_changevolumeby'})`);
            emit('if clock.misc_limits:');
            emit('    await clock.wait_thread_seconds(_ctx, 0.0, false)');
            emit('    if _ctx.stopped: '+finish());
            emit('else: clock.mark_redraw(true)');
          }
          else if (a.opcode === 'looks_sayforsecs' || a.opcode === 'looks_thinkforsecs') {
            const token = name('bubble_', 'usage');
            const kind = a.opcode === 'looks_thinkforsecs' ? 'think' : 'say';
            const secs = isNonNaNFloat(inputs.SECS, true) ? expr(inputs.SECS) : `number(${expr(inputs.SECS)})`;
            emit(`var ${token} := say_message(${expr(inputs.MESSAGE)}, ${literal(kind)})`);
            emit(`await clock.wait_thread_seconds(_ctx, ${secs}, false)`);
            emit('if _ctx.stopped: '+finish());
            emit(`clear_speech(${token})`);
          }
          else if (a.opcode === 'sensing_askandwait') {
            emit(`await clock.ask_thread(_ctx, text_of(${expr(inputs.QUESTION)}))`);
            emit('if _ctx.stopped: '+finish());
          }
          else if (a.opcode === 'looks_switchbackdroptoandwait') {
            if (scheduled) {
              emit(`await clock.wait_threads(_ctx, clock.switch_backdrop(${expr(inputs.BACKDROP)}))`);
              emit('if _ctx.stopped: '+finish());
            } else error(a.opcode);
          }
          else if (a.opcode === 'sound_play' || a.opcode === 'sound_playuntildone') {
            const wait = a.opcode === 'sound_playuntildone';
            emit(`${wait ? 'await ' : ''}play_sound(${expr(inputs.SOUND_MENU)}, ${wait}${scheduled?', _ctx':''})`);
            if (scheduled && wait) emit('if _ctx.stopped: '+finish());
          }
          else error(a.opcode, 'Unsupported TW compatibility operation');
          knownFloatVars.clear();
          break;
        }
        case 'motion.setRotationStyle':
          emit(`set_style(${literal(a.style)})`);
          break;
        case 'timer.reset':
          emit('clock.timer_start = clock.frame');
          break;
        case 'looks.setEffect':
        case 'looks.changeEffect':
          if (b.opcode === 'looks.setEffect' && a.effect === 'brightness') {
            emit(`set_brightness(${expr(a.value)})`);
          } else if (b.opcode === 'looks.setEffect' && a.effect === 'color') {
            emit(`set_color_effect(${expr(a.value)})`);
          } else if (b.opcode === 'looks.setEffect' && a.effect === 'ghost') {
            emit(`set_ghost(${expr(a.value)})`);
          } else {
            emit(
              `set_effect(${literal(a.effect)}, ${expr(a.value)}, ${b.opcode === 'looks.changeEffect'})`,
            );
          }
          break;
        case 'looks.clearEffects':
          emit('clear_effects()');
          break;
        case 'pen.clear':
          emit('pen_clear()');
          break;
        case 'pen.down':
          emit('pen_down()');
          break;
        case 'pen.up':
          emit('pen_up()');
          break;
        case 'pen.setSize':
        case 'pen.changeSize':
          emit(`pen_size(${expr(a.size)}, ${b.opcode === 'pen.changeSize'})`);
          break;
        case 'pen.setColor': {
          const rawHex = a.color?.opcode === 'constant' && typeof a.color.inputs?.value === 'string'
            ? a.color.inputs.value : null;
          const m6 = rawHex ? /^#([0-9a-fA-F]{6})$/.exec(rawHex) : null;
          const m3 = rawHex && !m6 ? /^#([0-9a-fA-F]{3})$/.exec(rawHex) : null;
          if (m6 || m3) {
            const h = m6 ? m6[1] : m3![1][0] + m3![1][0] + m3![1][1] + m3![1][1] + m3![1][2] + m3![1][2];
            const n = parseInt(h, 16);
            const r8 = (n >> 16) & 255;
            const g8 = (n >> 8) & 255;
            const b8 = n & 255;
            emit(`pen_color_const(Color(${literal(r8 / 255)}, ${literal(g8 / 255)}, ${literal(b8 / 255)}, 1.0), ${literal(rawHex)}, ${r8}, ${g8}, ${b8})`);
          } else {
            emit(`pen_color(${expr(a.color)})`);
          }
          break;
        }
        case 'pen.setParam':
        case 'pen.changeParam':
          emit(`pen_param(${expr(a.param)}, ${expr(a.value)}, ${b.opcode === 'pen.changeParam'})`);
          break;
        case 'pen.legacyChangeHue':
        case 'pen_setPenHueToNumber':
          emit(`pen_legacy(${expr(a.hue)}, true, ${b.opcode === 'pen.legacyChangeHue'})`);
          break;
        case 'pen.legacyChangeShade':
        case 'pen.legacySetShade':
          emit(`pen_legacy(${expr(a.shade)}, false, ${b.opcode === 'pen.legacyChangeShade'})`);
          break;
        case 'pen.stamp':
          emit('pen_stamp()');
          break;
        case 'looks.say': case 'looks.think':
          emit('say_message(' + expr(a.message) + ', ' + literal(b.opcode.slice(6)) + ')');
          break;
        case 'looks.show':
        case 'looks.hide': {
          // Dead-store elimination: if the immediately following statement is
          // an if/else whose branches unconditionally overwrite visibility
          // before any visibility-observing op, this toggle is dead.
          const isVisPureExpr = (node: any): boolean => {
            if (!node || typeof node !== 'object') return true;
            if (Array.isArray(node)) return node.every(isVisPureExpr);
            if (node.opcode === 'sensing.touching' || node.opcode === 'sensing.touchingColor' ||
                node.opcode === 'sensing.colorTouchingColor' || node.opcode === 'procedures.call') return false;
            return Object.values(node).every(isVisPureExpr);
          };
          const overwritesVis = (blkList: any[]): boolean => {
            if (!blkList || !blkList.length) return false;
            const first = blkList[0];
            if (first.opcode === 'looks.show' || first.opcode === 'looks.hide') return true;
            if (first.opcode === 'control.if' && isVisPureExpr(first.inputs?.condition)) {
              return overwritesVis(first.inputs.whenTrue?.blocks) && overwritesVis(first.inputs.whenFalse?.blocks);
            }
            return false;
          };
          const nxt = blocks[index + 1];
          if (nxt?.opcode === 'control.if' && isVisPureExpr(nxt.inputs?.condition) &&
              overwritesVis(nxt.inputs.whenTrue?.blocks) && overwritesVis(nxt.inputs.whenFalse?.blocks)) {
            break;
          }
          emit(b.opcode === 'looks.show' ? 'set_sprite_visible(true)' : 'set_sprite_visible(false)');
          break;
        }
        case 'looks.setSize':
          emit(`set_sprite_size(${expr(a.size)})`);
          break;
        case 'looks.changeSize':
          emit(`set_sprite_size(size_percent+${expr(a.size)})`);
          break;
        case 'looks.nextCostume':
          emit('next_costume()');
          break;
        case 'looks.switchCostume': {
          const hint = costumeHint(a.costume);
          emit(`switch_costume(${expr(a.costume)}${hint === undefined ? '' : ', ' + hint})`);
          break;
        }
          default:
            error(a.opcode || b.opcode);
        }
        if (b.opcode === 'var.set' || b.opcode === 'var.change') {
          const id = String(b.inputs.variable.id);
          for (const [key, entry] of reuseCache)
            if (entry.deps.has(id)) reuseCache.delete(key);
          for (const [key, entry] of listBaseCache)
            if (entry.deps.has(id)) listBaseCache.delete(key);
          invalidateTrigForVar(id);
        } else if (LIST_MUTATORS.has(b.opcode)) {
          const id = String(b.inputs.list.id);
          const wOff = b.opcode === 'list.replace' ? parseListOffset(b.inputs.index) : null;
          for (const [key, entry] of reuseCache) {
            if (!entry.lists.has(id)) continue;
            if (wOff && entry.listAccess && entry.listAccess.listId === id &&
                entry.listAccess.baseKey === wOff.baseKey &&
                Math.abs(entry.listAccess.offset - wOff.offset) >= 1) {
              continue;
            }
            reuseCache.delete(key);
          }
          if (LIST_RESIZERS.has(b.opcode)) {
            for (const [key, entry] of listBaseCache)
              if (entry.listId === id) listBaseCache.delete(key);
          }
        } else if (b.opcode === 'procedures.call') {
          invalidateReuseForCall(a.variant);
          invalidateTrigForEffects(procEffects.get(a.variant));
        } else if (b.opcode === 'control.if') {
          const ifEff = loopEffects([...(a.whenTrue?.blocks || []), ...(a.whenFalse?.blocks || [])]);
          invalidateReuseForEffects(ifEff);
          invalidateTrigForEffects(ifEff);
        } else if ((b.opcode === 'control.repeat' || b.opcode === 'control.while' || b.opcode === 'control.for') &&
                   !(scheduled ? !owner.warp : b.yields) && !a.warpTimer) {
          const lEff = loopEffects(a.do?.blocks);
          if (b.opcode === 'control.for' && a.variable) lEff.written.add(String(a.variable.id));
          invalidateReuseForEffects(lEff);
          invalidateTrigForEffects(lEff);
        } else if (b.opcode && (b.opcode.startsWith('motion.') || b.opcode.startsWith('looks.') || b.opcode.startsWith('pen.') || b.opcode === 'noop')) {
          // Pure visual/motion/pen operations never mutate Scratch variables or lists.
        } else {
          reuseCache.clear();
          listBaseCache.clear();
          invalidateTrigForEffects(undefined);
        }
        if (pendingTrigAfterBlock?.has(b)) {
          const specs = pendingTrigAfterBlock.get(b)!;
          if (!activeTrigCache) activeTrigCache = new Map();
          for (const spec of specs) {
            emitTrigSpecPrelude(spec, '    '.repeat(depth));
            activeTrigCache.set(spec.key, spec);
          }
        }
      }
      if (lines.length === emittedBefore) emit('pass');
      reuseCache = outerCache;
      reuseCounts = outerCounts;
      reuseActive = outerActive;
      listBaseCache = outerListBaseCache;
      listBasePlan = outerListBasePlan;
    }

  if (readability.sourceMap) lines.push('# Scratch variables (original scope and declaration order)');
  for (const v of t.vars) {
    const isNumOwn = readability.typedState && types?.numericOwn(t, v.id);
    const head = `var ${locals.get(v.id)}: ${v.type === 'list' ? 'Array' : (isNumOwn ? 'float' : 'Variant')} = `;
    const initVal = (isNumOwn && typeof v.value === 'string' && canonicalIntString(v.value) !== null)
      ? canonicalIntString(v.value) : v.value;
    if (readability.formatData && Array.isArray(initVal) && literal(initVal).length > 100) {
      lines.push(head+'[', ...initVal.map(x=>'    '+literal(x)+','), ']');
    } else lines.push(head+literal(initVal));
  }
  const trigDeclAnchor = lines.length;
  const outfits = t.costumes.map(
    (c, i) =>
      `[preload("res://${c.file}"), ${literal(c.rotationCenterX ?? 0)}, ${literal(c.rotationCenterY ?? 0)}, ${literal(c.bitmapResolution || 1)}, ${literal(c.name)}, ${c.dataFormat.toLowerCase()==='svg'}]`,
  );
  lines.push(
    '',
    'func initialize() -> void:',
    `    scratch_name = ${literal(t.name)}`,
    `    setup(${[t.x, t.y, t.direction, t.size, t.rotationStyle || 'all around', t.visible].map(literal).join(', ')}, ${readability.nativeAssetResources?'scratch_assets.costume_entries()':readability.splitAssets?'Assets.costumes()':'['+outfits.join(', ')+']'}, ${t.currentCostume})`,
  );
  if (t.sounds?.length) {
    lines.push(
      `    audio_library = ${readability.nativeAssetResources?'scratch_assets.sound_entries()':readability.splitAssets?'Assets.sounds()':'['+t.sounds.map(s => `[${literal(s.name)}, preload("res://${s.file}")]`).join(', ')+']'}`,
    );
  }
  lines.push(`    sound_volume = ${literal(t.volume ?? 100)}`);
  const glueStart = lines.length;
  lines.push('', 'func scalar_by_name(label: String) -> Variant:');
  for (const v of t.vars.filter(v=>v.type===''))
    lines.push(`    if label == ${literal(v.name)}: return ${locals.get(v.id)}`);
  lines.push('    return stage.scalar_by_name(label)' .replace('stage.scalar_by_name(label)',t.stage?'0.0':'stage.scalar_by_name(label)'),'');
  lines.push('', 'func monitor_value(id: String) -> Variant:');
  for (const v of t.vars)
    lines.push(`    if id == ${literal(v.id)}: return ${locals.get(v.id)}`);
  lines.push('    return null', '');
  lines.push('func monitor_name(id: String) -> String:');
  for (const v of t.vars)
    lines.push(`    if id == ${literal(v.id)}: return ${literal(v.name)}`);
  lines.push('    return ""', '');
  const vars = t.vars.map((v) => quote(v.id) + ': ' + locals.get(v.id));
  lines.push(
    '',
    'func snapshot() -> Dictionary:',
    ...(readability.formatData ? ['    return {','        "x": scratch_x,','        "y": scratch_y,','        "variables": {',...vars.map(x=>'            '+x+','),'        },','    }'] : [`    return {"x": scratch_x, "y": scratch_y, "variables": {${vars.join(', ')}}}`]),
  );
  if (probe) {
    lines.push(
      '',
      'func restore_snapshot(state: Dictionary) -> void:',
      '    scratch_x = state["x"]',
      '    scratch_y = state["y"]',
    );
    for (const v of t.vars) {
      const value = 'state["variables"][' + quote(v.id) + ']';
      lines.push(
        '    ' +
          locals.get(v.id) +
          ' = ' +
          (v.type === 'list' ? value + '.duplicate(true)' : value),
      );
    }
    lines.push('', 'func invoke_procedure(variant: String, args: Array) -> void:');
    for (const p of procs.values()) {
      if (p.yields) continue;
      lines.push(
        '    if variant == ' + quote(p.variant) + ':',
        '        ' + p.fn + '(' + [...(context(p.variant)?['null']:[]), ...p.args.map((_, i) => 'args[' + i + ']')].join(', ') + ')',
        '        return',
      );
    }
    lines.push('    push_error("Unknown synchronous procedure: " + variant)');
  }
  const monitorGlue = readability.formatData ? lines.splice(glueStart) : [];
  const syncHatFns = new Set<string>();
  const stepperHatFns = new Set<string>();
  const YIELDING_COMPAT = new Set([
    'sound_playuntildone', 'looks_sayforsecs', 'looks_thinkforsecs',
    'looks_switchbackdroptoandwait', 'sensing_askandwait',
    'sound_seteffectto', 'sound_changeeffectby', 'sound_setvolumeto', 'sound_changevolumeby',
  ]);
  const hasYieldingExpr = (node: any): boolean => {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(hasYieldingExpr);
    if (node.opcode === 'procedures.call') {
      const p = procs.get(node.inputs?.variant);
      if (!p || p.yields) return true;
    }
    return Object.values(node).some(hasYieldingExpr);
  };
  const hasHatYield = (blks: any[]): boolean => {
    for (const b of blks || []) {
      const op = b.opcode;
      if (op === 'control.while' || op === 'control.repeat' || op === 'control.wait' ||
          op === 'control.waitUntil' || op === 'event.broadcastAndWait' ||
          op === 'motion.glide' || op === 'motion.glideTo' || op === 'sensing.ask') return true;
      if (op === 'control.for' && b.yields) return true;
      if (op === 'procedures.call') {
        const p = procs.get(b.inputs?.variant);
        if (!p || p.yields) return true;
      }
      if (op === 'compat' && YIELDING_COMPAT.has(b.inputs?.opcode)) return true;
      if (b.inputs) {
        for (const [k, v] of Object.entries(b.inputs)) {
          if (k !== 'whenTrue' && k !== 'whenFalse' && k !== 'do' && hasYieldingExpr(v)) return true;
        }
      }
      if (op === 'control.if') {
        if (hasHatYield(b.inputs.whenTrue?.blocks) || hasHatYield(b.inputs.whenFalse?.blocks)) return true;
      }
    }
    return false;
  };
  const isStepperCompatible = (blks: any[]): boolean => {
    for (const b of blks || []) {
      const op = b.opcode;
      if (op === 'control.while') {
        if (containsReporter(b.inputs.condition) || hasYieldingExpr(b.inputs.condition)) return false;
        if (hasHatYield(b.inputs.do?.blocks)) return false;
      } else if (op === 'control.waitUntil') {
        if (containsReporter(b.inputs.condition) || hasYieldingExpr(b.inputs.condition)) return false;
      } else if (op === 'control.wait') {
        if (containsReporter(b.inputs.seconds) || hasYieldingExpr(b.inputs.seconds)) return false;
      } else if (op === 'control.if') {
        if (containsReporter(b.inputs.condition) || hasYieldingExpr(b.inputs.condition)) return false;
        if (!isStepperCompatible(b.inputs.whenTrue?.blocks) || !isStepperCompatible(b.inputs.whenFalse?.blocks)) return false;
      } else if (hasHatYield([b])) {
        return false;
      }
    }
    return true;
  };
  const isConstTrue = (cond: any): boolean => cond?.opcode === 'constant' && cond.inputs?.value === true;
  if (liftPlan.enabled && !probe) {
    const isNativeTrig = (node: any) => Boolean(
      operatorMap && operators.functionMode === 'trial' && operators.proven.has(operatorMap.nodes.get(node))
    );
    for (const s of procs.values()) {
      if (!s.variant || !free.has(s.variant)) continue;
      const rawCache = findTrigCacheVars(s.body, isNativeTrig, procEffects);
      if (rawCache.size) {
        const allocated = new Map<string, TrigCacheSpec>();
        for (const [k, spec] of rawCache) {
          const baseKey = spec.kind === 'sub90_arg' ? `${spec.slotKey}:${s.variant}` : spec.slotKey;
          const slotKey = `${baseKey}\0${spec.nativeTrig ? 1 : 0}`;
          let slot = trigSlotByKey.get(slotKey);
          if (slot === undefined) {
            nextTrigSlot++;
            slot = nextTrigSlot;
            trigSlotByKey.set(slotKey, slot);
            trigCacheDecls.push(
              `var _trig_ang_${slot}: float = NAN`,
              `var _trig_cos_${slot}: float = 1.0`,
              `var _trig_sin_${slot}: float = 0.0`,
              `var _trig_ang_${slot}b: float = NAN`,
              `var _trig_cos_${slot}b: float = 1.0`,
              `var _trig_sin_${slot}b: float = 0.0`,
              `func _sync_trig_${slot}(a: float) -> void:`,
              `    if a == _trig_ang_${slot}b:`,
              `        var ta := _trig_ang_${slot}; _trig_ang_${slot} = _trig_ang_${slot}b; _trig_ang_${slot}b = ta`,
              `        var tc := _trig_cos_${slot}; _trig_cos_${slot} = _trig_cos_${slot}b; _trig_cos_${slot}b = tc`,
              `        var ts := _trig_sin_${slot}; _trig_sin_${slot} = _trig_sin_${slot}b; _trig_sin_${slot}b = ts`,
              `        return`,
              `    _trig_ang_${slot}b = _trig_ang_${slot}`,
              `    _trig_cos_${slot}b = _trig_cos_${slot}`,
              `    _trig_sin_${slot}b = _trig_sin_${slot}`,
              `    _trig_ang_${slot} = a`,
              ...(spec.nativeTrig
                ? [`    var r := deg_to_rad(a)`, `    _trig_cos_${slot} = cos(r)`, `    _trig_sin_${slot} = sin(r)`]
                : [`    _trig_cos_${slot} = scratch_cos(a)`, `    _trig_sin_${slot} = scratch_sin(a)`]),
            );
          }
          allocated.set(k, { ...spec, slot });
        }
        trigCacheByProc.set(s.variant, allocated);
      }
    }
  }
  for (const s of [...t.scripts, ...procs.values()]) {
    tempFloat.clear();
    tempNonNaN.clear();
    tempAnyFloat.clear();
    tempString.clear();
    knownFloatVars.clear();
    owner = s;
    exprEmit = null;
    current = s.id;
    const scriptBodyStart = lines.length;
    let fn = s.fn;
    let edgePredicate = null;
    if (!s.variant) {
      if (s.event === 'event_whenflagclicked') {
        fn = name('on_', 'green_flag');
        flags.push([s.id,fn]);
      } else if (s.event === 'event_whenkeypressed') {
        fn = name('on_key_', s.key || 'any');
        keyHats.push([s.key || 'any', s.id, fn]);
      } else if (s.event === 'event_whenthisspriteclicked' || s.event === 'event_whenstageclicked') {
        fn = name('on_', 'clicked');
        clickHats.push([s.id,fn]);
      } else if (scheduled && s.event === 'event_whenbroadcastreceived') {
        fn = name('on_broadcast_', s.broadcast || 'message');
        if (s.body.length > 0) broadcastHats.push([s.broadcast || '',s.id,fn]);
      } else if (scheduled && s.event === 'control_start_as_clone') {
        fn = name('on_', 'clone');
        cloneHats.push([s.id,fn]);
      } else if (scheduled && s.event === 'event_whengreaterthan') {
        fn = name('on_', 'edge');
        const predicate = s.body[0];
        if (predicate?.opcode !== 'hat.edge') error(s.event, 'Missing edge predicate');
        else { edgePredicate=expr(predicate.inputs.condition); edgeHats.push([s.id,fn,edgePredicate]); }
      } else if (scheduled && s.event === 'event_whenbackdropswitchesto') {
        fn = name('on_backdrop_', s.backdrop || 'backdrop');
        backdropHats.push([s.backdrop || '',s.id,fn]);
      } else {
        error(s.event, 'Unsupported entry point');
        fn = name('on_', 'unsupported');
      }
    }
    if (readability.sourceMap) {
      const label=s.variant?s.name:(s.broadcast||s.key||s.backdrop||s.event);
      lines.push('', '# '+(s.variant?'Procedure: ':'Event: ')+quote(label)+(s.warp?' (warp)':''));
      metadata.functions.push({name:fn,source:s.id,variant:s.variant,event:s.event,line:lines.length+2,contextFree:free.has(s.variant),parameters:s.args});
    }
    let bodyToEmit = s.event === 'event_whengreaterthan' && scheduled ? s.body.slice(1) : s.body;
    const useStepper = scheduled && !s.variant && !probe && hasHatYield(bodyToEmit) && isStepperCompatible(bodyToEmit);
    const argName = symbols();
    params = s.args.map((a,i) => aliases?.procedures.get(s.variant)?.args?.[i] || argName('arg_', a));
    lines.push(
      '',
      `func ${fn}(${[...(context(s.variant)?['_ctx']:[]),...params.map((p, i) => p + (numericArg(s.variant,i) ? ': float' : ': Variant'))].join(', ')}) -> ${useStepper ? 'bool' : (s.variant && !commands.has(s.variant) ? 'Variant' : 'void')}:`,
    );
    const capture = (kind) =>
      lines.push(
        '    clock.capture(' +
          [quote(kind), quote(s.variant || s.id), '[' + params.join(', ') + ']'].join(', ') +
          ')',
      );
    if (probe && s.variant) capture('enter');
    const kernel = kernels.get(s.variant);
    if (kernel) {
      const address = (slot) =>
        slot.field
          ? { x: 'scratch_x', y: 'scratch_y', direction: 'heading' }[slot.field]
          : ref(slot.variable);
      lines.push(
        `    var _hot_result: Array = clock.hot_kernels.Execute(${kernel.id}, [${kernel.slots.map(address).join(', ')}], [${params.join(', ')}])`,
        `    if _hot_result.size() == ${kernel.writes.length}:`,
        ...kernel.writes.map((slot, i) => `        ${address(slot)} = _hot_result[${i}]`),
        '        clock.hot_hits += 1',
      );
      if (probe) {
        capture('exit');
        lines[lines.length - 1] = '    ' + lines[lines.length - 1];
      }
      lines.push('        '+finish(), '    clock.hot_fallbacks += 1');
    }
    function emitTrigCachePrelude(cache: Map<string, TrigCacheSpec>, indent = '    ') {
      const immediate = new Map<string, TrigCacheSpec>();
      let afterMap: Map<any, TrigCacheSpec[]> | null = null;
      for (const [k, spec] of cache) {
        if (spec.afterBlock) {
          if (!afterMap) afterMap = new Map();
          const list = afterMap.get(spec.afterBlock);
          if (list) list.push(spec);
          else afterMap.set(spec.afterBlock, [spec]);
        } else {
          emitTrigSpecPrelude(spec, indent);
          immediate.set(k, spec);
        }
      }
      activeTrigCache = immediate.size ? immediate : null;
      pendingTrigAfterBlock = afterMap;
    }
    if (useStepper) {
      stepperHatFns.add(fn);
      stepperMode = true;
      const isPureForever = bodyToEmit.length === 1 && bodyToEmit[0].opcode === 'control.while' && isConstTrue(bodyToEmit[0].inputs.condition);
      if (isPureForever) {
        stack(bodyToEmit[0].inputs.do.blocks, 1);
        lines.push('    return true');
      } else {
        const states: Array<{ id: number; emit: () => void }> = [];
        let nextStateId = 0;
        const allocState = () => {
          const id = nextStateId++;
          const slot = { id, emit: () => {} };
          states.push(slot);
          return slot;
        };
        const emitTransfer = (pc: number, indent: string) => {
          if (pc < 0) lines.push(indent + 'return false');
          else lines.push(indent + `_ctx.pc = ${pc}`, indent + 'continue');
        };
        const condExpr = (c: any, indent: string) => {
          exprEmit = (line) => lines.push(indent + line);
          const text = readability.formatData ? statementExpr(expr(c)) : expr(c);
          exprEmit = null;
          return text;
        };
        const compileSeq = (blks: any[], startIdx: number, contPc: number): number => {
          const slot = allocState();
          let firstYield = -1;
          for (let i = startIdx; i < blks.length; i++) {
            if (hasHatYield([blks[i]])) { firstYield = i; break; }
          }
          if (firstYield < 0) {
            slot.emit = () => {
              knownFloatVars.clear();
              const slice = blks.slice(startIdx);
              if (slice.length) stack(slice, 4);
              emitTransfer(contPc, '                ');
            };
            return slot.id;
          }
          const pre = blks.slice(startIdx, firstYield);
          const yb = blks[firstYield];
          const hasAfter = firstYield + 1 < blks.length;
          const afterPc = hasAfter ? compileSeq(blks, firstYield + 1, contPc) : contPc;
          if (yb.opcode === 'control.while') {
            const loopSlot = pre.length ? allocState() : slot;
            const emitLoop = () => {
              knownFloatVars.clear();
              if (isConstTrue(yb.inputs.condition)) {
                stack(yb.inputs.do.blocks, 4);
                lines.push('                return true');
              } else {
                const c = condExpr(yb.inputs.condition, '                ');
                lines.push(`                if ${c}:`);
                stack(yb.inputs.do.blocks, 5);
                lines.push('                    return true');
                emitTransfer(afterPc, '                ');
              }
            };
            loopSlot.emit = emitLoop;
            if (pre.length) {
              slot.emit = () => {
                knownFloatVars.clear();
                stack(pre, 4);
                emitTransfer(loopSlot.id, '                ');
              };
            }
            return slot.id;
          }
          if (yb.opcode === 'control.waitUntil') {
            const waitSlot = pre.length ? allocState() : slot;
            const emitWait = () => {
              knownFloatVars.clear();
              const c = yb.inputs.condition;
              const cond = readability.collapseCasts && c.opcode === 'op.not'
                ? condExpr(c.inputs.operand, '                ')
                : `not (${condExpr(c, '                ')})`;
              lines.push(`                if ${cond}:`);
              lines.push('                    return true');
              emitTransfer(afterPc, '                ');
            };
            waitSlot.emit = emitWait;
            if (pre.length) {
              slot.emit = () => {
                knownFloatVars.clear();
                stack(pre, 4);
                emitTransfer(waitSlot.id, '                ');
              };
            }
            return slot.id;
          }
          if (yb.opcode === 'control.wait') {
            let resumePc = afterPc;
            if (resumePc < 0) {
              const doneSlot = allocState();
              doneSlot.emit = () => { lines.push('                return false'); };
              resumePc = doneSlot.id;
            }
            slot.emit = () => {
              knownFloatVars.clear();
              if (pre.length) stack(pre, 4);
              exprEmit = (line) => lines.push('                ' + line);
              const secs = expr(yb.inputs.seconds);
              exprEmit = null;
              lines.push(`                clock.sleep_thread(_ctx, ${secs})`);
              lines.push(`                _ctx.pc = ${resumePc}`);
              lines.push('                return true');
            };
            return slot.id;
          }
          // control.if containing at least one yielding branch
          const wt = yb.inputs.whenTrue?.blocks || [];
          const wf = yb.inputs.whenFalse?.blocks || [];
          const truePc = hasHatYield(wt) ? compileSeq(wt, 0, afterPc) : -2;
          const falsePc = hasHatYield(wf) ? compileSeq(wf, 0, afterPc) : -2;
          slot.emit = () => {
            knownFloatVars.clear();
            if (pre.length) stack(pre, 4);
            const c = condExpr(yb.inputs.condition, '                ');
            lines.push(`                if ${c}:`);
            if (truePc >= 0) {
              emitTransfer(truePc, '                    ');
            } else {
              if (wt.length) stack(wt, 5);
              emitTransfer(afterPc, '                    ');
            }
            if (falsePc >= 0 || wf.length) {
              lines.push('                else:');
              if (falsePc >= 0) {
                emitTransfer(falsePc, '                    ');
              } else {
                stack(wf, 5);
                emitTransfer(afterPc, '                    ');
              }
            } else {
              emitTransfer(afterPc, '                ');
            }
          };
          return slot.id;
        };
        compileSeq(bodyToEmit, 0, -1);
        lines.push('    while true:', '        match _ctx.pc:');
        for (const st of states) {
          lines.push(`            ${st.id}:`);
          st.emit();
        }
        lines.push('            _:', '                return false', '    return false');
      }
      stepperMode = false;
    } else {
      if (liftPlan.enabled && !probe && s.variant && trigCacheByProc.has(s.variant)) {
        emitTrigCachePrelude(trigCacheByProc.get(s.variant)!);
      }
      if (liftPlan.enabled && !probe && s.variant && liftPlan.deadInitialTurns.has(s.variant)) {
        const dirConst = liftPlan.deadInitialTurns.get(s.variant)!;
        lines.push(`    if clock.renderer_semantics and clock.renderer_fencing: turn_to(${literal(dirConst)})`);
        foldedInitialDir = dirConst;
        bodyToEmit = bodyToEmit.slice(1);
      }
      stack(bodyToEmit);
      foldedInitialDir = null;
      activeTrigCache = null;
      pendingTrigAfterBlock = null;
      if (probe) capture(s.variant ? 'exit' : 'done');
      if (s.variant && !commands.has(s.variant)) lines.push('    return ""');
      if (!s.variant && !lines.slice(scriptBodyStart).some((l) => /\bawait\b/.test(l))) {
        syncHatFns.add(fn);
      }
    }
  }
  // Emit lifted position-only (__pos) and segment-direct (__seg) procedure
  // variants on demand, each guarded by a runtime renderer_fencing fallback.
  if (liftPlan.enabled && !probe) {
    const needPosSeg = new Set<string>();
    const needPosSegVis = new Set<string>();
    for (const mvVar of liftPlan.usedSegVariants) {
      const mv = liftPlan.movers.get(mvVar);
      if (mv) needPosSeg.add(mv.positionerVariant);
    }
    for (const mvVar of liftPlan.usedSegVisVariants) {
      const mv = liftPlan.movers.get(mvVar);
      if (mv) needPosSegVis.add(mv.positionerVariant);
    }
    for (const posVar of liftPlan.usedPosVariants) {
      const s = procs.get(posVar);
      const info = liftPlan.positioners.get(posVar);
      if (!s || !info) continue;
      owner = s;
      exprEmit = null;
      current = s.id;
      const argName = symbols();
      params = s.args.map((a, i) => aliases?.procedures.get(s.variant)?.args?.[i] || argName('arg_', a));
      const sigParams = [...(context(s.variant) ? ['_ctx'] : []), ...params.map((p, i) => p + (numericArg(s.variant, i) ? ': float' : ': Variant'))].join(', ');
      const callArgs = [...(context(s.variant) ? ['_ctx'] : []), ...params].join(', ');
      const variantsToEmit: [string, string, 0 | 1 | 2, string[]][] = [
        ['__pos', 'set_xy_fast', 1, [`        ${s.fn}(${callArgs})`, '        return']],
      ];
      if (liftPlan.usedPosDirVariants.has(posVar)) {
        variantsToEmit.push(['__pos_dir', 'set_xy_fast', 2, [`        ${s.fn}(${callArgs})`, '        return']]);
      }
      if (needPosSeg.has(posVar)) {
        variantsToEmit.push(['__seg', 'pen_draw_segment_from_current', 1, [
          '        pen_down()',
          `        ${s.fn}(${callArgs})`,
          '        pen_up()',
          '        return',
        ]]);
      }
      if (needPosSegVis.has(posVar)) {
        variantsToEmit.push(['__seg_vis', 'pen_draw_segment_from_current', 0, [
          '        pen_down()',
          `        ${s.fn}(${callArgs})`,
          '        pen_up()',
          '        return',
        ]]);
      }
      for (const [suffix, posFn, skipVis, fallbackLines] of variantsToEmit) {
        tempFloat.clear();
        tempNonNaN.clear();
        tempAnyFloat.clear();
        tempString.clear();
        knownFloatVars.clear();
        lines.push('', `func ${s.fn}${suffix}(${sigParams}) -> void:`);
        lines.push('    if clock.renderer_semantics and clock.renderer_fencing:');
        lines.push(...fallbackLines);
        const cache = trigCacheByProc.get(posVar) || null;
        if (cache) {
          const immediate = new Map<string, TrigCacheSpec>();
          for (const [k, spec] of cache) {
            if (!spec.afterBlock) {
              emitTrigSpecPrelude(spec, '    ');
              immediate.set(k, spec);
            }
          }
          activeTrigCache = immediate.size ? immediate : null;
        }
        positionFnOverride = posFn;
        skipVisualInVariant = skipVis;
        skipStampIfIndex = info.stampIfIndex;
        skipStampIfDepth = 1;
        let bodyToEmit = s.body;
        if (skipVis !== 1 && liftPlan.deadInitialTurns.has(posVar)) {
          foldedInitialDir = liftPlan.deadInitialTurns.get(posVar)!;
          bodyToEmit = s.body.slice(1);
        }
        stack(bodyToEmit);
        foldedInitialDir = null;
        positionFnOverride = null;
        skipVisualInVariant = 0;
        skipStampIfIndex = -1;
        activeTrigCache = null;
        pendingTrigAfterBlock = null;
      }
    }
    const emitMoverVariant = (mvVar: string, suffix: string) => {
      const s = procs.get(mvVar);
      const mv = liftPlan.movers.get(mvVar);
      if (!s || !mv) return;
      owner = s;
      exprEmit = null;
      current = s.id;
      tempFloat.clear();
      tempNonNaN.clear();
      tempAnyFloat.clear();
      tempString.clear();
      knownFloatVars.clear();
      const argName = symbols();
      params = s.args.map((a, i) => aliases?.procedures.get(s.variant)?.args?.[i] || argName('arg_', a));
      const sigParams = [...(context(s.variant) ? ['_ctx'] : []), ...params.map((p, i) => p + (numericArg(s.variant, i) ? ': float' : ': Variant'))].join(', ');
      lines.push('', `func ${s.fn}${suffix}(${sigParams}) -> void:`);
      const cache = trigCacheByProc.get(mvVar) || null;
      if (cache) {
        const immediate = new Map<string, TrigCacheSpec>();
        for (const [k, spec] of cache) {
          if (!spec.afterBlock) {
            emitTrigSpecPrelude(spec, '    ');
            immediate.set(k, spec);
          }
        }
        activeTrigCache = immediate.size ? immediate : null;
      }
      if (mv.callIndex > 0) stack(s.body.slice(0, mv.callIndex));
      const callBlock = s.body[mv.callIndex];
      exprEmit = (line) => lines.push('    ' + line);
      lines.push('    ' + procCall(callBlock.inputs, false, suffix));
      exprEmit = null;
      activeTrigCache = null;
      pendingTrigAfterBlock = null;
    };
    for (const mvVar of liftPlan.usedSegVariants) emitMoverVariant(mvVar, '__seg');
    for (const mvVar of liftPlan.usedSegVisVariants) emitMoverVariant(mvVar, '__seg_vis');
    for (const mvVar of liftPlan.usedMoverPosVariants) emitMoverVariant(mvVar, '__pos');
  }
  if (trigCacheDecls.length) {
    lines.splice(trigDeclAnchor, 0, ...trigCacheDecls);
  }
  if (monitorGlue.length) lines.push('', '# Runtime variable lookup, monitors and snapshots', ...monitorGlue);
  if (readability.sourceMap) lines.push('', '# Runtime event registration and clone plumbing');
  const callHat = (site,fn,restart) => scheduled ?
    `clock.enqueue(self, ${quote(site)}, ${broadcasts?fn:`Callable(self,${quote(fn)})`}, ${restart}${syncHatFns.has(fn) ? ', true' : stepperHatFns.has(fn) ? ', false, true' : ''})` : `${fn}()`;
  lines.push('', 'func green_flag() -> void:',
    ...(flags.length ? flags.map(([site,fn])=>'    '+callHat(site,fn,true)) : ['    pass']), '');
  lines.push('func key_hat(key: String) -> void:');
  for (const [key,site,fn] of keyHats)
    lines.push(`    if key == ${literal(key)} or ${literal(key)} == "any":`, '        '+callHat(site,fn,false));
  if (!keyHats.length) lines.push('    pass');
  lines.push('', 'func click_hat() -> void:',
    ...(clickHats.length ? clickHats.map(([site,fn])=>'    '+callHat(site,fn,true)) : ['    pass']), '');
  if (scheduled) {
    for(const [kind,hats] of [['broadcast',broadcastHats],['backdrop',backdropHats]]){
      if (!hats.length) {
        lines.push(`func ${kind}_hat(_message: String) -> Array:`, '    return []', '');
        continue;
      }
      const grouped = new Map<string, Array<[string, string]>>();
      for (const [match, site, fn] of hats) {
        const key = match.toLowerCase();
        let list = grouped.get(key);
        if (!list) { list = []; grouped.set(key, list); }
        list.push([site, fn]);
      }
      if (kind === 'broadcast') {
        lines.push(`const _BROADCAST_KEYS: Array = [${[...grouped.keys()].map((k) => literal(k)).join(', ')}]`, '');
        lines.push(`var _broadcast_handlers_cache: Dictionary`, '');
        lines.push(`func get_broadcast_keys() -> Array:`, `    return _BROADCAST_KEYS`, '');
        lines.push(`func get_broadcast_handlers() -> Dictionary:`, `    if _broadcast_handlers_cache.is_empty():`, `        _broadcast_handlers_cache = {`);
        for (const [key, list] of grouped) {
          const entries = list.map(([site, fn]) => {
            const cb = broadcasts ? fn : `Callable(self, ${quote(fn)})`;
            const isSync = syncHatFns.has(fn) ? 'true' : 'false';
            const isStepper = !syncHatFns.has(fn) && stepperHatFns.has(fn) ? 'true' : 'false';
            return `[${quote(site)}, ${cb}, ${isSync}, ${isStepper}]`;
          }).join(', ');
          lines.push(`            ${literal(key)}: [${entries}],`);
        }
        lines.push(`        }`, `    return _broadcast_handlers_cache`, '');
        lines.push(`func enqueue_broadcast(message: String, jobs: Array) -> void:`, '    match message:');
        for (const [key, list] of grouped) {
          lines.push(`        ${literal(key)}:`, '            var job: Variant');
          for (const [site, fn] of list) {
            lines.push(`            job = ${callHat(site,fn,true)}`, '            if job != null: jobs.append(job)');
          }
        }
        lines.push('');
      }
      lines.push(`func ${kind}_hat(message: String) -> Array:`, '    match message:');
      for (const [key, list] of grouped) {
        lines.push(`        ${literal(key)}:`, '            var jobs: Array = []', '            var job: Variant');
        for (const [site, fn] of list) {
          lines.push(`            job = ${callHat(site,fn,true)}`, '            if job != null: jobs.append(job)');
        }
        lines.push('            return jobs');
      }
      lines.push('    return []', '');
    }
    if (edgeHats.length) {
      lines.push('func has_poll_hats() -> bool:', '    return true', '');
    }
    lines.push('func poll_hats() -> void:');
    for(const [site,fn,condition] of edgeHats){
      lines.push(`    if not clock.is_site_active(self,${quote(site)}):`,
        `        var rising: bool = ${condition}`,
        `        if rising and not edge_states.get(${quote(site)},false):`,
        '            '+callHat(site,fn,false),
        `        edge_states[${quote(site)}] = rising`);
    }
    if(!edgeHats.length)lines.push('    pass');
    lines.push('');
    lines.push('func clone_hat() -> void:',
      ...(cloneHats.length?cloneHats.map(([site,fn])=>'    '+callHat(site,fn,false)):['    pass']),'');
    lines.push('func clone_from(other) -> void:','    copy_actor_state(other)');
    for(const v of t.vars) {
      const id=locals.get(v.id);
      lines.push(`    ${id} = other.${id}${v.type==='list'?'.duplicate(true)':''}`);
    }
    lines.push('');
  }
  if(readability.sMathClass)for(let i=0;i<lines.length;i++)lines[i]=namespaceMath(lines[i]);
  if(readability.wrapExpressions) {
    const formatted=wrapLines(lines);
    if(readability.sourceMap)for(const row of [...metadata.functions,...metadata.blocks])row.line=formatted.lineMap[row.line-1]??row.line;
    if(operatorMap)for(const row of operatorMap.sites)if(row.line)row.line=formatted.lineMap[row.line-1]??row.line;
    return formatted.lines.join('\n');
  }
  return lines.join('\n');
}
function assetSource(t) {
  const lines=['extends RefCounted', '', 'const Actor = preload("res://compat/actor.gd")', '', 'static func exact_float(bits: String) -> float:', '    return Actor.exact_float(bits)', '', '# Costume entries: texture, center x/y, bitmap resolution, original name, SVG.','static func costumes() -> Array:', '    return ['];
  for (const c of t.costumes) lines.push(`        [preload("res://${c.file}"), ${literal(c.rotationCenterX??0)}, ${literal(c.rotationCenterY??0)}, ${literal(c.bitmapResolution||1)}, ${literal(c.name)}, ${c.dataFormat.toLowerCase()==='svg'}],`);
  lines.push('    ]','','# Original sound name and imported audio stream.','static func sounds() -> Array:', '    return [');
  for(const sound of t.sounds) lines.push(`        [${literal(sound.name)}, preload("res://${sound.file}")],`);
  lines.push('    ]','');
  return lines.join('\n');
}
export { actor, assetSource, bindings, symbols };
