# Native function candidates, angle domains and human review

The counterexample-driven selection engine also covers built-in functions,
not just arithmetic operators. Native (absf, floorf, ceilf, sqrt, log,
exp, pow) are already emitted in the conservative compiler where their
Scratch semantics are supported. Additional candidates are evaluated on
the same input trajectory.

## Independent switches

```sh
# Observe both operators and functions (default if operators=probe)
node src/cli.js game.sb3 build/probe --operators=probe

# Observe only function replacements
node src/cli.js game.sb3 build/functions --operators=off --functions=probe

# Safe domain check for both native operators and native functions
node src/cli.js game.sb3 build/guarded --operators=guarded --functions=guarded

# Test the source-bound, observed profile
node src/cli.js game.sb3 build/trial --operators=trial --functions=trial \
  --operator-profile=profile.json
```

`--functions=off|probe|guarded|trial` controls functions independently of
`--operators`. The same profile aggregates both kinds of sites. The
`operator-lab` works on both together, using the final trajectory
comparison to downgrade compositions that fail. The production compiler
still preserves semantics outside an observed trajectory; experimental
direct trials must not be described as a proof for all input.

### Angle conversion

`--readable-foldDegrees` folds only preverified constant mathematical
degree-to-radian conversions into PI fractions.
`--no-readable-foldDegrees` keeps the explicit `deg_to_rad` call.
For example, a selected native sine call changes from
`sin(deg_to_rad(90.0))` to `sin(PI / 2.0)`. Canonical angles are
bit-compared to installed Godot, including negative angles and signed zero.
Unsupported or nonconstant conversions are left as calls. The switch is
independent of math helpers; a rejected Scratch sine still retains its
required 10-decimal rounding.

Distinguish the three domains rather than globally substituting angles:

- Scratch heading: 0 degrees points up, 90 points right. Godot sprite
  rotation has 0 degrees to the right: use `rotation_degrees = heading - 90.0`.
- Mathematical trig: Scratch uses degrees, Godot radians. No heading offset
  belongs in mathematical sine/cosine.
- Scratch coordinates have positive Y up; Godot 2D has positive Y down.
  Translate only at the rendering boundary. Preserve Scratch double-valued
  motion state, pen interactions and collision semantics.

These cardinal heading/coordinate cases are also exercised against the
actual Godot runtime.

## Reviewer data and source comments

A profiling build records the first real counterexample at each rejected
site, with frame, operation, typed inputs, precise expected result,
candidate result (or invalid-domain reason), and bounded list/string
summaries. No attempted candidate changes the value returned by the probe.
Profiles generated from fresh probes contain these cases; legacy counters
without saved inputs are explicitly labeled as lacking a concrete example.

The trial build emits both `operator-review.json` for tooling and
`operator-review.md` for human review. Each case has a stable
`TW-...` identifier, original IR owner/path, native candidate expression,
compatibility semantics, pinned upstream source implementation reference,
generated file and line, observation counts and example. At the affected
source expression, a short comment refers back to that identifier, e.g.:

```gdscript
# Scratch semantics: sMath.sin_deg(x): degrees, followed by rounding to 10 decimal places; native sin(deg_to_rad(x)) rejected [TW-...]
stage.v_屏幕移动y = -50.0 + (50.0 * sMath.sin_deg(sMath.number(stage.v__回合)))
```

Human-readable reports can remain with the generated project. For a new
manual decision, modify the selected list in the source-bound profile
(restricting it to eligible sites); rejected sites require corrected
candidate semantics and fresh counterexample tests rather than silently
overriding an observed difference.

### Actual synthetic regression cases

| Input | Original compatibility semantics | Native candidate |
| --- | --- | --- |
| round(-1.5) | -1 | roundf(-1.5) = -2 |
| length("😀") | 2 UTF-16 code units | String.length() = 1 |
| mod(-5, 3) | 1 | fmod(-5, 3) = -2 |
| find numeric 1 in ["1", "ABC"] | 1 (Scratch 1-based) | Array.find + 1 = 0 |
| contains "abc" in ["1", "ABC"] | true | Array.has = false |
| sin(90 degrees) | 1 | sin(PI/2) = 1 |

### Injected wall clock

Ordinary game runs use real system time. Deterministic replay may inject
`--clock-epoch-ms=1800000000000`; date reporters then receive the epoch plus
logical frame time. The browser oracle accepts
`TW2GD_CLOCK_EPOCH_MS=1800000000000` to use the same input only for Scratch
date reporters, without replacing browser/global scheduler time or
random IDs. The operator lab sets an explicit epoch by default
(`--epoch-ms=...` changes it). Use the same epoch for original and native
input recordings.

The need is real: Dusttrust's FPS detector reads the real-world date value
multiplied by 1,000, so two otherwise equal native runs differ if performed
at different wall times. Inject time explicitly instead of downgrading
native operations for a false counterexample. A separate real VM+Godot
fixture verified the injected clock, 25/25 frames with zero numerical error.

## Coverage

The native function candidates cover round, sin, cos, tan, asin, acos, atan,
mod, string length and letter indexing, list indexing, list find/contains.
The safe guarded mode keeps original behavior for negative round ties,
non-BMP strings, mixed-type comparisons, invalid list indices, and random
list access. Broader project coverage comes from adding observations;
an unobserved candidate is not assumed equivalent.

### Optional explicit human decisions

The default profile never approves a recorded counterexample. To override a
review decision by its stable TW-... ID, use a separate, reviewable JSON file:

```json
{
  "TW-example": {
    "decision": "compat",
    "reason": "Preserve the original coercion on future unobserved inputs"
  }
}
```

Pass `--review-decisions=decisions.json` alongside a trial profile.
A reviewer may retain compatibility even for an eligible site. Native
selection despite a recorded numerical/value difference additionally
requires `--allow-reviewed-deviations`, a nonempty reason, and a site
without invalid-domain observations; the generated code and report mark
the explicit deviation. Invalid native type/domain combinations are never
overridden by this switch. Rerun original-vs-native trajectory validation
after any human decision. None of the reported Dusttrust trials uses
reviewed deviations.


### Standalone compatibility namespace: sMath

The generated game preloads `res://s_math.gd` as `sMath`. This is a pure
static GDScript class, independent of Actor, scene tree, clock and RNG.
Numeric coercion, comparison, JavaScript-style rounding/remainder/int32,
and degree-trig compatibility all live here. For example:

```gdscript
x += dx                         # proved native operation
x = sMath.add(x, dx)            # Scratch coercion is necessary
angle_sine = sMath.sin_deg(1.0) # Scratch 10-decimal rounding is necessary
```

Use `--no-readable-sMathClass` to retain the legacy Actor helper-call names;
they are thin forwarding adapters, not duplicated implementations. Stateful
randomness, list-random indexing, rendering, pen, audio and frame scheduling
remain on the runtime boundary. This keeps the math compatibility class
testable without constructing a Godot scene.


### Real-project result with sMath

The final Dusttrust profile combines two distinct input paths (menu and
walking around the map obstacle into the encounter) and deterministic
clock/random input:

- 6,053 candidate IR sites: 4,878 arithmetic/comparison, 1,175 functions.
- 761 sites actually exercised, 620 eligible for native trial (548 operators
  and 72 native functions). 141 observed locations retain compatibility.
- 1,733,808 candidate evaluations: 1,612,921 exact type/value matches, 11,136
  valid differing results, and 109,751 invalid native domains.
- All 141 retained locations have concrete recorded inputs and outcomes,
  generated file/line, and matching comments in the generated source.
- Final named, sMath-namespace trial: 2,003/2,003 native replay frames,
  1,809,279 scalar values, and 34,080 RNG calls exactly match the
  deterministic compatibility probe. The independently executed original
  TurboWarp VM+renderer encounter prefix also matches all 1,271 available
  frames, 1,037,457 values (max absolute numeric error 2.85e-14), and 28,542
  RNG calls. The second original menu input matches all 360 observed frames.
  The original long browser run timed out after frame 1,270; the rest of
  the 2,003-frame comparison is native-to-native, not upstream verification.
- All 111 executable upstream native assertion streams, 428 assertions,
  passed with sMath plus guarded arithmetic/function candidate modes.
  See `smath-regression-20261223.json`.

The review report includes real examples of mixed string/number operands,
out-of-range lists and rounding-sensitive sine. No manual reviewed-deviation
override was used.
