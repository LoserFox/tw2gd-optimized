# Pen query raster refinement

This change improves the **CPU silhouette used by collision/color sensing**.
It is not a claim of screen-pixel identity between Godot and every GPU.

## Measured reference

The oracle draws actual Pen strokes and stamps using the pinned
TurboWarp scratch-render commit `5b4834d069f240ae8e10ae5488f0eb00722f05e8`
through Chromium/SwiftShader WebGL, then queries the real renderer.

- Original fixture: 232 cases, four color queries each, 919/928 matched.
- Refined CPU raster: 928/928 for the original fixture.
- Extended independent axis orientation, reversal, translation, and
  fractional-endpoint cases: 484 cases, 1,936/1,936 color queries matched.
- Existing bitmap alpha/color collision fixture: 1,260/1,260 matched.
- Neither the original expected outcomes nor the color tolerance were
  weakened. The new regression requires zero mismatches.

The old analytic capsule model did not account for the measured
software-WebGL rasterizer's subpixel placement. Axis-aligned line quads
are now interpolated using their 1/16-pixel snapped edges. For example,
the fully opaque five-pixel-wide horizontal line has a measured
alpha byte of 131 at the relevant fringe, rather than the ideal capsule
value of 128. The reference's pixel-centered one-pixel half-alpha
strokes also have orientation-sensitive 127/128 ties; the interpolation
compatibility rule is tested across independent orientations and offsets.

Those tie behaviors are renderer-specific and should not be generalized
to arbitrary GPUs. The Godot visible Pen rendering path remains
separately implemented using its native viewport and drawing resources.

## Behavioral oracle improvements

`scripts/browser-oracle.js` can batch observation writes while retaining the
deterministic clock, input and random stream. Optional environment variables:

- `TW2GD_ORACLE_BATCH=8`: flush observations in batches, reducing per-frame
  transfer overhead. If a browser stalls, the last partial batch may be lost.
- `TW2GD_ORACLE_PROGRESS=1`: emit load/frame diagnostics.
- `TW2GD_ORACLE_SYNC_GL=1`: explicitly drain the software GL queue for diagnosis.
- `TW2GD_ORACLE_IN_PROCESS_GPU=1`: alternate Chromium GPU execution mode.
- `TW2GD_ORACLE_HIDE_CANVAS=1`: use the pinned VM's normal hidden-page behavior
  to skip presenting the canvas, **not** the real renderer's Pen, stamps,
  collision and color sensing. State/behavior verification only.

A fresh instrumented visible-page original run, with deterministic clock
and CPU sensing first, completed all 1,450 frames that were requested.
A second run reached 1,527 completed frames before intermittent browser
stalling. All 1,527 frames matched Godot: 1,291,133 scalar observations,
maximum absolute numerical error 2.85e-14, all 30,647 random calls identical.
These data extend the earlier 1,271-frame battle prefix. They do not establish
100% game coverage. The subsequent 2,003 native-frame replay is checked
separately against its compatible Godot baseline.
