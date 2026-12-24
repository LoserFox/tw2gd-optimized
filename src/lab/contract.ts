import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import twEnums from 'scratch-vm/src/compiler/enums.js';
const { InputType } = twEnums;
const tw = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).dependencies['scratch-vm'];

// The first contract only observes coordinates, scalars, lists and procedure calls.
// A new opcode must opt into this set or extend both observers first.
const supported = new Set([
  'control.if',
  'control.repeat',
  'control.while',
  'procedures.call',
  'procedures.argument',
  'var.get',
  'var.set',
  'constant',
  'cast.toNumber',
  'cast.toBoolean',
  'cast.toString',
  'list.add',
  'list.deleteAll',
  'list.delete',
  'list.replace',
  'list.length',
  'list.get',
  'list.indexOf',
  'list.contains',
  'motion.x',
  'motion.y',
  'motion.setX',
  'motion.setY',
  'motion.setXY',
  'motion.changeX',
  'motion.changeY',
  'motion.step',
  'motion.direction',
  'op.add',
  'op.subtract',
  'op.divide',
  'op.multiply',
  'op.mod',
  'op.round',
  'op.abs',
  'op.floor',
  'op.ceiling',
  'op.sqrt',
  'op.equals',
  'op.greater',
  'op.less',
  'op.and',
  'op.or',
  'op.not',
  'op.join',
  'op.contains',
  'op.length',
]);
// The list index sentinel "random"/"any" is also an RNG query, even
// though the node is a list operation and not op.random.
function deterministicIndex(index) {
  if (!index) return true;
  if (index.opcode === 'constant') return !['random', 'any'].includes(index.inputs.value);
  const safe =
    InputType.NUMBER_OR_NAN | InputType.STRING_NUM | InputType.STRING_BOOLEAN | InputType.BOOLEAN;
  return Boolean(index.type && !(index.type & ~safe));
}
function check(node) {
  if (!supported.has(node.opcode)) throw Error('Outside trace contract: ' + node.opcode);
  if (node.opcode.startsWith('list.') && !deterministicIndex(node.inputs.index))
    throw Error('Potential random list index outside trace contract');
  for (const input of Object.values(node.inputs) as any[]) {
    if (input?.opcode) check(input);
    if (Array.isArray(input?.blocks)) input.blocks.forEach(check);
    if (Array.isArray(input)) input.forEach(check);
    if (input?.isCloud) throw Error('Cloud state is not replayable');
  }
}
function contract(ir, buffer) {
  if (ir.errors.length) throw Error(JSON.stringify(ir.errors));
  const scripts = ir.targets.flatMap((t) => t.scripts);
  if (scripts.length !== 1 || scripts[0].event !== 'event_whenflagclicked')
    throw Error('Recording requires exactly one green flag entry');
  const procedures = ir.targets.flatMap((t) => t.procedures);
  for (const p of procedures)
    if (p.yields || !p.body.length)
      throw Error('Expected a nonempty synchronous procedure: ' + p.variant);
  for (const s of [...scripts, ...procedures]) s.body.forEach(check);
  return {
    format: 'tw2gd/trace-1',
    source: createHash('sha256').update(buffer).digest('hex'),
    turboWarp: tw,
    entry: scripts[0].id,
    targets: ir.targets
      .slice()
      .sort((a, b) => Number(b.stage) - Number(a.stage))
      .map((t) => t.name),
    procedures: procedures.map((p) => ({ variant: p.variant, block: p.id, args: p.args })),
  };
}

function difference(expected, actual) {
  for (let index = 0; index < Math.max(expected.length, actual.length); index++) {
    if (!isDeepStrictEqual(expected[index], actual[index]))
      return { index, expected: expected[index] ?? null, actual: actual[index] ?? null };
  }
  return null;
}

function validate(recording, meta) {
  if (!isDeepStrictEqual(recording.meta, meta))
    throw Error('Trace metadata does not match this project or TW version');
  const { events } = recording;
  if (!Array.isArray(events) || !events.length || events.length > 10000)
    throw Error('Invalid event count');
  let step = 0,
    done = false;
  const stack = [];
  for (const [frame, kind, site, args, states] of events) {
    if (
      step !== frame ||
      !Array.isArray(args) ||
      !Array.isArray(states) ||
      states.length !== meta.targets.length
    )
      throw Error('Invalid observation at step ' + step);
    if (kind === 'step') {
      step++;
      if (step > 1000 || stack.length) throw Error('Invalid step boundary');
    } else if (done) throw Error('Unexpected event after completion');
    else if (kind === 'done' && site === meta.entry && !stack.length) done = true;
    else if (kind === 'enter' && meta.procedures.some((p) => p.variant === site))
      stack.push([site, args]);
    else if (kind !== 'exit' || !isDeepStrictEqual(stack.pop(), [site, args]))
      throw Error('Unbalanced call trace');
  }
  if (!done || events.at(-2)?.[1] !== 'done' || events.at(-1)[1] !== 'step')
    throw Error('Incomplete trace');
  return step;
}
export { contract, difference, validate, deterministicIndex };
