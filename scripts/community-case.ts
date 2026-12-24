import { pathToFileURL } from 'node:url';
// Public, community-authored originals. Only known reviewed project payloads
// are executed. No source projects or assets are stored in this repository.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import Thread from 'scratch-vm/src/engine/thread.js';
import Pen from 'scratch-vm/src/extensions/scratch3_pen/index.js';
import { load } from '../src/frontend.ts';
import { compile, writeProject } from '../src/compiler.ts';
import { godot } from '../src/lab/godot.ts';

const cases = [
  {
    id: 1446246353,
    name: 'Fibonacci calc',
    author: 'baokhoih',
    sha: '3d06bafe96192a156b12e3e29b325cc231b40fadc9193ec464db53637cd84b14',
  },
  {
    id: 1453184894,
    name: 'fibonacci spiral',
    author: 'JEAH_129',
    sha: '5ac14e2ea15777b786551acdf8ac0cb1e2ed6d8622b83ba913d6cc7e96dac361',
  },
  {
    id: 1446079301,
    name: 'Fibonacci Sequence',
    author: 'malayalam_kid25',
    frames: 4,
    sha: '51fac1c003eb6ef797b60c0ad2159b9a0dbfc39d22dd9741adaa6bdce6f19aab',
  },
  { id: 1446081290, name: 'Scratch Performance Benchmark', author: 'TheTiger-16' },
  { id: 1448136090, name: 'spaghetti clicker!!!!!!!!!!!', author: '987654321DJ' },
  { id: 435842045, name: 'Mandelbrot Fractal Explorer', author: 'diggerboy12' },
  { id: 278529014, name: 'Mandelbrot Set', author: 'colinmacc' },
  { id: 302336756, name: 'Epic Pen Art (Rainbow Mandelbrot Set)', author: 'AlphaZ3ro' },
];
const frames = 41;
function match(expected, actual) {
  if (typeof expected === 'number')
    return typeof actual === 'number' && Math.abs(expected - actual) <= 2e-5;
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((v, i) => match(v, actual[i]))
    );
  return isDeepStrictEqual(expected, actual);
}
function firstDiff(expected, actual, compare) {
  for (let i = 0; i < Math.max(expected.length, actual.length); i++)
    if (!compare(expected[i], actual[i]))
      return { index: i, expected: expected[i] ?? null, actual: actual[i] ?? null };
  return null;
}
function describeFirstValue(a, b, at = '') {
  if (isDeepStrictEqual(a, b) || (/\/(state\/[xy]|direction|size)$/.test(at) && match(a, b)))
    return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const d = describeFirstValue(a[i], b[i], at + '/' + i);
      if (d) return d;
    }
    return { path: at + '/length', expected: a.length, actual: b.length };
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const d = describeFirstValue(a[key], b[key], at + '/' + key);
      if (d) return d;
    }
  }
  return { path: at, expected: a, actual: b };
}
function compareBehavior(expected, actual) {
  if (!expected || !actual || expected[0] !== actual[0] || expected[1].length !== actual[1].length)
    return false;
  return expected[1].every((v, i) => {
    const other = actual[1][i];
    return (
      v.name === other.name &&
      match(v.state.x, other.state.x) &&
      match(v.state.y, other.state.y) &&
      isDeepStrictEqual(v.state.variables, other.state.variables) &&
      match(v.direction, other.direction) &&
      match(v.size, other.size) &&
      v.visible === other.visible &&
      v.costume === other.costume &&
      isDeepStrictEqual(v.effects, other.effects)
    );
  });
}
async function reference(buffer, caseInfo) {
  const { vm, zip, data } = await load(buffer);
  const rt = vm.runtime;
  const behavior = [],
    pen = [];
  try {
    const sha = createHash('sha256')
      .update(await zip.file('project.json').async('nodebuffer'))
      .digest('hex');
    if (sha !== caseInfo.sha || data.extensions.some((x) => x !== 'pen'))
      throw Error('Unreviewed project source');
    rt.renderer = {
      createPenSkin: () => 1,
      createDrawable: () => 2,
      updateDrawableSkinId() {},
      penClear() {
        pen.push(['clear']);
      },
      penPoint(_id, a, x, y) {
        pen.push(['stroke', x, y, x, y, a.diameter, ...a.color4f]);
      },
      penLine(_id, a, x, y, x1, y1) {
        pen.push(['stroke', x, y, x1, y1, a.diameter, ...a.color4f]);
      },
    };
    rt.ext_pen = new Pen(rt);
    vm.greenFlag();
    let initialThreads = rt.threads.slice();
    if (!initialThreads.every((t) => t.isCompiled)) throw Error('Expected TW compiled scripts');
    for (let frame = 0; frame < (caseInfo.frames || frames); frame++) {
      rt.currentMSecs = Math.round((frame * 1000) / 30);
      for (const thread of initialThreads)
        if (thread.status !== Thread.STATUS_DONE) rt.sequencer.stepThread(thread);
      behavior.push([
        frame,
        rt.targets
          .slice()
          .sort((a, b) => Number(b.isStage) - Number(a.isStage))
          .map((t) => ({
            name: t.getName(),
            state: {
              x: t.x,
              y: t.y,
              variables: Object.fromEntries(
                (Object.values(t.variables) as any[])
                  .filter((v) => v.type === '' || v.type === 'list')
                  .map((v) => [v.id, structuredClone(v.value)]),
              ),
            },
            direction: t.direction,
            size: t.size,
            visible: t.visible,
            costume: t.currentCostume,
            effects: { ...t.effects },
          })),
      ]);
    }
    return { behavior, pen };
  } finally {
    rt.renderer = null;
    vm.quit();
  }
}
async function run(input, out) {
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.mkdir(out, { recursive: false });
  const report = [];
  for (const info of cases) {
    const row: Record<string, any> = { ...info };
    report.push(row);
    try {
      const buffer = await fs.readFile(path.join(input, info.id + '.sb3'));
      const project = await compile(buffer);
      row.targets = project.ir.targets.length;
      row.procedures = project.ir.targets.reduce((n, t) => n + t.procedures.length, 0);
      if (project.ir.errors.length) {
        row.status = 'unsupported';
        row.diagnostics = project.ir.errors;
        continue;
      }
      const dir = path.join(out, String(info.id));
      await writeProject(dir, project);
      godot(dir, '--import');
      const log = godot(
        dir,
        '--fixed-fps',
        '30',
        '--quit-after',
        String((info.frames || frames) - 1),
        '--',
        ...(info.sha ? ['--trace-behavior','--trace-visual'] : []),
      );
      row.status = 'booted';
      if (info.sha) {
        const expected = await reference(buffer, info);
        const actual = {
          behavior: log
            .split('\n')
            .filter((l) => l.startsWith('TW2GD_BEHAVIOR '))
            .map((l) => JSON.parse(l.slice(15))),
          pen: log
            .split('\n')
            .filter((l) => l.startsWith('TW2GD_VIS '))
            .flatMap((l) => JSON.parse(l.slice(10))[2]),
        };
        const behaviorDiff = firstDiff(expected.behavior, actual.behavior, compareBehavior);
        const penDiff = firstDiff(expected.pen, actual.pen, match);
        row.status = behaviorDiff || penDiff ? 'mismatch' : 'prefix-match';
        row.frames = [expected.behavior.length, actual.behavior.length];
        row.commands = [expected.pen.length, actual.pen.length];
        if (behaviorDiff)
          row.firstBehaviorDifference = {
            index: behaviorDiff.index,
            detail: describeFirstValue(behaviorDiff.expected, behaviorDiff.actual),
          };
        if (penDiff) row.firstPenDifference = penDiff;
      }
    } catch (err) {
      row.status = 'error';
      row.error = err.message;
    } finally {
      console.log(info.name, row.status, row.frames || '', row.commands || '', row.error || '');
    }
  }
  await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  run(process.argv[2], process.argv[3]).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
export { run };
