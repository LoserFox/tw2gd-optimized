# Native collision, project configuration and real-project replay

This checkpoint extends the native GDScript backend with renderer-compatible
bitmap collision, touching color, color masks, stage-edge silhouettes, Pen
sampling, deterministic input/RNG replay and TurboWarp project settings.
The actual generated Godot project does **not** embed the Scratch VM.

## Regressions

- Pinned TurboWarp VM `1b700bf6530aa26466cf584ccba8069133bc53ab`:
  111 native executable fixture assertion streams matched, 428 assertions
  (`native-regression-20261223.json`). The 114-file audit also identified one unsupported
  fixture, one malformed block graph (missing `bd`), and one Pen Dolphin fixture
  that generated successfully but does not supply an executable assertion stream.
- Actual pinned TurboWarp renderer
  `5b4834d069f240ae8e10ae5488f0eb00722f05e8`: 1,260/1,260 synthetic bitmap collision
  queries matched. Pen: 919/928 actual WebGL queries matched (nine known
  edge/alpha discrepancies explicitly recorded in the regression).
  These are coverage of measured observations, not proof of 99% game compatibility.
- Real Dusttrust case (`case/dusttrust`, commit
  `b6a8a28d35b58c9817f950a82cae2fb935134a41`): 14 targets, 15,828 blocks,
  103 procedure definitions, 3,173 verified original assets. The source project
  configures 640x480, 60 FPS, HQ rendering, fencing and miscLimits disabled.
  Both the original VM+renderer and Godot 4.8 ran the same deterministic replay.
  **145/145 logical frames matched**, including two Z-key presses and the
  beginning of the menu transition: 199,168 scalar observations, 170,652 numeric
  observations (170,261 exact), maximum absolute numeric error 2.85e-14,
  and 5,074/5,074 RNG calls matching value and frame. This is a verified
  input-driven prefix, **not** proof of complete gameplay, pixel identity or
  benchmarked GPU performance. No raw game data is copied into this branch.

## Reproduce locally

The compiler can recognize mislabeled audio containers. FFmpeg is only required
when an actual MP4/AAC container must be converted to Godot-compatible PCM WAV.

    mkdir -p build/cases
    # If authorized to access the case branch, reconstruct the original archive:
    git show case/dusttrust:test/fixtures/dusttrust.sb3.part00 > build/cases/dusttrust.sb3
    git show case/dusttrust:test/fixtures/dusttrust.sb3.part01 >> build/cases/dusttrust.sb3
    git show case/dusttrust:test/fixtures/dusttrust.sb3.part02 >> build/cases/dusttrust.sb3
    sha256sum build/cases/dusttrust.sb3
    # 761ac0856795c74d7fad8f5ac724050d368a83120fb1758a8da595ed80efbf8e

    node src/cli.js build/cases/dusttrust.sb3 build/dusttrust-godot
    godot --headless --path build/dusttrust-godot --editor --import

Browser oracle verifier dependencies are deliberately separate from the product.
Install esbuild, playwright, buffer, process, scratch-audio and the renderer's
dependencies in a local verifier dependency directory; check out the pinned
renderer source. Use a locally installed Chromium (software WebGL is sufficient)
and set `TW2GD_ORACLE_DEPS` to the verifier node_modules directory,
`TW2GD_RENDER_SOURCE` to the renderer checkout, and `TW2GD_CHROMIUM` to the
Chromium executable.

    node scripts/build-browser-oracle.js /tmp/tw2gd-oracle.js
    export TW2GD_ORACLE_BUNDLE=/tmp/tw2gd-oracle.js
    printf '%s\n' '[[60,"key","z",true],[63,"key","z",false],[120,"key","z",true],[123,"key","z",false]]' > /tmp/tw2gd-input.json
    node scripts/browser-oracle.js build/cases/dusttrust.sb3 /tmp/tw2gd-reference.jsonl 145 /tmp/tw2gd-input.json
    godot --headless --path build/dusttrust-godot --fixed-fps 60 --quit-after 146 -- --rng-seed=123456789 --trace-rng --trace-behavior --render-semantics --replay-input=/tmp/tw2gd-input.json > /tmp/tw2gd-native.log
    node scripts/compare-browser-trace.js /tmp/tw2gd-reference.jsonl /tmp/tw2gd-native.log

The oracle accepts local native/Pen projects, blocks external network requests,
and streams each frame on disk. Data comparison checks shape and scalar types,
with numeric tolerance max(1e-8,1e-9*max(abs(expected),abs(actual))).
RNG frame/index/value arrays are compared exactly. The live scene, rendering
effects, audio synchronization, battle and all subsequent branches still need
separate longer replay and visual comparisons.
