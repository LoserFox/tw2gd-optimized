# Godot-native integration: signals, InputMap and editor assets

Generated game code should resemble an editable Godot project, while
Scratch-specific semantics live at explicit compatibility boundaries.

## Signals (`signalBroadcasts`)

Emit a named GDScript signal for each statically known broadcast.
Dynamic message strings use a generic bus method. Generated implementation
uses real `signal`, `connect` and `emit` syntax:

```gdscript
# events.gd
signal message_hello(jobs: Array)

func connect_scheduler(scheduler) -> void:
    message_hello.connect(Callable(scheduler, "_dispatch_broadcast").bind("hello"))

# game actor
clock.events.message_hello.emit([])
```

For broadcast-and-wait a caller supplies a job array to the signal and
then waits for the queued jobs through the original scheduler. Signals
do not directly execute Scratch user scripts synchronously: the connected
router enqueues receivers in current layer/clone order, preserves existing
thread restarts, and returns matching jobs. Native registration uses callable
method references rather than constructed string callables when possible.
`--no-readable-signalBroadcasts` retains legacy string dispatch.

## InputMap (`nativeInputMap`)

Static known keys become editable Godot action bindings under
`project.godot [input]`, e.g. `scratch_key_z`, `scratch_key_left_arrow`.
The generated game calls `clock.action_pressed("scratch_key_z", "z")`,
which uses Godot InputMap in normal play and the deterministic Scratch key
state during replay. Key hats route native action events into the
ordered Scratch scheduler. Logical keys, not physical scan codes, are
used so layout semantics remain intact. Dynamic or unsupported key names
retain the existing compatible reporter and event path. The option can
be disabled independently.

## Native asset resources (`nativeAssetResources`)

Costumes and sounds become typed Godot `.tres` resources, referenced by
the scene through the exported `scratch_assets` property. The editor can
open or change texture/audio resources and their original names, centers
and bitmap resolution values. The generated actor initializes directly
from `scratch_assets.costumes()` / `scratch_assets.sounds()`. Centers use
scalar PackedFloat64Array values instead of quantizing via Vector2.

Clones share the same immutable asset resource while copying independent
runtime actor state. This avoids constructing an unnecessary AnimatedSprite2D
or AnimationPlayer abstraction for Scratch costumes, whose center, timing,
and arbitrary costume switches are separate from conventional frame
animation. The Sprite2D, ShaderMaterial and Pen viewport continue to use
native Godot rendering types.

`--no-readable-nativeAssetResources` restores the asset loading script
(`splitAssets`) or inline array (if that switch is also disabled). The
resource setting takes precedence over the script asset layout.

## CPU benchmark, not game FPS

`scripts/benchmark-tw.js` benchmarks the same compiled SB3 procedure on the
actual pinned TurboWarp JS compiler, generated GDS, a native operator trial,
and C# hotspots. Each timing is a median of five warm runs with 1,000,000
increments / 12,000,000 verified final score; no renderer or import time:

| Backend | Median |
| --- | ---: |
| TurboWarp compiled JS | 0.667 ms |
| GDScript with compatible operations | 357.873 ms |
| GDScript native operator trial | 66.719 ms |
| Godot C# hotspot (including interop) | 11.065 ms |

Native emission is ~5.36x faster than the compatible GDS version for this
synthetic recurrence, and C# is faster again. TurboWarp's optimizing JS JIT
is still far faster on this particular computation. This does **not**
predict actual game frame rate: rendering, collision, scheduling,
memory and GPU effects require a representative engine-level benchmark.
Exact measurements: `tw-vs-godot-benchmark-20261223.json`.

## Real project verification

Dusttrust was re-emitted with named native signals, InputMap, editor-visible
asset resources, the sMath compatibility class and the 620-site native trial.
The 360-frame original menu replay matches all 387,379 scalar observations,
with maximum numeric error 2.85e-14 and identical 10,902 RNG calls.
The original map/encounter replay prefix matches all 1,271 available frames,
1,037,457 scalar observations and 28,542 RNG calls. The longer deterministic
2,003-frame native replay matches the compatible probe exactly in all
1,809,279 scalar observations and 34,080 RNG calls.

Unit tests compare the native signal bus to legacy dispatch and verify an
actual InputMap action with Godot. A separate asset-resource test bit-compares
the two fractional SVG rotation center coordinates read back from a .tres
resource against the original IEEE Float64 values. Resource editing uses
aligned arrays of the metadata fields; when adding or removing costumes,
keep their names, textures, centers, resolutions and format flags aligned.

No full-game or hardware-GPU claim follows from those traces.

### Exact resource metadata audit

The first real resource audit read all 14 generated asset resources back
through Godot. It identified only three costume entries, four scalar centers,
where Godot's text resource parser lost one ULP. For example, the
original center `1988.5195195195201` was read as `1988.51951951952`.

The resource now stores hidden original Float64 bytes alongside a mirror
of the editable numeric property. If the Inspector field still equals its
parsed mirror, the runtime decodes the original exact double; an actual
Inspector edit takes precedence. This keeps the editor-native resource
and corrects the precision at its semantic boundary. The final full audit
of 3,261 costume references plus 65 audio references (3,326 entries across
14 resources) returned zero mismatches. A regression verifies the actual
counterexample and an Inspector numeric edit.

The upstream fixture audit before this metadata-only correction matched
111/111 native executable assertion streams, 428 assertions. See
`native-integration-regression-20261223.json`. The precision-specific
unit regression and full real-project asset readback ran after the
correction.
