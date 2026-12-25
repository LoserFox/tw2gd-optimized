import twEnums from 'scratch-vm/src/compiler/enums.js';
const { InputType } = twEnums;

export interface PositionerInfo {
  variant: string;
  stampParamIndex: number;
  stampRequiredValue: any;
  stampIfIndex: number;
  hasDirection: boolean;
  hasSize: boolean;
  hasCostume: boolean;
  deadInitialTurn: number | null;
}

export interface MoverInfo {
  variant: string;
  positionerVariant: string;
  callIndex: number;
}

export interface DirectSegmentMatch {
  endIndex: number;
  prefixOps: any[];
  startX: any | null;
  startY: any | null;
  direction: any | null;
  costume: any | null;
  size: any | null;
  moves: any[];
  hasStamp: boolean;
  visualDeadAfter: boolean;
}

export interface ProcSegmentMatch {
  endIndex: number;
  callBlock: any;
  mover: MoverInfo;
  visualDeadAfter: boolean;
}

export interface PenDownTreeMatch {
  endIndex: number;
  treeBlock: any;
  segCalls: Map<any, '__seg' | '__seg_vis'>;
  skipPenUps: Set<any>;
}

export interface TargetLiftPlan {
  enabled: boolean;
  externallyObserved: boolean;
  deadVisualAtScriptExit: boolean;
  positioners: Map<string, PositionerInfo>;
  movers: Map<string, MoverInfo>;
  deadInitialTurns: Map<string, number>;
  procOverwriteVisual: Set<string>;
  procCleanEntry: Set<string>;
  deadVisualExitProcs: Set<string>;
  usedPosVariants: Set<string>;
  usedPosDirVariants: Set<string>;
  usedSegVariants: Set<string>;
  usedSegVisVariants: Set<string>;
  usedMoverPosVariants: Set<string>;
}

const VISUAL_READ_OPCODES = new Set([
  'motion.direction',
  'looks.size',
  'looks.costumeNumber',
  'looks.costumeName',
  'motion.step',
  'motion.ifOnEdgeBounce',
  'pen.stamp',
  'looks.show',
  'sensing.touching',
  'sensing.touchingColor',
  'sensing.colorTouchingColor',
  'sensing.distanceTo',
]);

const POS_READ_OPCODES = new Set([
  'motion.x',
  'motion.y',
  'motion.direction',
  'looks.size',
  'looks.costumeNumber',
  'looks.costumeName',
]);

function normalizeScratchDirection(angle: number): number {
  if (!Number.isFinite(angle)) return angle;
  let v = ((angle + 179) % 360 + 360) % 360 - 179;
  if (Object.is(v, -0)) v = 0;
  return v;
}

function scratchEqualConst(a: any, b: any): boolean {
  const na = typeof a === 'number' ? a : (typeof a === 'string' && a.trim() !== '' ? Number(a) : typeof a === 'boolean' ? (a ? 1 : 0) : NaN);
  const nb = typeof b === 'number' ? b : (typeof b === 'string' && b.trim() !== '' ? Number(b) : typeof b === 'boolean' ? (b ? 1 : 0) : NaN);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na === nb;
  return String(a).toLowerCase() === String(b).toLowerCase();
}

function isConstNotEqual(argNode: any, requiredVal: any): boolean {
  if (!argNode || argNode.opcode !== 'constant') return false;
  return !scratchEqualConst(argNode.inputs.value, requiredVal);
}

function hasOpcode(node: any, pred: (op: string, n: any) => boolean): boolean {
  if (!node || typeof node !== 'object') return false;
  if (typeof node.opcode === 'string' && pred(node.opcode, node)) return true;
  if (Array.isArray(node)) return node.some(item => hasOpcode(item, pred));
  return Object.values(node).some(val => hasOpcode(val, pred));
}

function exprReadsVisualState(node: any): boolean {
  return hasOpcode(node, op => VISUAL_READ_OPCODES.has(op));
}

function exprReadsPosOrDir(node: any): boolean {
  return hasOpcode(node, op => POS_READ_OPCODES.has(op) || op === 'procedures.call' || op === 'op.random');
}

const BUILTIN_VISUAL_OF_PROPS = new Set([
  'x position',
  'y position',
  'direction',
  'costume #',
  'costume name',
  'size',
]);

// Scan every target in the project to discover which sprite names have their
// built-in position/visual state observed externally via sensing.of (built-in
// properties only; reading a sprite-local variable does not observe visuals),
// touching, distanceTo, go-to, point-towards, etc.
export function analyzeObservability(targets: any[]): Set<string> {
  const observed = new Set<string>();
  const spriteNames = new Set(targets.filter(t => !t.stage).map(t => t.name));

  function markName(node: any, selfName: string) {
    if (!node) return;
    if (node.opcode === 'constant' && typeof node.inputs?.value === 'string') {
      const targetName = node.inputs.value;
      if (targetName !== selfName && spriteNames.has(targetName)) {
        observed.add(targetName);
      }
      return;
    }
    // Dynamic target name: conservatively mark all other sprites as observed.
    for (const name of spriteNames) {
      if (name !== selfName) observed.add(name);
    }
  }

  function walk(node: any, selfName: string) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, selfName);
      return;
    }
    const op = node.opcode;
    const a = node.inputs;
    if (op === 'sensing.of') {
      const prop = a?.property;
      const isNonVisualConst = typeof prop === 'string' && !BUILTIN_VISUAL_OF_PROPS.has(prop);
      const isNonVisualConstNode = prop?.opcode === 'constant' && typeof prop.inputs?.value === 'string' &&
        !BUILTIN_VISUAL_OF_PROPS.has(prop.inputs.value);
      if (!isNonVisualConst && !isNonVisualConstNode) {
        markName(a?.object, selfName);
      }
    } else if (op === 'sensing.touching') {
      markName(a?.object, selfName);
    } else if (op === 'sensing.distanceTo') {
      markName(a?.target, selfName);
    } else if (op === 'compat') {
      if (a?.opcode === 'motion_goto' || a?.opcode === 'motion_glideto') {
        markName(a?.inputs?.TO, selfName);
      } else if (a?.opcode === 'motion_pointtowards') {
        markName(a?.inputs?.TOWARDS, selfName);
      }
    }
    for (const v of Object.values(node)) walk(v, selfName);
  }

  for (const t of targets) {
    for (const s of [...t.scripts, ...t.procedures]) walk(s.body, t.name);
  }
  return observed;
}

function extractStampGuard(cond: any): { paramIndex: number; requiredValue: any } | null {
  if (!cond || typeof cond !== 'object') return null;
  if (cond.opcode === 'op.equals') {
    const l = cond.inputs?.left;
    const r = cond.inputs?.right;
    if (l?.opcode === 'procedures.argument' && r?.opcode === 'constant') {
      return { paramIndex: l.inputs.index, requiredValue: r.inputs.value };
    }
    if (r?.opcode === 'procedures.argument' && l?.opcode === 'constant') {
      return { paramIndex: r.inputs.index, requiredValue: l.inputs.value };
    }
    return null;
  }
  if (cond.opcode === 'op.and') {
    return extractStampGuard(cond.inputs?.left) || extractStampGuard(cond.inputs?.right);
  }
  return null;
}

// Check if blocks[0] is motion.setDirection(const) and every execution path
// overwrites direction before any non-overwrite observation (except reading
// motion.direction inside the overwriting setDirection expression itself).
function detectDeadInitialTurn(blocks: any[]): number | null {
  if (!blocks.length || blocks[0].opcode !== 'motion.setDirection') return null;
  const dirExpr = blocks[0].inputs?.direction;
  if (!dirExpr || dirExpr.opcode !== 'constant' || typeof dirExpr.inputs?.value !== 'number' || !Number.isFinite(dirExpr.inputs.value)) {
    return null;
  }
  function checkPath(seq: any[], startIdx: number): boolean {
    for (let i = startIdx; i < seq.length; i++) {
      const b = seq[i];
      const op = b.opcode;
      if (op === 'motion.setDirection') {
        // The overwriting setDirection itself may read motion.direction; that
        // will be folded to the known constant.
        return !hasOpcode(b.inputs, k => k === 'procedures.call');
      }
      if (op === 'var.set' || op === 'motion.setXY' || op === 'motion.setX' || op === 'motion.setY' ||
          op === 'motion.changeX' || op === 'motion.changeY') {
        if (hasOpcode(b.inputs, k => k === 'motion.direction' || k === 'procedures.call')) return false;
        continue;
      }
      if (op === 'control.if') {
        if (hasOpcode(b.inputs.condition, k => k === 'motion.direction' || k === 'procedures.call')) return false;
        const tOk = checkPath(b.inputs.whenTrue.blocks, 0);
        const fOk = b.inputs.whenFalse.blocks.length ? checkPath(b.inputs.whenFalse.blocks, 0) : false;
        if (tOk && fOk) return true;
        return false;
      }
      return false;
    }
    return false;
  }
  if (!checkPath(blocks, 1)) return null;
  return normalizeScratchDirection(dirExpr.inputs.value);
}

function analyzePositioner(proc: any, freeProcs: Set<string>): PositionerInfo | null {
  if (!freeProcs.has(proc.variant) || !proc.body?.length) return null;
  const forbidden = new Set([
    'motion.step', 'motion.ifOnEdgeBounce', 'looks.show', 'looks.hide',
    'pen.down', 'pen.up', 'pen.clear', 'sensing.touching', 'sensing.touchingColor',
    'sensing.colorTouchingColor', 'sensing.distanceTo', 'procedures.call',
  ]);
  if (hasOpcode(proc.body, op => forbidden.has(op))) return null;
  if (!hasOpcode(proc.body, op => op === 'motion.setXY' || op === 'motion.setX' || op === 'motion.setY')) return null;

  let stampCount = 0;
  hasOpcode(proc.body, op => { if (op === 'pen.stamp') stampCount++; return false; });
  if (stampCount > 1) return null;

  // Locate top-level guarded pen.stamp at or near the end.
  // stampParamIndex:
  //   >= 0: guarded by parameter comparison (conditionally stamps)
  //   -1:   stampCount === 0 (never stamps)
  //   -2:   stampCount === 1 without param guard (always/globally-guarded stamps)
  let stampIfIndex = -1;
  let stampParamIndex = -1;
  let stampRequiredValue: any = null;
  if (stampCount === 1) {
    let guard: { paramIndex: number; requiredValue: any } | null = null;
    for (let i = 0; i < proc.body.length; i++) {
      const b = proc.body[i];
      if (b.opcode === 'control.if' && !b.inputs.whenFalse.blocks.length &&
          b.inputs.whenTrue.blocks.length === 1 && b.inputs.whenTrue.blocks[0].opcode === 'pen.stamp') {
        const g = extractStampGuard(b.inputs.condition);
        if (g) {
          stampIfIndex = i;
          guard = g;
        }
      }
    }
    if (guard) {
      stampParamIndex = guard.paramIndex;
      stampRequiredValue = guard.requiredValue;
    } else {
      stampParamIndex = -2;
    }
  }

  return {
    variant: proc.variant,
    stampParamIndex,
    stampRequiredValue,
    stampIfIndex,
    hasDirection: hasOpcode(proc.body, op => op === 'motion.setDirection'),
    hasSize: hasOpcode(proc.body, op => op === 'looks.setSize' || op === 'looks.changeSize'),
    hasCostume: hasOpcode(proc.body, op => op === 'looks.switchCostume' || op === 'looks.nextCostume'),
    deadInitialTurn: detectDeadInitialTurn(proc.body),
  };
}

function analyzeMover(proc: any, freeProcs: Set<string>, positioners: Map<string, PositionerInfo>): MoverInfo | null {
  if (!freeProcs.has(proc.variant) || !proc.body?.length) return null;
  let callIndex = -1;
  let posVariant = '';
  for (let i = 0; i < proc.body.length; i++) {
    const b = proc.body[i];
    if (b.opcode === 'var.set') {
      if (exprReadsVisualState(b.inputs.value) || hasOpcode(b.inputs.value, op => op === 'procedures.call')) return null;
      continue;
    }
    if (b.opcode === 'procedures.call' && i === proc.body.length - 1) {
      const pos = positioners.get(b.inputs.variant);
      if (!pos || pos.stampParamIndex === -2) return null;
      if (pos.stampParamIndex >= 0) {
        const stampArg = b.inputs.arguments[pos.stampParamIndex];
        if (!isConstNotEqual(stampArg, pos.stampRequiredValue)) return null;
      }
      if (b.inputs.arguments.some(arg => exprReadsVisualState(arg) || hasOpcode(arg, op => op === 'procedures.call'))) return null;
      callIndex = i;
      posVariant = pos.variant;
      continue;
    }
    return null;
  }
  if (callIndex < 0) return null;
  return { variant: proc.variant, positionerVariant: posVariant, callIndex };
}

export interface ContinuationFrame {
  kind: 'seq' | 'loop';
  blocks: any[];
  index: number;
  loopBody?: any[];
}

// Determine whether visual sprite state (heading, costume, size) is guaranteed
// dead after blocks[startIndex] before any possible read, optionally following
// enclosing control-flow continuations.
function scanVisualOutcome(
  seq: any[],
  from: number,
  plan: TargetLiftPlan,
  ownerVariant: string | null,
  procOverwriteVisual: Set<string>,
  procCleanVisual: Set<string>,
  depth = 0,
): 'dead' | 'live' | 'fallthrough' {
  if (depth > 16) return 'live';
  for (let i = from; i < seq.length; i++) {
    const b = seq[i];
    const op = b.opcode;
    if (op === 'pen.down' || op === 'pen.up' || op === 'pen.clear' || op === 'looks.hide') continue;
    if (op === 'pen.setColor' || op === 'pen.setSize' || op === 'pen.changeSize' ||
        op === 'pen.setParam' || op === 'pen.changeParam' ||
        op === 'looks.setEffect' || op === 'looks.changeEffect' || op === 'looks.clearEffects' ||
        op === 'event.broadcast' ||
        op === 'sound.start' || op === 'sound.stopAll' || op === 'sound.setVolume' ||
        op === 'sound.changeVolume' || op === 'sound.setEffect' || op === 'sound.clearEffects') {
      if (exprReadsVisualState(b.inputs)) return 'live';
      continue;
    }
    if (op === 'var.set' || op === 'list.replace' || op === 'list.add' || op === 'list.delete' || op === 'list.insert' || op === 'list.deleteAll') {
      if (exprReadsVisualState(b.inputs)) return 'live';
      continue;
    }
    if (op === 'control.stopScript') {
      if (ownerVariant) return plan.deadVisualExitProcs.has(ownerVariant) ? 'dead' : 'live';
      return plan.deadVisualAtScriptExit ? 'dead' : 'live';
    }
    if (op === 'procedures.call') {
      if (b.inputs.arguments.some(exprReadsVisualState)) return 'live';
      const v = b.inputs.variant;
      if (procOverwriteVisual.has(v)) return 'dead';
      if (procCleanVisual.has(v)) continue;
      return 'live';
    }
    if (op === 'control.if') {
      if (exprReadsVisualState(b.inputs.condition)) return 'live';
      const tRes = scanVisualOutcome(b.inputs.whenTrue.blocks, 0, plan, ownerVariant, procOverwriteVisual, procCleanVisual, depth + 1);
      if (tRes === 'live') return 'live';
      const fRes = b.inputs.whenFalse.blocks.length
        ? scanVisualOutcome(b.inputs.whenFalse.blocks, 0, plan, ownerVariant, procOverwriteVisual, procCleanVisual, depth + 1)
        : 'fallthrough';
      if (fRes === 'live') return 'live';
      if (tRes === 'dead' && fRes === 'dead') return 'dead';
      continue;
    }
    if (op === 'control.repeat' || op === 'control.while') {
      if (op === 'control.repeat' && exprReadsVisualState(b.inputs.times)) return 'live';
      if (op === 'control.while' && exprReadsVisualState(b.inputs.condition)) return 'live';
      // Loop might execute 0 times, so it cannot establish 'dead' on its own,
      // but we must ensure the loop body doesn't read visual state first.
      const bodyRes = scanVisualOutcome(b.inputs.do.blocks, 0, plan, ownerVariant, procOverwriteVisual, procCleanVisual, depth + 1);
      if (bodyRes === 'live') return 'live';
      continue;
    }
    if (op === 'control.forever') {
      const bodyRes = scanVisualOutcome(b.inputs.do.blocks, 0, plan, ownerVariant, procOverwriteVisual, procCleanVisual, depth + 1);
      if (bodyRes === 'live') return 'live';
      return 'dead';
    }
    return 'live';
  }
  return 'fallthrough';
}

function visualStateDeadAfter(
  blocks: any[],
  startIndex: number,
  plan: TargetLiftPlan,
  ownerVariant: string | null,
  procOverwriteVisual: Set<string>,
  procCleanVisual: Set<string>,
  continuations: ContinuationFrame[] = [],
): boolean {
  function checkCont(contIdx: number): boolean {
    if (contIdx < 0) {
      if (ownerVariant) return plan.deadVisualExitProcs.has(ownerVariant);
      return plan.deadVisualAtScriptExit;
    }
    const frame = continuations[contIdx];
    if (frame.kind === 'loop' && frame.loopBody) {
      // On loop back-edge, entering loopBody[0] must not read visual state before overwrite.
      const backRes = scanVisualOutcome(frame.loopBody, 0, plan, ownerVariant, procOverwriteVisual, procCleanVisual);
      if (backRes === 'live') return false;
      if (backRes === 'fallthrough') {
        // Loop body falls through without overwriting -> only safe if after-loop is also dead.
        const afterRes = scanVisualOutcome(frame.blocks, frame.index, plan, ownerVariant, procOverwriteVisual, procCleanVisual);
        if (afterRes === 'live') return false;
        if (afterRes === 'dead') return true;
        return checkCont(contIdx - 1);
      }
      // backRes === 'dead': also check exiting the loop.
    }
    const res = scanVisualOutcome(frame.blocks, frame.index, plan, ownerVariant, procOverwriteVisual, procCleanVisual);
    if (res === 'live') return false;
    if (res === 'dead') return true;
    return checkCont(contIdx - 1);
  }

  const outcome = scanVisualOutcome(blocks, startIndex, plan, ownerVariant, procOverwriteVisual, procCleanVisual);
  if (outcome === 'dead') return true;
  if (outcome === 'fallthrough') return checkCont(continuations.length - 1);
  return false;
}

function isPureColorSeq(seq: any[], depth = 0): boolean {
  if (depth > 8) return false;
  for (const s of seq) {
    const op = s.opcode;
    if (op === 'pen.up' || op === 'pen.down' || op === 'pen.clear' || op === 'looks.hide') continue;
    if (op === 'pen.setColor' || op === 'pen.setSize' || op === 'pen.changeSize' ||
        op === 'pen.setParam' || op === 'pen.changeParam' ||
        op === 'looks.setEffect' || op === 'looks.changeEffect' || op === 'looks.clearEffects' ||
        op === 'var.set') {
      if (exprReadsVisualState(s.inputs)) return false;
      continue;
    }
    if (op === 'control.if') {
      if (exprReadsVisualState(s.inputs.condition)) return false;
      if (!isPureColorSeq(s.inputs.whenTrue.blocks, depth + 1)) return false;
      if (!isPureColorSeq(s.inputs.whenFalse.blocks, depth + 1)) return false;
      continue;
    }
    return false;
  }
  return true;
}

function bodyOverwritesVisualBeforeRead(body: any[], procOverwriteVisual: Set<string>): boolean {
  for (const b of body) {
    const op = b.opcode;
    if (op === 'pen.up' || op === 'pen.down' || op === 'pen.clear' || op === 'looks.hide') continue;
    if (op === 'pen.setColor' || op === 'pen.setSize' || op === 'pen.changeSize' ||
        op === 'pen.setParam' || op === 'pen.changeParam' ||
        op === 'looks.setEffect' || op === 'looks.changeEffect' || op === 'looks.clearEffects' ||
        op === 'var.set') {
      if (exprReadsVisualState(b.inputs)) return false;
      continue;
    }
    if (op === 'procedures.call') {
      if (b.inputs.arguments.some(exprReadsVisualState)) return false;
      return procOverwriteVisual.has(b.inputs.variant);
    }
    if (op === 'control.if') {
      if (exprReadsVisualState(b.inputs.condition)) return false;
      const tOk = bodyOverwritesVisualBeforeRead(b.inputs.whenTrue.blocks, procOverwriteVisual);
      const fOk = b.inputs.whenFalse.blocks.length
        ? bodyOverwritesVisualBeforeRead(b.inputs.whenFalse.blocks, procOverwriteVisual)
        : false;
      if (tOk && fOk) return true;
      // If branch only does side-effect-free visual-safe ops (including nested color ifs), allow continuing past it.
      if (isPureColorSeq(b.inputs.whenTrue.blocks) && isPureColorSeq(b.inputs.whenFalse.blocks)) continue;
      return false;
    }
    return false;
  }
  return false;
}

// Prove that a target starts hidden and is guaranteed hidden at every yield,
// broadcast/clone boundary, and script exit so its visual state cannot be
// observed on screen between scripts or frames.
function isTargetHiddenBetweenScripts(target: any): boolean {
  if (target.visible) return false;
  const YIELD_OR_ESCAPE = new Set([
    'control.wait', 'control.waitUntil', 'event.broadcastAndWait',
    'sound.playUntilDone', 'control.createClone', 'sensing.askAndWait',
  ]);
  // Greatest fixed point: procedures that preserve hidden=true from entry to exit
  // and never yield/escape while visible.
  const hiddenPreservingProcs = new Set<string>(target.procedures.map((p: any) => p.variant));
  const checkSeq = (seq: any[], startVis: boolean, allowedProcs: Set<string>, depth = 0): { ok: boolean; vis: boolean } => {
    if (depth > 16) return { ok: false, vis: true };
    let vis = startVis;
    for (const b of seq) {
      const op = b.opcode;
      if (op === 'looks.show') {
        vis = true;
      } else if (op === 'looks.hide') {
        vis = false;
      } else if (op === 'control.stopScript') {
        if (vis) return { ok: false, vis: true };
        return { ok: true, vis: false };
      } else if (YIELD_OR_ESCAPE.has(op)) {
        if (vis) return { ok: false, vis: true };
      } else if (op === 'procedures.call') {
        if (vis || !allowedProcs.has(b.inputs.variant)) return { ok: false, vis: true };
      } else if (op === 'control.if') {
        const t = checkSeq(b.inputs.whenTrue.blocks, vis, allowedProcs, depth + 1);
        if (!t.ok) return { ok: false, vis: true };
        const f = b.inputs.whenFalse.blocks.length
          ? checkSeq(b.inputs.whenFalse.blocks, vis, allowedProcs, depth + 1)
          : { ok: true, vis };
        if (!f.ok) return { ok: false, vis: true };
        vis = t.vis || f.vis;
      } else if (op === 'control.repeat' || op === 'control.while' || op === 'control.forever') {
        if (vis) return { ok: false, vis: true };
        const body = checkSeq(b.inputs.do.blocks, false, allowedProcs, depth + 1);
        if (!body.ok || body.vis) return { ok: false, vis: true };
        vis = false;
      }
    }
    return { ok: true, vis };
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of target.procedures) {
      if (!hiddenPreservingProcs.has(p.variant)) continue;
      const res = checkSeq(p.body || [], false, hiddenPreservingProcs);
      if (!res.ok || res.vis) {
        hiddenPreservingProcs.delete(p.variant);
        changed = true;
      }
    }
  }
  for (const s of target.scripts) {
    const res = checkSeq(s.body || [], false, hiddenPreservingProcs);
    if (!res.ok || res.vis) return false;
  }
  return true;
}

export function analyzeTargetLift(target: any, externallyObserved: boolean, freeProcs: Set<string>, enabled: boolean): TargetLiftPlan {
  const positioners = new Map<string, PositionerInfo>();
  const movers = new Map<string, MoverInfo>();
  const deadInitialTurns = new Map<string, number>();
  const procOverwriteVisual = new Set<string>();
  const procCleanEntry = new Set<string>();
  const deadVisualExitProcs = new Set<string>();
  const plan: TargetLiftPlan = {
    enabled,
    externallyObserved,
    deadVisualAtScriptExit: false,
    positioners,
    movers,
    deadInitialTurns,
    procOverwriteVisual,
    procCleanEntry,
    deadVisualExitProcs,
    usedPosVariants: new Set(),
    usedPosDirVariants: new Set(),
    usedSegVariants: new Set(),
    usedSegVisVariants: new Set(),
    usedMoverPosVariants: new Set(),
  };
  if (!enabled || target.stage) return plan;

  for (const p of target.procedures) {
    const turn = detectDeadInitialTurn(p.body);
    if (turn !== null) deadInitialTurns.set(p.variant, turn);
    const pos = analyzePositioner(p, freeProcs);
    if (pos) positioners.set(p.variant, pos);
  }
  for (const p of target.procedures) {
    const mover = analyzeMover(p, freeProcs, positioners);
    if (mover) movers.set(p.variant, mover);
  }

  // Build set of procedures that unconditionally overwrite (direction, size, costume)
  // before reading them (least fixed point).
  for (const [v, info] of positioners) {
    if (info.hasDirection && info.hasSize && info.hasCostume) procOverwriteVisual.add(v);
  }
  for (const [v, m] of movers) {
    if (procOverwriteVisual.has(m.positionerVariant)) procOverwriteVisual.add(v);
  }
  let ovChanged = true;
  while (ovChanged) {
    ovChanged = false;
    for (const p of target.procedures) {
      if (procOverwriteVisual.has(p.variant) || !p.body?.length) continue;
      if (bodyOverwritesVisualBeforeRead(p.body, procOverwriteVisual)) {
        procOverwriteVisual.add(p.variant);
        ovChanged = true;
      }
    }
  }

  // Greatest fixed point of procedures that never read visual state before
  // overwriting it (safe to pass through when checking visual liveness).
  for (const p of target.procedures) procCleanEntry.add(p.variant);
  let cleanChanged = true;
  while (cleanChanged) {
    cleanChanged = false;
    for (const p of target.procedures) {
      if (!procCleanEntry.has(p.variant)) continue;
      if (procOverwriteVisual.has(p.variant)) continue;
      const res = scanVisualOutcome(p.body || [], 0, plan, null, procOverwriteVisual, procCleanEntry);
      if (res === 'live') {
        procCleanEntry.delete(p.variant);
        cleanChanged = true;
      }
    }
  }

  // A sprite whose visual state is unobserved externally, that stays hidden across
  // all script boundaries and yields, and whose scripts never read visual state
  // before overwriting it has dead visual state at every script exit.
  if (!externallyObserved && isTargetHiddenBetweenScripts(target)) {
    const allScriptsClean = target.scripts.every((s: any) =>
      scanVisualOutcome(s.body || [], 0, plan, null, procOverwriteVisual, procCleanEntry) !== 'live');
    if (allScriptsClean) {
      plan.deadVisualAtScriptExit = true;
    }
  }

  // A procedure's exit has dead visual state if:
  // - this sprite's visual/position state is not externally observed
  // - every call site to this procedure in the target has dead visual state after it
  //   (following enclosing if/repeat continuations and script exits when deadVisualAtScriptExit)
  if (!externallyObserved) {
    const callSites = new Map<string, { blocks: any[]; index: number; owner: string | null; conts: ContinuationFrame[] }[]>();
    function collectCalls(blocks: any[], owner: string | null, conts: ContinuationFrame[]) {
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (b.opcode === 'procedures.call') {
          const list = callSites.get(b.inputs.variant) || [];
          list.push({ blocks, index: i, owner, conts: conts.slice() });
          callSites.set(b.inputs.variant, list);
        }
        if (b.opcode === 'control.if') {
          const nextConts: ContinuationFrame[] = [...conts, { kind: 'seq', blocks, index: i + 1 }];
          if (b.inputs?.whenTrue?.blocks) collectCalls(b.inputs.whenTrue.blocks, owner, nextConts);
          if (b.inputs?.whenFalse?.blocks) collectCalls(b.inputs.whenFalse.blocks, owner, nextConts);
        } else if (b.opcode === 'control.repeat' || b.opcode === 'control.while') {
          const loopConts: ContinuationFrame[] = [...conts, { kind: 'loop', blocks, index: i + 1, loopBody: b.inputs?.do?.blocks || [] }];
          if (b.inputs?.do?.blocks) collectCalls(b.inputs.do.blocks, owner, loopConts);
        } else if (b.opcode === 'control.forever') {
          const loopConts: ContinuationFrame[] = [{ kind: 'loop', blocks: [], index: 0, loopBody: b.inputs?.do?.blocks || [] }];
          if (b.inputs?.do?.blocks) collectCalls(b.inputs.do.blocks, owner, loopConts);
        } else {
          for (const key of ['do', 'whenTrue', 'whenFalse']) {
            if (b.inputs?.[key]?.blocks) collectCalls(b.inputs[key].blocks, owner, []);
          }
        }
      }
    }
    for (const s of target.scripts) collectCalls(s.body, null, []);
    for (const p of target.procedures) collectCalls(p.body, p.variant, []);

    // Greatest fixed point over all called procedures.
    for (const p of target.procedures) {
      if (callSites.has(p.variant)) deadVisualExitProcs.add(p.variant);
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const v of [...deadVisualExitProcs]) {
        const sites = callSites.get(v) || [];
        const ok = sites.every(({ blocks, index, owner, conts }) =>
          visualStateDeadAfter(blocks, index + 1, plan, owner, procOverwriteVisual, procCleanEntry, conts));
        if (!ok) {
          deadVisualExitProcs.delete(v);
          changed = true;
        }
      }
    }
  }

  return plan;
}

export function canUsePositionerPos(
  blocks: any[],
  index: number,
  callBlock: any,
  plan: TargetLiftPlan,
  ownerVariant: string | null,
  continuations: ContinuationFrame[] = [],
): PositionerInfo | null {
  if (!plan.enabled || !callBlock || callBlock.opcode !== 'procedures.call') return null;
  const info = plan.positioners.get(callBlock.inputs.variant);
  if (!info || info.stampParamIndex === -2) return null;
  if (info.stampParamIndex >= 0) {
    const stampArg = callBlock.inputs.arguments[info.stampParamIndex];
    if (!isConstNotEqual(stampArg, info.stampRequiredValue)) return null;
  }

  const dead = visualStateDeadAfter(blocks, index + 1, plan, ownerVariant, plan.procOverwriteVisual, plan.procCleanEntry, continuations);
  if (!dead) return null;
  plan.usedPosVariants.add(info.variant);
  return info;
}

export function canSinkPositionerIntoIf(
  blocks: any[],
  index: number,
  callBlock: any,
  plan: TargetLiftPlan,
  ownerVariant: string | null,
  continuations: ContinuationFrame[] = [],
  procVarWrites?: Set<string>,
): { info: PositionerInfo; trueDead: boolean; falseDead: boolean } | null {
  if (!plan.enabled || !callBlock || callBlock.opcode !== 'procedures.call') return null;
  if (index + 1 >= blocks.length) return null;
  const next = blocks[index + 1];
  if (next.opcode !== 'control.if') return null;
  const info = plan.positioners.get(callBlock.inputs.variant);
  if (!info || info.stampParamIndex === -2) return null;
  if (info.stampParamIndex >= 0) {
    const stampArg = callBlock.inputs.arguments[info.stampParamIndex];
    if (!isConstNotEqual(stampArg, info.stampRequiredValue)) return null;
  }
  const cond = next.inputs.condition;
  if (exprReadsVisualState(cond) || exprReadsPosOrDir(cond)) return null;
  if (procVarWrites && procVarWrites.size > 0 &&
      hasOpcode(cond, (op, n) => op === 'var.read' && procVarWrites.has(n.inputs?.variable?.id))) {
    return null;
  }
  const nextConts: ContinuationFrame[] = [...continuations, { kind: 'seq', blocks, index: index + 2 }];
  const tBlocks = next.inputs?.whenTrue?.blocks || [];
  const fBlocks = next.inputs?.whenFalse?.blocks || [];
  const trueDead = visualStateDeadAfter(tBlocks, 0, plan, ownerVariant, plan.procOverwriteVisual, plan.procCleanEntry, nextConts);
  const falseDead = visualStateDeadAfter(fBlocks, 0, plan, ownerVariant, plan.procOverwriteVisual, plan.procCleanEntry, nextConts);
  if (!trueDead && !falseDead) return null;
  plan.usedPosVariants.add(info.variant);
  return { info, trueDead, falseDead };
}

export function canUseMoverPos(
  blocks: any[],
  index: number,
  callBlock: any,
  plan: TargetLiftPlan,
  ownerVariant: string | null,
  continuations: ContinuationFrame[] = [],
): MoverInfo | null {
  if (!plan.enabled || !callBlock || callBlock.opcode !== 'procedures.call') return null;
  const mv = plan.movers.get(callBlock.inputs.variant);
  if (!mv) return null;
  const dead = visualStateDeadAfter(blocks, index + 1, plan, ownerVariant, plan.procOverwriteVisual, plan.procCleanEntry, continuations);
  if (!dead) return null;
  plan.usedMoverPosVariants.add(mv.variant);
  plan.usedPosVariants.add(mv.positionerVariant);
  return mv;
}

export function matchProcSegment(
  blocks: any[],
  index: number,
  plan: TargetLiftPlan,
  ownerVariant: string | null,
  continuations: ContinuationFrame[] = [],
): ProcSegmentMatch | null {
  if (!plan.enabled) return null;
  if (index + 2 >= blocks.length) return null;
  if (blocks[index].opcode !== 'pen.down') return null;
  const mid = blocks[index + 1];
  if (mid.opcode !== 'procedures.call') return null;
  const mover = plan.movers.get(mid.inputs.variant);
  if (!mover) return null;
  if (blocks[index + 2].opcode !== 'pen.up') return null;

  const deadAfter = visualStateDeadAfter(blocks, index + 3, plan, ownerVariant, plan.procOverwriteVisual, plan.procCleanEntry, continuations);
  if (deadAfter) {
    plan.usedSegVariants.add(mover.variant);
    plan.usedPosVariants.add(mover.positionerVariant);
  } else {
    plan.usedSegVisVariants.add(mover.variant);
    plan.usedPosVariants.add(mover.positionerVariant);
  }
  return {
    endIndex: index + 2,
    callBlock: mid,
    mover,
    visualDeadAfter: deadAfter,
  };
}

// Match `pen.down` followed by a nested exhaustive `control.if` decision tree
// where EVERY branch executes exactly one `mover` call (drawing a single segment)
// and then lifts the pen (either immediately inside the branch or right after the tree).
// Leaves with dead visual state afterward use `__seg`; leaves that may exit with live
// visual state use `__seg_vis` (segment intent without dropping heading/costume/size).
export function matchPenDownTree(
  blocks: any[],
  index: number,
  plan: TargetLiftPlan,
  ownerVariant: string | null,
  continuations: ContinuationFrame[] = [],
): PenDownTreeMatch | null {
  if (!plan.enabled) return null;
  if (index + 1 >= blocks.length) return null;
  if (blocks[index].opcode !== 'pen.down') return null;
  const tree = blocks[index + 1];
  if (tree.opcode !== 'control.if') return null;

  const hasTrailingPenUp = index + 2 < blocks.length && blocks[index + 2].opcode === 'pen.up';
  const tailStart = hasTrailingPenUp ? index + 3 : index + 2;
  const tailDead = visualStateDeadAfter(blocks, tailStart, plan, ownerVariant, plan.procOverwriteVisual, plan.procCleanEntry, continuations);

  // Confirm that if a branch omits an in-branch pen.up, an enclosing pen.up
  // follows with no intervening pen/motion ops.
  function hasEnclosingPenUp(seq: any[], from: number, conts: ContinuationFrame[], ci: number): boolean {
    for (let i = from; i < seq.length; i++) {
      const op = seq[i].opcode;
      if (op === 'pen.up') return true;
      if (op === 'looks.clearEffects' || op === 'var.set') continue;
      return false;
    }
    if (ci >= 0 && conts[ci].kind === 'seq') {
      return hasEnclosingPenUp(conts[ci].blocks, conts[ci].index, conts, ci - 1);
    }
    return false;
  }
  const outerHasPenUp = hasTrailingPenUp || hasEnclosingPenUp(blocks, index + 2, continuations, continuations.length - 1);

  const segCalls = new Map<any, '__seg' | '__seg_vis'>();
  const skipPenUps = new Set<any>();
  const usedDeadMovers = new Set<MoverInfo>();
  const usedVisMovers = new Set<MoverInfo>();

  function checkBranch(seq: any[]): boolean {
    if (!seq.length) return false; // Must be exhaustive; empty branch would draw a dot!
    if (seq.length === 1 && seq[0].opcode === 'control.if') {
      const n = seq[0];
      if (!n.inputs.whenTrue.blocks.length || !n.inputs.whenFalse.blocks.length) return false;
      if (hasOpcode(n.inputs.condition, op => op === 'procedures.call' || op.startsWith('pen.'))) return false;
      return checkBranch(n.inputs.whenTrue.blocks) && checkBranch(n.inputs.whenFalse.blocks);
    }
    let k = 0;
    while (k < seq.length && seq[k].opcode === 'var.set') {
      if (hasOpcode(seq[k].inputs, op => op === 'procedures.call' || op.startsWith('pen.'))) return false;
      k++;
    }
    if (k >= seq.length) return false;
    const call = seq[k];
    if (call.opcode !== 'procedures.call') return false;
    const mv = plan.movers.get(call.inputs.variant);
    if (!mv) return false;
    if (call.inputs.arguments.some(arg => hasOpcode(arg, op => op === 'procedures.call' || op.startsWith('pen.')))) return false;

    const rest = seq.slice(k + 1);
    if (rest.length === 0) {
      if (!outerHasPenUp) return false;
      const suffix = tailDead ? '__seg' : '__seg_vis';
      segCalls.set(call, suffix);
      (tailDead ? usedDeadMovers : usedVisMovers).add(mv);
      return true;
    }
    if (rest[0].opcode === 'pen.up') {
      const restDead = visualStateDeadAfter(seq, k + 2, plan, ownerVariant, plan.procOverwriteVisual, plan.procCleanEntry,
        [...continuations, { kind: 'seq', blocks, index: tailStart }]);
      const suffix = restDead ? '__seg' : '__seg_vis';
      segCalls.set(call, suffix);
      skipPenUps.add(rest[0]);
      (restDead ? usedDeadMovers : usedVisMovers).add(mv);
      return true;
    }
    return false;
  }

  if (!tree.inputs.whenTrue.blocks.length || !tree.inputs.whenFalse.blocks.length) return null;
  if (hasOpcode(tree.inputs.condition, op => op === 'procedures.call' || op.startsWith('pen.'))) return null;
  if (!checkBranch(tree.inputs.whenTrue.blocks) || !checkBranch(tree.inputs.whenFalse.blocks)) return null;
  if (!segCalls.size) return null;

  for (const mv of usedDeadMovers) {
    plan.usedSegVariants.add(mv.variant);
    plan.usedPosVariants.add(mv.positionerVariant);
  }
  for (const mv of usedVisMovers) {
    plan.usedSegVisVariants.add(mv.variant);
    plan.usedPosVariants.add(mv.positionerVariant);
  }
  return {
    endIndex: hasTrailingPenUp ? index + 2 : index + 1,
    treeBlock: tree,
    segCalls,
    skipPenUps,
  };
}

// Match direct block-level segment intent:
//   [optional prefix: setXY, setDirection, switchCostume, setSize, setEffect, pen.setColor/Size/Param]
//   pen.down
//   1..N pure moves (motion.step, motion.setXY, motion.changeX/Y, motion.setX/Y)
//   pen.up
//   [optional suffix: pen.stamp]
export function matchDirectSegment(
  blocks: any[],
  index: number,
  plan: TargetLiftPlan,
  ownerVariant: string | null,
): DirectSegmentMatch | null {
  if (!plan.enabled) return null;
  let i = index;
  const prefixOps: any[] = [];
  let startX: any = null;
  let startY: any = null;
  let direction: any = null;
  let costume: any = null;
  let size: any = null;

  const prefixAllowed = new Set([
    'motion.setXY', 'motion.setX', 'motion.setY', 'motion.setDirection',
    'looks.switchCostume', 'looks.setSize', 'looks.setEffect', 'looks.changeEffect', 'looks.clearEffects',
    'pen.setColor', 'pen.setSize', 'pen.changeSize', 'pen.setParam', 'pen.changeParam',
  ]);

  while (i < blocks.length && blocks[i].opcode !== 'pen.down') {
    const b = blocks[i];
    if (!prefixAllowed.has(b.opcode)) return null;
    if (exprReadsPosOrDir(b.inputs)) return null;
    if (b.opcode === 'motion.setXY') {
      startX = b.inputs.x;
      startY = b.inputs.y;
    } else if (b.opcode === 'motion.setX') {
      startX = b.inputs.x;
    } else if (b.opcode === 'motion.setY') {
      startY = b.inputs.y;
    } else if (b.opcode === 'motion.setDirection') {
      direction = b.inputs.direction;
    } else if (b.opcode === 'looks.switchCostume') {
      costume = b.inputs.costume;
    } else if (b.opcode === 'looks.setSize') {
      size = b.inputs.size;
    } else {
      prefixOps.push(b);
    }
    i++;
  }
  if (i >= blocks.length || blocks[i].opcode !== 'pen.down') return null;
  // Require at least startX & startY both set or both unset so we don't partially mix.
  if ((startX === null) !== (startY === null)) return null;
  i++; // consume pen.down

  const moveAllowed = new Set([
    'motion.step', 'motion.setXY', 'motion.changeX', 'motion.changeY', 'motion.setX', 'motion.setY',
  ]);
  const moves: any[] = [];
  while (i < blocks.length && moveAllowed.has(blocks[i].opcode)) {
    const b = blocks[i];
    if (exprReadsPosOrDir(b.inputs)) return null;
    moves.push(b);
    i++;
  }
  if (!moves.length) return null;
  if (i >= blocks.length || blocks[i].opcode !== 'pen.up') return null;
  let endIndex = i;
  let hasStamp = false;
  if (i + 1 < blocks.length && blocks[i + 1].opcode === 'pen.stamp') {
    hasStamp = true;
    endIndex = i + 1;
  }

  // Check if visual state (direction/costume/size) is dead after this segment (only relevant when !hasStamp).
  const visualDeadAfter = !hasStamp && !plan.externallyObserved &&
    visualStateDeadAfter(blocks, endIndex + 1, plan, ownerVariant, plan.procOverwriteVisual, plan.procCleanEntry);

  return {
    endIndex,
    prefixOps,
    startX,
    startY,
    direction,
    costume,
    size,
    moves,
    hasStamp,
    visualDeadAfter,
  };
}

// Check if a synchronous repeat/for loop body draws a single pure segment per
// iteration (no pen color/size changes, no stamps, no calls, no yields) so the
// whole loop can collect segments into a PackedVector2Array and flush once.
export function matchLoopSegmentBatch(
  loopBlocks: any[],
  willYield: boolean,
  plan: TargetLiftPlan,
): { segIndex: number; match: DirectSegmentMatch } | null {
  if (!plan.enabled || willYield || !loopBlocks.length) return null;
  let segIndex = -1;
  let found: DirectSegmentMatch | null = null;
  for (let i = 0; i < loopBlocks.length; i++) {
    const b = loopBlocks[i];
    if (b.opcode === 'var.set') {
      if (exprReadsPosOrDir(b.inputs.value)) return null;
      continue;
    }
    const m = matchDirectSegment(loopBlocks, i, plan, null);
    if (m && !found && !m.hasStamp && !m.prefixOps.length &&
        m.startX !== null && m.startY !== null && m.moves.length === 1 &&
        m.costume === null && m.size === null) {
      // Only allow direction if needed by motion.step (computed locally without mutating sprite).
      if (m.direction !== null && m.moves[0].opcode !== 'motion.step') return null;
      segIndex = i;
      found = m;
      i = m.endIndex;
      continue;
    }
    return null;
  }
  if (!found || segIndex < 0) return null;
  return { segIndex, match: found };
}

export interface PenWalkOp {
  kind: 'turn' | 'step';
  delta?: number;       // for 'turn'
  distExpr?: any;       // for 'step'
  penDown?: boolean;    // for 'step'
}

export interface PenWalkRepeatMatch {
  ops: PenWalkOp[];
  segsPerIter: number;
  endsPenDown: boolean;
}

// Match a pure synchronous repeat loop whose body only turns by constant offsets
// (net delta == 0 mod 360), steps by loop-invariant distances, and toggles pen
// down/up (e.g. scanline rectangle fill loops like proc_填充战斗框).
export function matchPenWalkRepeat(
  loopBlocks: any[],
  willYield: boolean,
  plan: TargetLiftPlan,
): PenWalkRepeatMatch | null {
  if (!plan.enabled || willYield || !loopBlocks.length) return null;
  let penDown = false;
  let sawPenDown = false;
  let netDelta = 0;
  let segsPerIter = 0;
  let steppedSinceDown = true;
  const ops: PenWalkOp[] = [];
  for (const b of loopBlocks) {
    const op = b.opcode;
    if (op === 'pen.down') {
      penDown = true;
      sawPenDown = true;
      steppedSinceDown = false;
      continue;
    }
    if (op === 'pen.up') {
      if (penDown && !steppedSinceDown) return null;
      penDown = false;
      continue;
    }
    if (op === 'motion.setDirection') {
      const d = b.inputs?.direction;
      if (!d || (d.opcode !== 'op.add' && d.opcode !== 'op.subtract')) return null;
      const unwrapNum = (n: any) => n?.opcode === 'cast.toNumber' ? n.inputs?.target : n;
      const l = unwrapNum(d.inputs?.left);
      const r = unwrapNum(d.inputs?.right);
      let delta: number | null = null;
      if (l?.opcode === 'motion.direction' && r?.opcode === 'constant' && typeof r.inputs?.value === 'number' && Number.isFinite(r.inputs.value)) {
        delta = d.opcode === 'op.add' ? r.inputs.value : -r.inputs.value;
      } else if (d.opcode === 'op.add' && r?.opcode === 'motion.direction' && l?.opcode === 'constant' && typeof l.inputs?.value === 'number' && Number.isFinite(l.inputs.value)) {
        delta = l.inputs.value;
      }
      if (delta === null) return null;
      netDelta += delta;
      ops.push({ kind: 'turn', delta });
      continue;
    }
    if (op === 'motion.step') {
      const dist = b.inputs?.steps;
      if (!dist || exprReadsPosOrDir(dist) || hasOpcode(dist, o => o === 'procedures.call' || o === 'op.random')) return null;
      if (penDown) {
        segsPerIter++;
        steppedSinceDown = true;
      }
      ops.push({ kind: 'step', distExpr: dist, penDown });
      continue;
    }
    return null;
  }
  if (!sawPenDown || segsPerIter === 0 || penDown) return null;
  if (Math.abs(netDelta % 360) > 1e-9) return null;
  return { ops, segsPerIter, endsPenDown: penDown };
}

export interface PosStrokeRepeatMatch {
  posCall: any;
  posInfo: PositionerInfo;
  penCond: any | null;        // null = always draw
  drawWhenTrue: boolean;      // true: if cond -> pen.down; false: if cond -> pass else -> pen.down
  stepExpr: any;
  trailingBlocks: any[];
}

// Match a synchronous repeat loop whose body positions with a non-stamping
// positioner procedure, optionally conditionally puts the pen down, steps once,
// lifts the pen, and updates plain variables (e.g. HP-bar scanline loops).
export function matchPosStrokeRepeat(
  blocks: any[],
  repeatIndex: number,
  loopBlocks: any[],
  willYield: boolean,
  plan: TargetLiftPlan,
  ownerVariant: string | null,
  continuations: ContinuationFrame[] = [],
): PosStrokeRepeatMatch | null {
  if (!plan.enabled || willYield || loopBlocks.length < 4) return null;
  const b0 = loopBlocks[0];
  if (b0.opcode !== 'procedures.call') return null;
  const posInfo = plan.positioners.get(b0.inputs.variant);
  if (!posInfo || posInfo.stampParamIndex === -2) return null;
  if (posInfo.stampParamIndex >= 0) {
    const stampArg = b0.inputs.arguments[posInfo.stampParamIndex];
    if (!isConstNotEqual(stampArg, posInfo.stampRequiredValue)) return null;
  }
  if (b0.inputs.arguments.some(arg => exprReadsVisualState(arg) || hasOpcode(arg, op => op === 'procedures.call'))) return null;

  const b1 = loopBlocks[1];
  let penCond: any | null = null;
  let drawWhenTrue = true;
  if (b1.opcode === 'pen.down') {
    penCond = null;
    drawWhenTrue = true;
  } else if (b1.opcode === 'control.if') {
    const wt = b1.inputs.whenTrue?.blocks || [];
    const wf = b1.inputs.whenFalse?.blocks || [];
    if (hasOpcode(b1.inputs.condition, op => op === 'procedures.call' || op.startsWith('pen.') || op.startsWith('sensing.')) ||
        exprReadsVisualState(b1.inputs.condition)) return null;
    if (wt.length === 1 && wt[0].opcode === 'pen.down' && wf.length === 0) {
      penCond = b1.inputs.condition;
      drawWhenTrue = true;
    } else if (wt.length === 0 && wf.length === 1 && wf[0].opcode === 'pen.down') {
      penCond = b1.inputs.condition;
      drawWhenTrue = false;
    } else {
      return null;
    }
  } else {
    return null;
  }

  const b2 = loopBlocks[2];
  if (b2.opcode !== 'motion.step') return null;
  if (exprReadsPosOrDir(b2.inputs.steps) || hasOpcode(b2.inputs.steps, op => op === 'procedures.call' || op === 'op.random')) return null;

  const b3 = loopBlocks[3];
  if (b3.opcode !== 'pen.up') return null;

  const trailingBlocks = loopBlocks.slice(4);
  for (const tb of trailingBlocks) {
    if (tb.opcode !== 'var.set' && tb.opcode !== 'var.change') return null;
    if (exprReadsVisualState(tb.inputs) || hasOpcode(tb.inputs, op => op === 'procedures.call')) return null;
  }

  // Visual state (costume/size) must be dead after the repeat loop.
  if (!visualStateDeadAfter(blocks, repeatIndex + 1, plan, ownerVariant, plan.procOverwriteVisual, plan.procCleanEntry, continuations)) {
    return null;
  }

  plan.usedPosVariants.add(posInfo.variant);
  plan.usedPosDirVariants.add(posInfo.variant);
  return {
    posCall: b0,
    posInfo,
    penCond,
    drawWhenTrue,
    stepExpr: b2.inputs.steps,
    trailingBlocks,
  };
}

export interface TrigCacheSpec {
  key: string; // 'var:stage:<id>' | 'var:local:<id>' | 'sub90:arg:<idx>' | 'sub90:var:<scope>:<id>'
  slotKey: string; // actor-wide slot key (shares sub90 across procs!)
  kind: 'var' | 'sub90_arg' | 'sub90_var';
  variable?: any;
  argIndex?: number;
  afterBlock?: any; // top-level var.set block after which to refresh (for single-write sub90_var)
  slot: number;
  nativeTrig: boolean;
}

export function trigExprKey(argNode: any): { key: string; slotKey: string; kind: 'var' | 'sub90_arg' | 'sub90_var'; variable?: any; argIndex?: number } | null {
  if (!argNode || typeof argNode !== 'object') return null;
  const unwrap = (n: any): any => (n?.opcode === 'cast.toNumber' ? unwrap(n.inputs?.target) : n);
  const inner = unwrap(argNode);
  if (!inner || typeof inner !== 'object') return null;
  if (inner.opcode === 'var.get' && inner.inputs?.variable) {
    const v = inner.inputs.variable;
    const vk = (v.scope === 'stage' ? 'stage:' : 'local:') + String(v.id);
    return { key: 'var:' + vk, slotKey: 'var:' + vk, kind: 'var', variable: v };
  }
  if (inner.opcode === 'op.subtract') {
    const left = unwrap(inner.inputs?.left);
    const right = unwrap(inner.inputs?.right);
    if (left?.opcode === 'constant' && Number(left.inputs?.value) === 90) {
      if (right?.opcode === 'procedures.argument' && typeof right.inputs?.index === 'number') {
        const idx = right.inputs.index;
        return { key: `sub90:arg:${idx}`, slotKey: `sub90:arg:${idx}`, kind: 'sub90_arg', argIndex: idx };
      }
      if (right?.opcode === 'var.get' && right.inputs?.variable) {
        const v = right.inputs.variable;
        const vk = (v.scope === 'stage' ? 'stage:' : 'local:') + String(v.id);
        return { key: 'sub90:var:' + vk, slotKey: 'sub90:var:' + vk, kind: 'sub90_var', variable: v };
      }
    }
  }
  return null;
}

// Find scalar variables or (90 - arg/var) expressions that are passed to BOTH
// op.cos and op.sin inside a procedure, eligible for a 1-slot exact
// floating-point equality cache on the actor.
export function findTrigCacheVars(
  procBody: any[],
  isNativeTrig: (node: any) => boolean,
  procEffects?: Map<string, { written: Set<string>; unsafe: boolean }>,
): Map<string, TrigCacheSpec> {
  const writeCount = new Map<string, number>();
  const topWriteBlock = new Map<string, any>();
  const topWriteIdx = new Map<string, number>();
  const calleeWritten = new Set<string>();
  let hasUnsafeCall = false;

  type TrigRec = {
    info: NonNullable<ReturnType<typeof trigExprKey>>;
    native: boolean;
    mixed: boolean;
    firstTopIdx: number;
  };
  const cosNodes = new Map<string, TrigRec>();
  const sinNodes = new Map<string, TrigRec>();

  function varKey(v: any): string {
    return (v.scope === 'stage' ? 'stage:' : 'local:') + String(v.id);
  }
  function record(map: Map<string, TrigRec>, info: NonNullable<ReturnType<typeof trigExprKey>>, native: boolean, topIdx: number) {
    const prev = map.get(info.key);
    if (!prev) map.set(info.key, { info, native, mixed: false, firstTopIdx: topIdx });
    else {
      if (prev.native !== native) prev.mixed = true;
      if (topIdx < prev.firstTopIdx) prev.firstTopIdx = topIdx;
    }
  }
  function walk(node: any, topIdx: number, isTopLevel: boolean) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((n) => walk(n, topIdx, false)); return; }
    if ((node.opcode === 'var.set' || node.opcode === 'var.change' || node.opcode === 'control.for') && node.inputs?.variable) {
      const vk = varKey(node.inputs.variable);
      writeCount.set(vk, (writeCount.get(vk) || 0) + 1);
      if (isTopLevel && node.opcode === 'var.set') {
        topWriteBlock.set(vk, node);
        topWriteIdx.set(vk, topIdx);
      }
    } else if (node.opcode === 'procedures.call') {
      const pe = procEffects?.get(node.inputs?.variant);
      if (!pe || pe.unsafe) hasUnsafeCall = true;
      else for (const id of pe.written) calleeWritten.add(id);
    } else if (node.opcode === 'op.cos') {
      const info = trigExprKey(node.inputs?.value);
      if (info) record(cosNodes, info, isNativeTrig(node), topIdx);
    } else if (node.opcode === 'op.sin') {
      const info = trigExprKey(node.inputs?.value);
      if (info) record(sinNodes, info, isNativeTrig(node), topIdx);
    }
    for (const val of Object.values(node)) walk(val, topIdx, false);
  }
  if (Array.isArray(procBody)) {
    for (let i = 0; i < procBody.length; i++) walk(procBody[i], i, true);
  } else {
    walk(procBody, 0, false);
  }

  const result = new Map<string, TrigCacheSpec>();
  let slot = 0;
  for (const [key, c] of cosNodes) {
    const s = sinNodes.get(key);
    if (!s || c.mixed || s.mixed || c.native !== s.native) continue;
    let afterBlock: any = undefined;
    if (c.info.kind !== 'sub90_arg') {
      const v = c.info.variable;
      const vk = varKey(v);
      const writes = writeCount.get(vk) || 0;
      if (hasUnsafeCall || calleeWritten.has(String(v.id))) continue;
      if (writes > 1) continue;
      if (writes === 1) {
        if (c.info.kind !== 'sub90_var') continue;
        const wBlock = topWriteBlock.get(vk);
        const wIdx = topWriteIdx.get(vk);
        if (!wBlock || wIdx === undefined) continue;
        const firstRead = Math.min(c.firstTopIdx, s.firstTopIdx);
        if (firstRead <= wIdx) continue;
        afterBlock = wBlock;
      }
    }
    slot++;
    result.set(key, {
      key,
      slotKey: c.info.slotKey,
      kind: c.info.kind,
      variable: c.info.variable,
      argIndex: c.info.argIndex,
      afterBlock,
      slot,
      nativeTrig: c.native,
    });
  }
  return result;
}
