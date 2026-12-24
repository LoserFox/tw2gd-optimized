# Native operators first, with counterexample-driven fallback

GDScript does not provide custom-class operator overloading. Treat this as
a compiler problem instead of wrapping every Scratch value in an object
or unconditionally lowering every arithmetic expression to a runtime call.

The production default keeps the conservative type-proven readability
transformations. The following independent operator modes offer progressively
more direct GDScript:

- `--operators=guarded`: emit native arithmetic/comparison syntax when both
  operands are proved numeric and non-NaN; otherwise test the operand domain
  at runtime and use native float operators when equivalent. All remaining
  values use exact Scratch-compatible coercion.
- `--operators=probe`: evaluate **each operand once**, return the compatible
  result, and record whether the candidate GDScript operator produced an
  identical value and type, differed, or had an unsupported operand
  combination. This mode does not change the execution trajectory.
- `--operators=trial --operator-profile=profile.json`: emit raw GDScript
  operators for source sites with at least one observed match and no
  counterexamples. Invalid, different, unobserved and explicitly rejected
  sites retain conservative emission. This mode is *trace-specific* and
  experimental: a new input may expose new counterexamples.
- `--operators=off`: original conservative emitter.

Neither the runtime nor generated project needs the TurboWarp VM. The
comparison infrastructure uses the pinned VM as an independent oracle.
Profiles are bound to the input archive SHA-256 and stable IR expression paths
rather than transient generated line numbers.

## Automatic selection

```sh
node scripts/operator-lab.js game.sb3 build/operator-lab \
  --frames=360 --input=input-events.json --reference=original.jsonl
```

The lab builds a conservative baseline and probe and compares their complete
observations. If the optional original VM observation file is provided, the
baseline must match the original prefix. It aggregates the per-expression
candidates, tests all initially eligible sites together, bisects any failed
group, and retains only compositions whose whole trace matches. It reruns
the final selection. Remaining candidates use compatibility if the trial
budget is exhausted. This is a bounded greedy search, not proof of global
optimality. To use the selected profile again:

```sh
node src/cli.js game.sb3 build/trial \
  --operators=trial --operator-profile=build/operator-lab/selected-profile.json
```

A profile only certifies the supplied observation corpus. More input traces,
including adverse string/NaN/infinity cases, should be aggregated before
using experimental trial output. For unvalidated play, prefer guarded mode.

## Actual Dusttrust results

One 363-frame deterministic replay of the real game:

| Observation | Count |
| --- | ---: |
| IR arithmetic/comparison sites | 4,878 |
| Sites exercised by this input sequence | 491 |
| All observed native candidate operations | 290,031 |
| Identical result and type | 261,209 |
| Unsupported native operand combination | 28,822 |
| Different value for a valid candidate | 0 |
| Sites selected for direct native trial | 411 |
| Observed sites retaining compatibility | 80 |
| Unobserved sites | 4,387 |

The entire 411-site trial, including compound assignment emission, matched
the original native replay in all **363/363 frames**, 389,545 scalar values
(including 328,606 exact numeric values), and 10,962 exact random calls.
The independent original TurboWarp VM+Renderer, using its CPU sensing path,
completed 360/360 frames of the same input sequence. All 387,379 scalar
values matched (maximum absolute numeric error 2.85e-14) and all 10,902 RNG
calls were identical. This is not a claim about the complete game.

Example actual generated game code, from the camera update:

```gdscript
v_镜头x += (v_x - v_镜头x) / 3.0
if v_镜头x > 1600.0:
    v_镜头x = 1600.0
if v_镜头x < -425.0:
    v_镜头x = -425.0
```

String/number combinations remain in compatibility code whenever the direct
operator candidate is invalid. Names can be maintained independently with
the `--names` overlay.

## Scope

The probe currently covers +, -, *, /, ==, < and >. It deliberately defers
operator expressions involving custom reporter procedures where source-order
materialization and cancellation handling must remain intact. It does not
replace the renderer, scheduler, or asynchronous action compatibility layer.
