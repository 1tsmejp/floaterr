'use strict';

/**
 * One-off: inserts a `detect` block into each catalog entry.
 *
 * Done textually rather than by parse-and-restringify so the hand-tuned
 * formatting of the definitions (one setting per line) survives.
 *
 *   node tools/add-detect.js [--dry]
 */

const fs = require('fs');
const path = require('path');

const DETECT = {
  palworld: { imagePatterns: ['palworld'], envKeys: ['PUBLIC_PORT', 'ADMIN_PASSWORD', 'REST_API_PORT'], ports: [8211, 8212], paths: ['/palworld'] },
  valheim: { imagePatterns: ['valheim'], envKeys: ['SERVER_NAME', 'WORLD_NAME'], ports: [2456, 2457] },
  rust: { imagePatterns: ['rust'], envKeys: ['RCON_PASSWORD', 'SERVER_IDENTITY', 'RUST_SERVER_IDENTITY'], ports: [28015, 28016] },
  'v-rising': { imagePatterns: ['vrising', 'v-rising'], envKeys: ['SERVERNAME', 'WORLDNAME'], ports: [9876, 9877] },
  'the-forest': { imagePatterns: ['theforest', 'the-forest'], ports: [27015, 27016, 8766] },
  'sons-of-the-forest': { imagePatterns: ['sonsoftheforest', 'sons-of-the-forest', 'sotf'], ports: [8766, 9700] },
  empyrion: { imagePatterns: ['empyrion'], ports: [30000, 30004] },
  'ark-se': { imagePatterns: ['ark'], envMatch: { GAME: '^(ark|ark-se)$' }, envKeys: ['SESSION_NAME', 'SERVERMAP'], ports: [7777, 27015, 27020] },
  'ark-asa': { imagePatterns: ['asa', 'ark-ascended', 'arkascended'], ports: [7777, 27020] },
  '7-days-to-die': { imagePatterns: ['7dtd', '7daystodie', 'sdtd'], ports: [26900, 8081] },
  'conan-exiles': { imagePatterns: ['conan'], ports: [7777, 27015, 25575] },
  enshrouded: { imagePatterns: ['enshrouded'], ports: [15636, 15637] },
  'project-zomboid': { imagePatterns: ['zomboid', 'pzserver'], ports: [16261, 16262] },
  satisfactory: { imagePatterns: ['satisfactory'], ports: [7777, 15000, 15777] },
  'core-keeper': { imagePatterns: ['corekeeper', 'core-keeper'], envKeys: ['WORLD_INDEX'], ports: [27015] },
  soulmask: { imagePatterns: ['soulmask'], ports: [8777, 27015] },
  windrose: { imagePatterns: ['windrose'] },
};

const dry = process.argv.includes('--dry');
const dir = path.join(__dirname, '..', 'catalog');
let changed = 0;

for (const [id, detect] of Object.entries(DETECT)) {
  const file = path.join(dir, `${id}.json`);
  if (!fs.existsSync(file)) { console.log(`  skip ${id} (no such file)`); continue; }
  let text = fs.readFileSync(file, 'utf8');

  if (/"detect"\s*:/.test(text)) { console.log(`  skip ${id} (already has detect)`); continue; }

  // Render compactly: this block is reference data, not something to hand-edit.
  const body = JSON.stringify(detect);
  const block = `  "detect": ${body},\n\n`;

  // Insert immediately before "runtime", which every definition has.
  const marker = text.match(/^\s*"runtime"\s*:/m);
  if (!marker) { console.log(`  !! ${id}: no "runtime" key found`); continue; }
  const at = marker.index;
  text = text.slice(0, at) + block + text.slice(at);

  JSON.parse(text); // fail loudly rather than write a broken catalog entry
  if (!dry) fs.writeFileSync(file, text);
  changed++;
  console.log(`  ok  ${id}`);
}

console.log(`\n${changed} definition(s) ${dry ? 'would be' : ''} updated\n`);
