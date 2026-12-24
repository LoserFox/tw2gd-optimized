// Opt-in managed backend over the same TurboWarp IR as GDScript.
// Every kernel is transactional: only finite numeric values cross the boundary,
// and no actor/engine mutation occurs until the entire kernel succeeds.
class Unsupported extends Error {}
const reject = (reason) => {
  throw new Unsupported(reason);
};

const doubleLiteral = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) reject('non-numeric constant');
  if (Object.is(value, -0)) return '-0.0d';
  return String(value) + 'd';
};

function lowerKernel(p, target, stage, id) {
  if (!p.warp || p.yields || !p.body.length) reject('not a synchronous Warp procedure');
  const slots = [];
  const byKey = new Map();
  let loops = 0,
    nextLoop = 0,
    score = 0;
  function slot(variable, field) {
    const key = field ? 'field:' + field : JSON.stringify([variable.scope, variable.id]);
    if (byKey.has(key)) return byKey.get(key);
    if (!field) {
      const v = (variable.scope === 'stage' ? stage : target).vars.find(
        (v) => v.id === variable.id,
      );
      if (!v || v.type !== '' || variable.isCloud) reject('non-local scalar state');
    }
    const s = { index: slots.length, field, variable, write: false };
    byKey.set(key, s);
    slots.push(s);
    return s;
  }
  const numeric = (node) => {
    const e = expression(node);
    if (e.type !== 'number') reject('expected numeric expression');
    return e.code;
  };
  const boolean = (node) => {
    const e = expression(node);
    return e.type === 'bool' ? e.code : `(${e.code} != 0d)`;
  };
  function expression(node) {
    if (!node || node.yields) reject('yielding/missing expression');
    const { opcode, inputs: a } = node;
    const num = (code) => ({ type: 'number', code });
    const bool = (code) => ({ type: 'bool', code });
    switch (opcode) {
      case 'constant':
        return typeof a.value === 'boolean' ? bool(String(a.value)) : num(doubleLiteral(a.value));
      case 'var.get':
        return num('s' + slot(a.variable, null).index);
      case 'procedures.argument':
        if (!Number.isInteger(a.index) || a.index < 0 || a.index >= p.args.length)
          reject('invalid argument');
        return num('a' + a.index);
      case 'motion.x':
      case 'motion.y':
      case 'motion.direction':
        return num('s' + slot(null, opcode.split('.')[1]).index);
      case 'cast.toNumber': {
        const input = expression(a.target);
        return num(input.type === 'bool' ? `(${input.code} ? 1d : 0d)` : input.code);
      }
      case 'cast.toBoolean':
        return bool(boolean(a.target));
      case 'op.add':
      case 'op.subtract':
      case 'op.multiply':
      case 'op.divide': {
        const op = { 'op.add': '+', 'op.subtract': '-', 'op.multiply': '*', 'op.divide': '/' }[
          opcode
        ];
        return num(`Finite(${numeric(a.left)} ${op} ${numeric(a.right)})`);
      }
      case 'op.mod':
        return num(`Mod(${numeric(a.left)}, ${numeric(a.right)})`);
      case 'op.round':
        return num(`ScratchRound(${numeric(a.value)})`);
      case 'op.abs':
      case 'op.floor':
      case 'op.ceiling':
      case 'op.sqrt': {
        const op = {
          'op.abs': 'Abs',
          'op.floor': 'Floor',
          'op.ceiling': 'Ceiling',
          'op.sqrt': 'Sqrt',
        }[opcode];
        return num(`Finite(Math.${op}(${numeric(a.value)}))`);
      }
      case 'op.greater':
      case 'op.less':
      case 'op.equals': {
        const op = { 'op.greater': '>', 'op.less': '<', 'op.equals': '==' }[opcode];
        return bool(`(${numeric(a.left)} ${op} ${numeric(a.right)})`);
      }
      case 'op.and':
      case 'op.or':
        return bool(
          `(${boolean(a.left)} ${opcode === 'op.and' ? '&&' : '||'} ${boolean(a.right)})`,
        );
      case 'op.not':
        return bool(`(!${boolean(a.operand)})`);
      default:
        reject('unsupported expression: ' + opcode);
    }
  }
  const body = [];
  function stack(blocks, depth = 2) {
    const emit = (line) => body.push('    '.repeat(depth) + line);
    for (const b of blocks) {
      if (b.yields) reject('yielding statement');
      const a = b.inputs;
      switch (b.opcode) {
        case 'var.set': {
          const v = slot(a.variable, null);
          v.write = true;
          emit(`s${v.index} = ${numeric(a.value)};`);
          break;
        }
        case 'control.if':
          emit(`if (${boolean(a.condition)}) {`);
          stack(a.whenTrue.blocks, depth + 1);
          if (a.whenFalse.blocks.length) {
            emit('} else {');
            stack(a.whenFalse.blocks, depth + 1);
          }
          emit('}');
          break;
        case 'control.repeat': {
          const index = nextLoop++;
          loops++;
          // A static cost hint only; not proof of a speedup. Dynamic repeat
          // counts are left to runtime fuel and the measured validation lane.
          const n = a.times;
          score +=
            n.opcode === 'constant' && typeof n.inputs.value === 'number'
              ? Math.max(0, n.inputs.value)
              : 32;
          emit(`int count${index} = Count(${numeric(n)});`);
          emit(`for (int i${index} = 0; i${index} < count${index}; i${index}++) {`);
          emit('    if (--fuel < 0) throw new ArithmeticException();');
          stack(a.do.blocks, depth + 1);
          emit('}');
          break;
        }
        default:
          reject('unsupported statement: ' + b.opcode);
      }
    }
  }
  stack(p.body);
  const writes = slots.filter((s) => s.write);
  if (!loops || score < 16 || !writes.length) reject('not a loop-intensive scalar kernel');
  return {
    id,
    variant: p.variant,
    block: p.id,
    target: target.name,
    slots,
    writes,
    args: p.args,
    body,
    score,
  };
}

function planHotspots(ordered) {
  const perTarget = new Map(),
    kernels = [],
    rejected = [];
  for (const t of ordered) {
    const map = new Map();
    perTarget.set(t, map);
    for (const p of t.procedures) {
      try {
        const kernel = lowerKernel(p, t, ordered[0], kernels.length);
        kernels.push(kernel);
        map.set(p.variant, kernel);
      } catch (err) {
        if (!(err instanceof Unsupported)) throw err;
        rejected.push({ target: t.name, variant: p.variant, reason: err.message });
      }
    }
  }
  return { perTarget, kernels, rejected };
}

function managedSource(kernels) {
  const lines = [
    'using Godot;',
    'using System;',
    'using System.Runtime.CompilerServices;',
    'using Values = Godot.Collections.Array;',
    '',
    'public partial class HotKernels : RefCounted {',
    '    // Only commit results when the entire numeric kernel completed.',
    '    public Values Execute(int id, Values state, Values args) {',
    '        try {',
    '            return id switch {',
    ...kernels.map((k) => `                ${k.id} => Kernel${k.id}(state, args),`),
    '                _ => new Values()',
    '            };',
    '        } catch (ArithmeticException) { return new Values(); }',
    '    }',
    '    [MethodImpl(MethodImplOptions.AggressiveInlining)]',
    '    private static double Finite(double value) => double.IsFinite(value) ? value : throw new ArithmeticException();',
    '    private static double Number(Variant value) {',
    '        if (value.VariantType != Variant.Type.Int && value.VariantType != Variant.Type.Float) throw new ArithmeticException();',
    '        return Finite(value.AsDouble());',
    '    }',
    '    private static double ScratchRound(double value) {',
    '        value = Finite(value);',
    '        if (value >= -0.5 && value < 0d) return -0.0d;',
    '        double floor = Math.Floor(value);',
    '        return value - floor >= 0.5 ? floor + 1d : floor;',
    '    }',
    '    private static int Count(double value) {',
    '        double count = ScratchRound(value);',
    '        if (count <= 0d) return 0;',
    '        if (count > 2000000d) throw new ArithmeticException();',
    '        return (int)count;',
    '    }',
    '    private static double Mod(double left, double right) {',
    '        double remainder = Finite(left % right);',
    '        return remainder / right < 0d ? remainder + right : remainder;',
    '    }',
  ];
  for (const k of kernels) {
    lines.push(
      '',
      `    // TW procedure ${JSON.stringify(k.variant).replace(/[^\x20-\x7e]/g, '?')} on target ${JSON.stringify(k.target).replace(/[^\x20-\x7e]/g, '?')}`,
      `    private static Values Kernel${k.id}(Values state, Values args) {`,
      `        if (state.Count != ${k.slots.length} || args.Count != ${k.args.length}) return new Values();`,
      '        int fuel = 2000000;',
      ...k.slots.map((s) => `        double s${s.index} = Number(state[${s.index}]);`),
      ...k.args.map((_, i) => `        double a${i} = Number(args[${i}]);`),
      ...k.body,
      `        return new Values { ${k.writes.map((s) => 's' + s.index).join(', ')} };`,
      '    }',
    );
  }
  lines.push('}', '');
  return lines.join('\n');
}
const csproj = `<Project Sdk="Godot.NET.Sdk/4.8.0">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <EnableDynamicLoading>true</EnableDynamicLoading>
    <Optimize>true</Optimize>
    <AssemblyName>Tw2gd</AssemblyName>
  </PropertyGroup>
</Project>
`;
export { planHotspots, managedSource, csproj };
