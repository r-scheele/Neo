# Neo status animation (Rive)

`neo-status.riv` is the small animated status mark on the city landing page: a central
node inside an orbit ring, standing for the Neo landmark that coordinates a city. It is
an original abstract drawing, not the Neo logo. `../rive-status.js` plays it; the page
keeps its CSS indicator whenever that module rejects.

## Status of the built file

The source in `src/` compiles and every state renders in the Rive CLI's headless
renderer. **`neo-status.riv` has not been written yet**: Rive CLI 1.15.0 only saves a
`.riv` from `--publish`, and `--publish` needs a signed-in Rive account (`rive login`),
even for a file with no scripts. Until it exists, `/assets/landing/city/rive/neo-status.riv`
is a 404, `mountRiveStatus()` rejects, and the page shows its CSS indicator.

## Contract

| Item | Value |
| --- | --- |
| Artboard | `NeoStatus`, 96 x 96, transparent (no background fill) |
| State machine | `Status`, the artboard default |
| View model | `NeoStatus`, bound to the artboard; the web runtime binds it with `autoBind: true` |
| `state` (number) | `0` idle, `1` listening, `2` processing, `3` waiting, `4` completed, `5` error |
| `reducedMotion` (boolean) | `true` makes every state an instant still pose |

The state is a view model number rather than a state machine number input. Rive's docs
mark state machine inputs as deprecated in favour of view model data, and the CLI can
only drive view model data (`--data`), so this is the form that could be verified.

Each value has two transitions from Any State. While `reducedMotion` is false, the
transition blends over 120 to 260 ms into the animated state. While it is true, the
transition is instant and goes to a still pose: the same timeline at `speed="0"`, or
`Completed Still` for completed.

| State | Motion | Colour |
| --- | --- | --- |
| idle | 3 s breathing of node and halo (ping-pong) | `#126b8e` |
| listening | ring at full brightness, gentle swell (1 s ping-pong) | `#126b8e` |
| processing | the orbit dot goes round the ring every 1.2 s | `#126b8e` |
| waiting | node pulse and a ripple every 2 s | `#126b8e` |
| completed | node and ring turn green, a burst ring expands, a check draws on; plays once and holds | `#1b7748` |
| error | node and ring turn red, one shake; plays once and holds | `#b3261e` |

Colours follow the landing page's design system (Neo teal for activity, the WhatsApp green
for completion). Before this file is published (issue #201), the idle and waiting loops
should become still poses: the page avoids motion that repeats without a reason, and the
indicator only needs to move while Neo is doing something.

Every timeline keys the same 20 properties, so a state never inherits a value from the
state before it.

## Rebuild

Install the CLI (`curl -fsSL https://releases.rive.app/cli/install.sh | sh`, which puts
`rive` in `~/.rive/bin`). The source was written and checked with `rive 1.15.0`.

```bash
cd landing/city/rive/src
rive . --verify                      # compile, no login, writes nothing
rive inspect . --summary             # wiring problems; expect "problems": []
rive login                           # once; a browser approval
rive . --publish --output-dir=..     # writes ../neo-status.riv
```

`--publish` counts against the Rive workspace's monthly CLI allowance. If the account's
plan adds the Rive watermark, the publish prints a `watermarked:` line. Check the output
before you commit the file. `src/rive.yaml` can set `alwaysWatermark`, but nothing can
turn the watermark off locally.

## Verify

No login is needed for these checks:

```bash
cd landing/city/rive/src
rive . --verify
rive inspect . --summary
# one state, 4x size, 60 frames after switching:
rive . --screenshot=/tmp/completed.png --viewport=384x384 --fit=contain --data=state=4 --advance=60
# reduced motion:
rive . --screenshot=/tmp/still.png --viewport=384x384 --fit=contain --data=reducedMotion=true --data=state=2 --advance=30
```

`rive . --commands=<file>` runs many `data state=N`, `advance N` and `screenshot <png>`
steps in a single process.

The runtime that plays the file is in `../vendor/rive/`. `VERSION.txt` there records its
version, integrity and sizes.

## Provenance

- The `src/neo-status.rml` RML was written by hand against `rive docs` and `rive schema`
  from CLI 1.15.0. It uses no scripts, images, fonts or generated art (`rive illustrate`
  was not used).
- The shapes are an ellipse node, a halo, an orbit ring, an orbit dot, a burst ring and a
  three-point check path.
