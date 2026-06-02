#!/usr/bin/env node
/**
 * build-tray-icon — generator for the macOS tray (menu-bar) icons.
 *
 * Run with `node scripts/build-tray-icon.cjs` whenever the design changes;
 * the resulting `iconTemplate.png` (16×16) + `iconTemplate@2x.png` (32×32)
 * are committed under `resources/tray/`. macOS auto-loads the `@2x` variant
 * on Retina displays when the @1x path is passed to
 * `nativeImage.createFromPath`, and `setTemplateImage(true)` (Tray.ts) makes
 * the silhouette auto-tint per menu-bar theme — so the artwork must be pure
 * black + alpha; the RGB channels are ignored.
 *
 * Source of truth is `resources/tray/tray-template.svg`: the brand circle with
 * the "i" knocked out as a transparent hole. We rasterise it with `rsvg-convert`
 * (librsvg) so the curves stay anti-aliased. If `rsvg-convert` isn't on PATH,
 * install it with `brew install librsvg`. The committed PNGs mean nobody needs
 * librsvg unless they're regenerating after a design change.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const trayDir = path.resolve(__dirname, '..', 'resources', 'tray');
const svgPath = path.join(trayDir, 'tray-template.svg');

function render(size, outName) {
  const outPath = path.join(trayDir, outName);
  const res = spawnSync(
    'rsvg-convert',
    ['-w', String(size), '-h', String(size), svgPath, '-o', outPath],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  if (res.error && res.error.code === 'ENOENT') {
    console.error(
      'rsvg-convert not found. Install it with:  brew install librsvg',
    );
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`rsvg-convert failed for ${outName} (exit ${res.status})`);
    process.exit(res.status ?? 1);
  }
  console.log('Wrote', outPath);
}

function main() {
  if (!fs.existsSync(svgPath)) {
    console.error('Missing source SVG:', svgPath);
    process.exit(1);
  }
  fs.mkdirSync(trayDir, { recursive: true });
  render(16, 'iconTemplate.png');
  render(32, 'iconTemplate@2x.png');
}

main();
