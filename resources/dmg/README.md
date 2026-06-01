# DMG installer theme

Assets for the themed macOS `.dmg` install window (the "drag TwinMind →
Applications" window). Wired up in `electron-builder.json` under the `dmg` key.

## How a themed DMG works

The window is **one flat background image** plus **two real icons** that Finder
drops on top at coordinates we specify:

- `background.png` / `background@2x.png` — the flattened art: background, logo,
  "Welcome to TwinMind" text, and the dashed drag hint. It must **not** contain
  the TwinMind or Applications icons (Finder draws the real ones on top; baking
  them in would double them up).
- The **TwinMind app icon** is the app's own icon (`resources/mac/icon.icns`),
  placed automatically — `contents` entry `type: "file"`.
- The **Applications folder** is a real symlink — `contents` entry
  `type: "link", path: "/Applications"`.

## Source dimensions (from Figma node 117-147)

- Frame / window: **729 × 587** (1×). `background.png` is 729×587,
  `background@2x.png` is 1458×1174.
- Icon boxes are 96 × 134 (96×96 icon + 16 gap + label). Icon **centers**:
  - TwinMind: box left 152 / top 227 → center **(200, 275)**
  - Applications: box left 480 / top 227 → center **(528, 275)**
- `iconSize` = 96.

`window.width/height` must equal the 1× background size, and the `contents`
x/y are icon centers in that same top-left-origin pixel space.

## Regenerating the retina background

electron-builder reads a single HiDPI `.tiff` that packs both resolutions.
After replacing the two PNGs, rebuild it:

```sh
tiffutil -cathidpicheck resources/dmg/background.png resources/dmg/background@2x.png \
  -out resources/dmg/background.tiff
```

If you change the frame size or move the icons, update `dmg.window` and
`dmg.contents` in `electron-builder.json` to match, then rebuild and re-verify.

## Verifying

```sh
npm run build:mac          # produces release/TwinMind-<ver>.dmg (notarization
                           # is skipped if Apple creds aren't in the env)
open release/*.dmg         # mount and eyeball against the Figma frame
```

If the icons sit slightly off the painted slots, nudge the `contents` x/y by a
few px and rebuild — Finder's title-bar chrome can introduce a small offset
that's only visible once mounted.
