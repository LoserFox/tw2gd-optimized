import twEnums from 'scratch-vm/src/compiler/enums.js';
const { InputType } = twEnums;

const MAX_CLONES_PER_PROC = 12;
const MAX_PASSES = 6;

function isSimpleConst(val: any): boolean {
  if (typeof val === 'boolean') return true;
  if (typeof val === 'number') return Number.isFinite(val);
  if (typeof val === 'string') return val.length <= 64 && /^[\x20-\x7e]*$/.test(val);
  return false;
}

function scratchToNumber(v: any): number | null {
  if (typeof v === 'number') return Number.isNaN(v) ? 0 : v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (trimmed === '') return 0;
    const n = Number(trimmed);
    return Number.isNaN(n) ? 0 : n;
  }
  return null;
}

function scratchEqualConst(a: any, b: any): boolean | null {
  if (!isSimpleConst(a) || !isSimpleConst(b)) return null;
  const parseNum = (v: any): number => {
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'string') {
      if (v.trim() === '') return NaN;
      return Number(v);
    }
    return NaN;
  };
  const na = parseNum(a);
  const nb = parseNum(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na === nb;
  return String(a).toLowerCase() === String(b).toLowerCase();
}

function isPureExpr(node: any): boolean {
  if (!node || typeof node !== 'object') return true;
  if (Array.isArray(node)) return node.every(isPureExpr);
  const op = node.opcode;
  if (op === 'procedures.call' || op === 'op.random' || op === 'compat') return false;
  if (op === 'list.get') {
    const idx = node.inputs?.index;
    if (idx?.opcode === 'constant' && (idx.inputs?.value === 'random' || idx.inputs?.value === 'any')) return false;
  }
  return Object.values(node).every(isPureExpr);
}

function extractConstNode(node: any): any | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if (node.opcode === 'constant' && isSimpleConst(node.inputs?.value)) {
    return node.inputs.value;
  }
  if (node.opcode === 'cast.toNumber') {
    const inner = extractConstNode(node.inputs?.target);
    if (inner !== undefined) {
      const n = scratchToNumber(inner);
      if (n !== null && Number.isFinite(n)) return n;
    }
  }
  if (node.opcode === 'cast.toString') {
    const inner = extractConstNode(node.inputs?.target);
    if (typeof inner === 'string') return inner;
    if (typeof inner === 'number' && Number.isSafeInteger(inner)) return String(inner);
  }
  return undefined;
}

function constNode(val: any): any {
  let type = InputType.ANY;
  if (typeof val === 'number') type = InputType.NUMBER;
  else if (typeof val === 'string') type = InputType.STRING;
  else if (typeof val === 'boolean') type = InputType.BOOLEAN;
  return { opcode: 'constant', inputs: { value: val }, type };
}

function cloneAst<T>(node: T): T {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(cloneAst) as unknown as T;
  const out: any = {};
  for (const [k, v] of Object.entries(node)) {
    // Preserve variable / list descriptor identity objects untouched.
    if (k === 'variable' || k === 'list') out[k] = v;
    else out[k] = cloneAst(v);
  }
  return out;
}

function hasSelfCall(blocks: any[], variant: string): boolean {
  function walk(node: any): boolean {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(walk);
    if (node.opcode === 'procedures.call' && node.inputs?.variant === variant) return true;
    return Object.values(node).some(walk);
  }
  return walk(blocks);
}

// Substitute constant arguments, remap surviving argument indices, and fold
// constant conditions/branches/equal-bound randoms. Returns { body, simplified }.
function specializeBody(
  body: any[],
  constMap: Map<number, any>,
  indexRemap: Map<number, number>,
): { body: any[]; simplified: boolean } {
  let simplified = false;

  function foldExpr(node: any): any {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(foldExpr);
    const op = node.opcode;
    if (!op) {
      const out: any = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = (k === 'variable' || k === 'list') ? v : foldExpr(v);
      }
      return out;
    }
    if (op === 'procedures.argument') {
      const idx = node.inputs.index;
      if (constMap.has(idx)) {
        return constNode(constMap.get(idx));
      }
      const nextIdx = indexRemap.get(idx);
      return { ...node, inputs: { ...node.inputs, index: nextIdx ?? idx } };
    }
    const newInputs: any = {};
    for (const [k, v] of Object.entries(node.inputs || {})) {
      if (k === 'variable' || k === 'list') newInputs[k] = v;
      else if (k === 'whenTrue' || k === 'whenFalse' || k === 'do') {
        newInputs[k] = v && typeof v === 'object' ? { ...v, blocks: foldBlocks((v as any).blocks || []) } : v;
      } else {
        newInputs[k] = foldExpr(v);
      }
    }
    const rebuilt = { ...node, inputs: newInputs };

    if (op === 'cast.toNumber') {
      const cv = extractConstNode(newInputs.target);
      if (cv !== undefined) {
        const n = scratchToNumber(cv);
        if (n !== null && Number.isFinite(n)) return constNode(n);
      }
    }
    if (op === 'op.add' || op === 'op.subtract' || op === 'op.multiply') {
      const lv = extractConstNode(newInputs.left);
      const rv = extractConstNode(newInputs.right);
      if (lv !== undefined && rv !== undefined) {
        const ln = scratchToNumber(lv);
        const rn = scratchToNumber(rv);
        if (ln !== null && rn !== null && Number.isFinite(ln) && Number.isFinite(rn)) {
          const res = op === 'op.add' ? ln + rn : op === 'op.subtract' ? ln - rn : ln * rn;
          if (Number.isFinite(res)) return constNode(res);
        }
      }
    }
    if (op === 'op.equals') {
      const lv = extractConstNode(newInputs.left);
      const rv = extractConstNode(newInputs.right);
      if (lv !== undefined && rv !== undefined) {
        const eq = scratchEqualConst(lv, rv);
        if (eq !== null) {
          simplified = true;
          return constNode(eq);
        }
      }
    }
    if (op === 'op.not') {
      const ov = extractConstNode(newInputs.operand);
      if (typeof ov === 'boolean') {
        simplified = true;
        return constNode(!ov);
      }
    }
    if (op === 'op.and') {
      const lv = extractConstNode(newInputs.left);
      const rv = extractConstNode(newInputs.right);
      if (lv === false && isPureExpr(newInputs.right)) { simplified = true; return constNode(false); }
      if (rv === false && isPureExpr(newInputs.left)) { simplified = true; return constNode(false); }
      if (lv === true) { simplified = true; return newInputs.right; }
      if (rv === true) { simplified = true; return newInputs.left; }
    }
    if (op === 'op.or') {
      const lv = extractConstNode(newInputs.left);
      const rv = extractConstNode(newInputs.right);
      if (lv === true && isPureExpr(newInputs.right)) { simplified = true; return constNode(true); }
      if (rv === true && isPureExpr(newInputs.left)) { simplified = true; return constNode(true); }
      if (lv === false) { simplified = true; return newInputs.right; }
      if (rv === false) { simplified = true; return newInputs.left; }
    }
    if (op === 'op.random') {
      const lv = extractConstNode(newInputs.low);
      const rv = extractConstNode(newInputs.high);
      if (lv !== undefined && rv !== undefined) {
        const ln = scratchToNumber(lv);
        const rn = scratchToNumber(rv);
        if (ln !== null && rn !== null && Number.isFinite(ln) && ln === rn) {
          simplified = true;
          return constNode(ln);
        }
      }
    }
    return rebuilt;
  }

  function foldBlocks(blocks: any[]): any[] {
    const out: any[] = [];
    for (const block of blocks || []) {
      const folded = foldExpr(block);
      if (folded.opcode === 'control.if') {
        const cv = extractConstNode(folded.inputs?.condition);
        if (cv === true) {
          simplified = true;
          for (const b of folded.inputs.whenTrue?.blocks || []) out.push(b);
          continue;
        }
        if (cv === false) {
          simplified = true;
          for (const b of folded.inputs.whenFalse?.blocks || []) out.push(b);
          continue;
        }
      }
      out.push(folded);
    }
    return out;
  }

  return { body: foldBlocks(body), simplified };
}

function collectArgUses(node: any, out: Set<number>) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const c of node) collectArgUses(c, out); return; }
  if (node.opcode === 'procedures.argument') {
    out.add(node.inputs.index);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k !== 'variable' && k !== 'list') collectArgUses(v, out);
  }
}

function findInterestingParams(target: any): Map<string, Set<number>> {
  const procByVar = new Map<string, any>(target.procedures.map((p: any) => [p.variant, p]));
  const interesting = new Map<string, Set<number>>();
  const eligible = new Set<string>();
  for (const p of target.procedures) {
    interesting.set(p.variant, new Set());
    if (!p.yields && p.args.length > 0 && !hasSelfCall(p.body, p.variant)) {
      eligible.add(p.variant);
    }
  }

  function scanDirect(blocks: any[], set: Set<number>) {
    function walkExpr(node: any) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const c of node) walkExpr(c); return; }
      if (node.opcode === 'op.random') {
        collectArgUses(node.inputs?.low, set);
        collectArgUses(node.inputs?.high, set);
      }
      for (const [k, v] of Object.entries(node)) {
        if (k !== 'variable' && k !== 'list' && k !== 'blocks') walkExpr(v);
      }
    }
    for (const b of blocks || []) {
      if (b.opcode === 'control.if') {
        // Any procedure argument tested in an if-condition (via equals/and/or/not) is specializable.
        const scanCond = (c: any) => {
          if (!c || typeof c !== 'object') return;
          if (c.opcode === 'op.equals') {
            const l = c.inputs?.left, r = c.inputs?.right;
            if (l?.opcode === 'procedures.argument' && extractConstNode(r) !== undefined) set.add(l.inputs.index);
            if (r?.opcode === 'procedures.argument' && extractConstNode(l) !== undefined) set.add(r.inputs.index);
          } else if (c.opcode === 'op.and' || c.opcode === 'op.or') {
            scanCond(c.inputs?.left);
            scanCond(c.inputs?.right);
          } else if (c.opcode === 'op.not') {
            scanCond(c.inputs?.operand);
          }
        };
        scanCond(b.inputs?.condition);
        scanDirect(b.inputs?.whenTrue?.blocks, set);
        scanDirect(b.inputs?.whenFalse?.blocks, set);
      } else if (b.opcode === 'control.repeat' || b.opcode === 'control.while' || b.opcode === 'control.for') {
        scanDirect(b.inputs?.do?.blocks, set);
      }
      walkExpr(b.inputs);
    }
  }

  for (const p of target.procedures) {
    if (!eligible.has(p.variant)) continue;
    scanDirect(p.body, interesting.get(p.variant)!);
  }

  // Propagate backward through direct parameter forwarding (caller arg i -> callee interesting param j).
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of target.procedures) {
      if (!eligible.has(p.variant)) continue;
      const pSet = interesting.get(p.variant)!;
      const walkCalls = (node: any) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { for (const c of node) walkCalls(c); return; }
        if (node.opcode === 'procedures.call') {
          const calleeSet = interesting.get(node.inputs?.variant);
          if (calleeSet && calleeSet.size > 0 && procByVar.has(node.inputs.variant)) {
            const args = node.inputs.arguments || [];
            for (let j = 0; j < args.length; j++) {
              if (!calleeSet.has(j)) continue;
              if (args[j]?.opcode === 'procedures.argument') {
                const callerIdx = args[j].inputs.index;
                if (!pSet.has(callerIdx)) {
                  pSet.add(callerIdx);
                  changed = true;
                }
              }
            }
          }
        }
        for (const [k, v] of Object.entries(node)) {
          if (k !== 'variable' && k !== 'list') walkCalls(v);
        }
      };
      walkCalls(p.body);
    }
  }

  return interesting;
}

function encodeConstKey(val: any): string {
  if (typeof val === 'string') return 's:' + JSON.stringify(val);
  if (typeof val === 'number') return 'n:' + String(val);
  return 'b:' + String(val);
}

function specializeTarget(target: any): any {
  if (!target.procedures?.length) return target;
  // Clone scripts and procedures so source.ir is never mutated across emit() calls.
  const cloned = {
    ...target,
    scripts: target.scripts.map((s: any) => ({ ...s, body: cloneAst(s.body) })),
    procedures: target.procedures.map((p: any) => ({ ...p, body: cloneAst(p.body) })),
  };

  const specCache = new Map<string, { variant: string; keptIndices: number[]; constMap: Map<number, any> }>();
  const bodyDedup = new Map<string, { variant: string; keptIndices: number[]; constMap: Map<number, any> }>();
  const cloneCounts = new Map<string, number>();

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const procByVar = new Map<string, any>(cloned.procedures.map((p: any) => [p.variant, p]));
    const interesting = findInterestingParams(cloned);

    // Count call-site constant tuples for every eligible procedure across all reachable scripts & procedures.
    const reachable = new Set<string>();
    const queue: any[] = [];
    const scanReach = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const c of node) scanReach(c); return; }
      if (node.opcode === 'procedures.call') {
        const v = node.inputs?.variant;
        if (v && procByVar.has(v) && !reachable.has(v)) {
          reachable.add(v);
          queue.push(procByVar.get(v));
        }
      }
      for (const [k, val] of Object.entries(node)) {
        if (k !== 'variable' && k !== 'list') scanReach(val);
      }
    };
    for (const s of cloned.scripts) scanReach(s.body);
    while (queue.length) scanReach(queue.pop().body);

    const tuplesByProc = new Map<string, Map<string, { constMap: Map<number, any>; count: number }>>();
    const collectCalls = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const c of node) collectCalls(c); return; }
      if (node.opcode === 'procedures.call') {
        const v = node.inputs?.variant;
        const p = procByVar.get(v);
        const iSet = interesting.get(v);
        if (p && iSet && iSet.size > 0 && !p.yields && !hasSelfCall(p.body, v)) {
          const args = node.inputs.arguments || [];
          const constMap = new Map<number, any>();
          for (const idx of [...iSet].sort((a, b) => a - b)) {
            if (idx >= args.length) continue;
            const cv = extractConstNode(args[idx]);
            if (cv !== undefined) constMap.set(idx, cv);
          }
          if (constMap.size > 0) {
            const tupleKey = [...constMap.entries()].map(([i, val]) => `${i}=${encodeConstKey(val)}`).join('|');
            if (!tuplesByProc.has(v)) tuplesByProc.set(v, new Map());
            const m = tuplesByProc.get(v)!;
            const cur = m.get(tupleKey);
            if (cur) cur.count++;
            else m.set(tupleKey, { constMap, count: 1 });
          }
        }
      }
      for (const [k, val] of Object.entries(node)) {
        if (k !== 'variable' && k !== 'list') collectCalls(val);
      }
    };
    for (const s of cloned.scripts) collectCalls(s.body);
    for (const v of reachable) collectCalls(procByVar.get(v).body);

    let createdAny = false;
    const rewriteMap = new Map<string, Map<string, { variant: string; keptIndices: number[] }>>();

    for (const [baseVariant, tupleMap] of tuplesByProc) {
      const p = procByVar.get(baseVariant);
      if (!p) continue;
      const baseOrigin = p._specOrigin || baseVariant;
      // Sort tuples by call count descending so hottest call sites claim specialization slots first.
      const sorted = [...tupleMap.entries()].sort((a, b) => b[1].count - a[1].count);
      for (const [tupleKey, { constMap }] of sorted) {
        const cacheKey = `${baseVariant}\0${tupleKey}`;
        let entry = specCache.get(cacheKey);
        if (!entry) {
          const used = cloneCounts.get(baseOrigin) || 0;
          if (used >= MAX_CLONES_PER_PROC) continue;
          const keptIndices: number[] = [];
          const indexRemap = new Map<number, number>();
          for (let i = 0; i < p.args.length; i++) {
            if (!constMap.has(i)) {
              indexRemap.set(i, keptIndices.length);
              keptIndices.push(i);
            }
          }
          const { body: specBody, simplified } = specializeBody(p.body, constMap, indexRemap);
          // Also allow forwarding-only specializations if a callee has interesting params that received new constants.
          let forwardsNewConst = false;
          if (!simplified) {
            const checkForward = (node: any) => {
              if (!node || typeof node !== 'object' || forwardsNewConst) return;
              if (Array.isArray(node)) { for (const c of node) checkForward(c); return; }
              if (node.opcode === 'procedures.call') {
                const cSet = interesting.get(node.inputs?.variant);
                if (cSet && cSet.size > 0) {
                  for (const j of cSet) {
                    if (extractConstNode(node.inputs.arguments?.[j]) !== undefined) {
                      forwardsNewConst = true;
                      return;
                    }
                  }
                }
              }
              for (const [k, val] of Object.entries(node)) {
                if (k !== 'variable' && k !== 'list') checkForward(val);
              }
            };
            checkForward(specBody);
          }
          if (!simplified && !forwardsNewConst) continue;

          const bodySig = `${baseOrigin}\0${keptIndices.join(',')}\0${JSON.stringify(specBody)}`;
          const existing = bodyDedup.get(bodySig);
          if (existing) {
            entry = existing;
            specCache.set(cacheKey, entry);
          } else {
            const idNum = used + 1;
            cloneCounts.set(baseOrigin, idNum);
            const specVariant = `${baseVariant}__spec${idNum}`;
            const specProc = {
              ...p,
              variant: specVariant,
              args: keptIndices.map(i => p.args[i]),
              body: specBody,
              _specOrigin: baseOrigin,
            };
            cloned.procedures.push(specProc);
            entry = { variant: specVariant, keptIndices, constMap };
            specCache.set(cacheKey, entry);
            bodyDedup.set(bodySig, entry);
            createdAny = true;
          }
        }
        if (!rewriteMap.has(baseVariant)) rewriteMap.set(baseVariant, new Map());
        rewriteMap.get(baseVariant)!.set(tupleKey, { variant: entry.variant, keptIndices: entry.keptIndices });
      }
    }

    if (rewriteMap.size === 0) break;

    let rewroteAny = false;
    const rewriteCalls = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const c of node) rewriteCalls(c); return; }
      for (const [k, val] of Object.entries(node)) {
        if (k !== 'variable' && k !== 'list') rewriteCalls(val);
      }
      if (node.opcode === 'procedures.call') {
        const v = node.inputs?.variant;
        const m = rewriteMap.get(v);
        if (m) {
          const iSet = interesting.get(v)!;
          const args = node.inputs.arguments || [];
          const constParts: string[] = [];
          for (const idx of [...iSet].sort((a, b) => a - b)) {
            if (idx >= args.length) continue;
            const cv = extractConstNode(args[idx]);
            if (cv !== undefined) constParts.push(`${idx}=${encodeConstKey(cv)}`);
          }
          const tupleKey = constParts.join('|');
          const targetSpec = m.get(tupleKey);
          if (targetSpec) {
            node.inputs.variant = targetSpec.variant;
            node.inputs.arguments = targetSpec.keptIndices.map(i => args[i]);
            rewroteAny = true;
          }
        }
      }
    };
    for (const s of cloned.scripts) rewriteCalls(s.body);
    for (const p of cloned.procedures) rewriteCalls(p.body);

    if (!createdAny && !rewroteAny) break;
  }

  return cloned;
}

export function specializeProcedures(targets: any[]): any[] {
  return targets.map(specializeTarget);
}
