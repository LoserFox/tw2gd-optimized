# Readable native GDScript emission

Readable emission is enabled by default and is independent of the IR
optimization profile and the optional C# hotspot backend. Every presentation
or conservative code simplification can be independently enabled or disabled.

```sh
# All sixteen readability switches (default)
node src/cli.js game.sb3 build/game --readable

# Legacy output layout; independently keep the existing IR optimizations
node src/cli.js game.sb3 build/game-compact --compact

# Choose exactly these two switches, with all others off
node src/cli.js game.sb3 build/game-layout --readability=splitAssets,wrapExpressions

# Keep all defaults, but preserve every scheduler-context argument/check
node src/cli.js game.sb3 build/game-debug --no-readable-contextFreeProcedures

# Start compact and enable one switch; options are applied in command order
node src/cli.js game.sb3 build/game-source --compact --readable-sourceMap

# Legacy presentation and baseline optimization profile
node src/cli.js game.sb3 build/game-baseline --compact --baseline
```

| Switch | Purpose |
| --- | --- |
| `splitAssets` | Move costume and sound tables to per-actor scripts in `metadata/`. Asset order, names, centers, resolution and runtime loading semantics remain unchanged. |
| `formatData` | Format large array initializers and snapshot dictionaries with one entry per line; move variable lookup, monitor and snapshot glue after handwritten-style game logic. |
| `wrapExpressions` | Break long generated expressions at existing grouping delimiters without touching string literals or changing evaluation order. |
| `sourceMap` | Add original actor/procedure/event labels and output `source-map.json` with original Scratch block IDs and emitted GDScript line numbers. |
| `contextFreeProcedures` | Remove `_ctx` and cancellation checks across only statically proven context-free custom procedures. Yielding, thread operations, recursion and unknown commands retain context. |
| `mathHelpers` | Render Scratch's degree-based, ten-decimal-rounded sine/cosine as named helper functions instead of inline arithmetic. |
| `typedState` | Infer numeric state declarations from initial values and every reachable assignment, including cross-sprite writes to Stage. Mixed or unproved state remains Variant. |
| `commandProcedures` | Emit ordinary void procedures when there is no value-return statement and no reporter call site. |
| `collapseCasts` | Remove proven identity number conversions, use native comparisons for proven non-NaN numeric operands, and emit compound assignments only where the left-hand state is provably numeric/non-NaN. |
| `arithmeticHelpers` | Group Scratch coercion inside semantically named arithmetic/compare operations instead of repeatedly nesting number() in source. Statically numeric math remains infix. |
| `numericArguments` | Infer arguments used exclusively through numeric conversion, move conversion to invocation boundaries, and emit typed float parameters without pretending that mixed arguments are numeric. Disabled in raw closure-probe builds. |
| `foldDegrees` | Fold verified constant mathematical degree-to-radian conversions into readable PI fractions in native trigonometric trials; do not fold dynamic angles or change Scratch rounding. |
| `sMathClass` | Namespace compatible arithmetic, coercion and degree-based trigonometry through the standalone sMath script instead of Actor helper names. Disable to emit legacy adapter calls. |
| `signalBroadcasts` | Generate named Godot signals for static broadcasts and connect them to the order-preserving Scratch scheduler; dynamic broadcasts use the same bus. |
| `nativeInputMap` | Export static key bindings as native Godot InputMap actions with a replay-aware input boundary. |
| `nativeAssetResources` | Generate editor-visible .tres costume/audio resources and expose their metadata on actors; takes precedence over splitAssets. |

The equivalent programmatic API is `compile(buffer, {readability: false})`
or `compile(buffer, {readability: {splitAssets: false}})`. Object settings
override defaults. All sixteen are independent of `simplify` and
`csharpHotspots`. Use `--compact --baseline` for the most conservative
pre-readability output. Human-readable layout is not optimized for minimum
byte count; the existing closure-based IR optimization search is separate.

## Maintainable naming overlays

Use a reviewed JSON naming file, independent of the formatting switches.
It maps stable source IDs and procedure variants to developer-selected
identifiers. No guessed translations are applied automatically. For example,
with the repository's demo project:

```json
{
  "targets": {
    "Arrow": {
      "procedures": {
        "Wadvance %s": {"name": "advance_player", "args": ["distance"]}
      }
    }
  }
}
```

```sh
node src/cli.js examples/demo.sb3 build/demo-named --names=names.json
```

Variable aliases use the original ID shown in the source map
(`"variables": {"score-id": "score"}` within the Stage target, for example).
Aliases are validated for syntax, duplicate identifiers, reserved names and
known runtime members. The compiler still applies original Scratch names
for runtime strings, costume labels, broadcasts and variable monitoring.
The overlay is safe to keep under source control and reapply after editing
the SB3; stale source IDs fail explicitly rather than guessing.

## Dusttrust case study

Comparison of the same game, same input trace, same runtime and RNG seed:
original compact generated actors vs the first six-switch readable layout. The
subsequent semantic switches are separately validated.

| Measured output | Before | After |
| --- | ---: | ---: |
| Longest generated actor-script line (Unicode code points) | 165,840 | 622 |
| Actor-script lines longer than 160 characters | 888 | 13 |
| Procedure signatures carrying scheduler context | 90 | 65 |
| Generated cancellation checks | 1,936 | 1,552 |

The file is a real 14-target, 15,828-block project. All 377 emitted
event/procedure function mappings were checked against their actual generated
line numbers. The 363 logical frame before/after native replay compared
389,545 scalar values, including 328,606 numeric values, with **zero
numeric error** and 10,962/10,962 RNG calls identical. On the available
original TurboWarp+Renderer observation prefix, the first 187/187 frames
matched, 247,856 scalar values and 6,768 exact RNG calls. The long original
software-renderer run did not complete beyond this prefix; the 363-frame
result is native-to-native, not complete upstream behavioral verification.

## Native runtime performance

The Pen CPU collision surface now defers compositing by 32x32 tile, preserving
the original ordering of strokes and immutable stamp snapshots within every
tile. Fully opaque foreground pixels stop color compositing immediately, so
covered Pen paint does not incur a readback. The same native input replay
completed 363 frames; prior full-surface flush did not complete that replay
within its 180-second test limit. The tested bitmap/Pen query result set
remains unchanged (1,260/1,260 bitmap, 919/928 Pen; nine explicitly recorded
shader-edge discrepancies). Software-only headless timing is not real
hardware rendering performance.


## Semantic readability validation

The 111 executable upstream fixture assertion streams (428 assertions)
also match with typed state, context-free/void procedures, cast collapse and
arithmetic helpers enabled, before numeric argument specialization
(`maintainable-regression-20261223.json`). The fully named version including
numeric argument specialization has also passed the targeted alias/number
conversion and legacy-vs-readable tests. On Dusttrust, the final version
again completed the same 363 native frames, with all 389,545 leaves and
10,962 RNG calls **exactly** equal to the pre-readability native trace.
It also produces the following actual source with a user-reviewed naming overlay:

```gdscript
func move_soul(distance: float, angle: float) -> void:
    stage.soul_x = scratch_add(stage.soul_x, scratch_multiply(distance, scratch_cos(angle)))
    stage.soul_y = scratch_add(stage.soul_y, scratch_multiply(distance, scratch_sin(angle)))
```

The two coordinates are deliberately still dynamic: the source project copies
values from a general-purpose round temporary and the mixed-type UI state
variable back into them. They cannot be blindly declared float. Parameter
conversion is safe because every use of both custom procedure arguments is
numeric; the original Scratch coordinate coercion is retained in named math
helpers. This is a code maintenance decision, not simply a text layout change.

See [native function candidates and human review](native-functions.md) for the independent primitive selection modes and angle domain rules.

See [native Godot integration](native-integration.md) for signals, InputMap, resources and the CPU-only benchmark.
