import { isDeepStrictEqual } from 'node:util';
import { deterministicIndex } from './contract.ts';

// Address fields by target index + variable ID, never by display name.
const address = (target, field, id = null) => JSON.stringify([target, field, id]);
const sorted = (set) => [...set].sort().map((value) => JSON.parse(value));
const readList = new Set(['list.get', 'list.length', 'list.indexOf', 'list.contains']);
const writeList = new Set(['list.add', 'list.delete', 'list.deleteAll', 'list.replace']);

// May-read / may-write: flow insensitive, transitive through each TW procedure variant.
// Called only after the trace contract has accepted every node.
function effects(ir) {
  const targets = ir.targets.slice().sort((a, b) => Number(b.stage) - Number(a.stage));
  const result = [];
  for (const [owner, target] of targets.entries()) {
    const byVariant = new Map();
    for (const p of target.procedures) {
      const read = new Set(),
        write = new Set(),
        calls = new Set();
      const variable = (v) => {
        const index = v.scope === 'stage' ? 0 : owner;
        if (!targets[index].vars.some((entry) => entry.id === v.id))
          throw Error('Unbound closure field: ' + v.id);
        return address(index, 'variables', v.id);
      };
      const field = (name, access) => access.add(address(owner, name));
      function visit(node) {
        const { opcode, inputs: a } = node;
        if (node.yields) throw Error('Yielding closure: ' + p.variant);
        if (opcode === 'var.get') read.add(variable(a.variable));
        if (opcode === 'var.set') write.add(variable(a.variable));
        if (readList.has(opcode) || writeList.has(opcode)) {
          const key = variable(a.list);
          if (opcode !== 'list.deleteAll') read.add(key);
          if (writeList.has(opcode)) write.add(key);
          // Scratch's "random"/"any" index consumes randomness. Without an
          // effect log only provably numeric or known deterministic indices qualify.
          if (!deterministicIndex(a.index))
            throw Error('Potential random list index in closure: ' + p.variant);
        }
        if (opcode === 'procedures.call') calls.add(a.variant);
        if (opcode === 'motion.x') field('x', read);
        if (opcode === 'motion.y') field('y', read);
        if (opcode === 'motion.direction') field('direction', read);
        if (['motion.changeX', 'motion.step'].includes(opcode)) field('x', read);
        if (['motion.changeY', 'motion.step'].includes(opcode)) field('y', read);
        if (opcode === 'motion.step') field('direction', read);
        if (['motion.changeX', 'motion.setX', 'motion.setXY', 'motion.step'].includes(opcode))
          field('x', write);
        if (['motion.changeY', 'motion.setY', 'motion.setXY', 'motion.step'].includes(opcode))
          field('y', write);
        for (const input of Object.values(a) as any[]) {
          if (input?.opcode) visit(input);
          if (Array.isArray(input?.blocks)) input.blocks.forEach(visit);
          if (Array.isArray(input)) input.forEach(visit);
        }
      }
      p.body.forEach(visit);
      byVariant.set(p.variant, { target: owner, variant: p.variant, read, write, calls });
    }
    // A monotone fixed point also handles cycles in the call graph.
    let changed;
    do {
      changed = false;
      for (const e of byVariant.values())
        for (const call of e.calls) {
          const callee = byVariant.get(call);
          if (!callee) throw Error('Missing closure callee: ' + call);
          for (const key of ['read', 'write'])
            for (const value of callee[key]) {
              if (!e[key].has(value)) {
                e[key].add(value);
                changed = true;
              }
            }
        }
    } while (changed);
    for (const e of byVariant.values())
      result.push({
        target: e.target,
        variant: e.variant,
        read: sorted(e.read),
        write: sorted(e.write),
        calls: [...e.calls].sort(),
      });
  }
  return result;
}

// Pair nested calls by stack position, retaining the original event slice.
// Store indices instead of duplicating nested traces quadratically.
function extractCases(ir, recording, summaries = effects(ir)) {
  const target = ir.targets
    .slice()
    .sort((a, b) => Number(b.stage) - Number(a.stage))
    .findIndex((t) => t.scripts.some((s) => s.id === recording.meta.entry));
  if (target < 0) throw Error('Missing closure entry target');
  const ordered = ir.targets.slice().sort((a, b) => Number(b.stage) - Number(a.stage));
  const scalar = (v) =>
    typeof v === 'string' ||
    typeof v === 'boolean' ||
    (typeof v === 'number' && Number.isFinite(v));
  for (const [, kind, variant, args, states] of recording.events) {
    if (kind === 'enter' || kind === 'exit') {
      const procedure = ordered[target].procedures.find((p) => p.variant === variant);
      if (!procedure || args.length !== procedure.args.length || !args.every(scalar))
        throw Error('Invalid closure arguments: ' + variant);
    }
    for (const [i, actor] of ordered.entries()) {
      const state = states[i];
      if (
        !state ||
        !Number.isFinite(state.x) ||
        !Number.isFinite(state.y) ||
        !state.variables ||
        Object.keys(state.variables).length !== actor.vars.length
      )
        throw Error('Invalid closure snapshot: ' + actor.name);
      for (const { id, type } of actor.vars) {
        const value = state.variables[id];
        if (
          !Object.hasOwn(state.variables, id) ||
          !(type === 'list' ? Array.isArray(value) && value.every(scalar) : scalar(value))
        )
          throw Error('Invalid closure variable: ' + id);
      }
    }
  }
  const cases = [],
    stack = [];
  let totalEvents = 0;
  for (const [index, event] of recording.events.entries()) {
    const [frame, kind, variant, args] = event;
    if (kind === 'enter') {
      const summary = summaries.find((s) => s.target === target && s.variant === variant);
      if (!summary) throw Error('Unknown closure variant: ' + variant);
      const row = { id: cases.length, target, variant, frame, args, enter: index, exit: null };
      cases.push(row);
      stack.push({ row, summary });
    } else if (kind === 'exit') {
      const { row, summary } = stack.pop();
      if (row.variant !== variant || !isDeepStrictEqual(row.args, args))
        throw Error('Unbalanced closure events');
      row.exit = index;
      totalEvents += row.exit - row.enter + 1;
      if (totalEvents > 100000) throw Error('Closure replay event budget exceeded');
      // Check that the conservative write footprint includes every observed
      // change, including a nested call that later restores the value.
      const writes = new Set(summary.write.map((value) => JSON.stringify(value)));
      const initial = recording.events[row.enter][4];
      for (let i = row.enter + 1; i <= row.exit; i++) {
        const state = recording.events[i][4];
        for (let t = 0; t < initial.length; t++) {
          for (const field of ['x', 'y']) {
            if (
              !isDeepStrictEqual(initial[t][field], state[t][field]) &&
              !writes.has(address(t, field))
            )
              throw Error('Closure write footprint missed ' + address(t, field));
          }
          for (const id of Object.keys(initial[t].variables)) {
            if (
              !isDeepStrictEqual(initial[t].variables[id], state[t].variables[id]) &&
              !writes.has(address(t, 'variables', id))
            )
              throw Error('Closure write footprint missed ' + address(t, 'variables', id));
          }
        }
      }
    }
  }
  if (stack.length) throw Error('Incomplete closure trace');
  const initial = ir.targets
    .slice()
    .sort((a, b) => Number(b.stage) - Number(a.stage))
    .map((t) => ({
      x: t.x,
      y: t.y,
      variables: Object.fromEntries(t.vars.map((v) => [v.id, v.value])),
    }));
  return { format: 'tw2gd/closures-1', source: recording.meta.source, summaries, cases, initial };
}
// Restore only the may-read/write environment. Other fields start from the
// original project defaults, not from preceding calls or the recorded frame.
// The same projection on the oracle still checks every field, so unexpected
// changes outside the footprint are detected. Direction is immutable under
// trace-1 and comes from actor initialization rather than the snapshots.
function projectState(closures, row, observed) {
  const state = structuredClone(closures.initial);
  const summary = closures.summaries.find(
    (s) => s.target === row.target && s.variant === row.variant,
  );
  for (const [target, field, id] of [...summary.read, ...summary.write]) {
    if (field === 'direction') continue;
    if (field === 'variables') state[target].variables[id] = observed[target].variables[id];
    else state[target][field] = observed[target][field];
  }
  return state;
}
function replayInputs(closures, recording) {
  return closures.cases.map((row) => ({
    id: row.id,
    target: row.target,
    variant: row.variant,
    frame: row.frame,
    args: row.args,
    before: projectState(closures, row, recording.events[row.enter][4]),
  }));
}
function expectedCases(closures, recording) {
  return closures.cases.map((row) => ({
    id: row.id,
    events: recording.events
      .slice(row.enter, row.exit + 1)
      .map(([frame, kind, variant, args, state]) => [
        frame,
        kind,
        variant,
        args,
        projectState(closures, row, state),
      ]),
  }));
}
export { effects, extractCases, replayInputs, expectedCases };
