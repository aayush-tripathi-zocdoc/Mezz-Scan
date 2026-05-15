#!/usr/bin/env node
// Adapter for @zinc/component-usage (Zocdoc/zinc · packages/component-usage).
//
// Reads a results.json produced by `npx @zinc/component-usage --output ...`
// and emits a compact prop-index keyed by "<repo>:<variant>" so /mezz-scan
// queries can join prop-distribution data into the CSV.
//
// Usage:
//   node scripts/merge-zinc-usage.mjs \
//     --usage path/to/zinc-usage.json \
//     --out   out/prop-index.json
//
// The prop-index shape is intentionally small so query.mjs can load it cheap:
//
//   {
//     "scanDate": "...",
//     "byKey": {
//       "Zocdoc/frontend-monorepo:Modal": {
//         "usageCount": 312,
//         "topProps": [
//           { "name": "variant", "value": "primary", "count": 220 },
//           { "name": "variant", "value": "secondary", "count": 60 },
//           { "name": "onClose",  "value": null,      "count": 312 }
//         ]
//       },
//       ...
//     }
//   }

import fs from 'node:fs';
import path from 'node:path';

const TOP_N = 3;

function parseArgs(argv) {
  const a = { usage: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--usage' || k === '-u') a.usage = argv[++i];
    else if (k === '--out' || k === '-o') a.out = argv[++i];
  }
  return a;
}

function topPropsFor(component) {
  const flat = [];
  for (const [name, entry] of Object.entries(component.props || {})) {
    if (entry.values) {
      for (const [value, count] of Object.entries(entry.values)) {
        flat.push({ name, value, count });
      }
    } else {
      flat.push({ name, value: null, count: entry.count ?? 0 });
    }
  }
  flat.sort((a, b) => b.count - a.count);
  return flat.slice(0, TOP_N);
}

function buildIndex(usage) {
  const mezz = usage?.designSystems?.mezzanine;
  if (!mezz) throw new Error('zinc-usage.json missing designSystems.mezzanine');

  const byKey = {};
  for (const [repo, repoEntry] of Object.entries(mezz.repos || {})) {
    for (const pkgEntry of Object.values(repoEntry.packages || {})) {
      for (const [variant, compEntry] of Object.entries(pkgEntry.components || {})) {
        const key = `${repo}:${variant}`;
        byKey[key] = {
          usageCount: compEntry.usageCount ?? 0,
          topProps: topPropsFor(compEntry),
        };
      }
    }
  }
  return { scanDate: usage.scanDate ?? null, byKey };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.usage || !args.out) {
    console.error('Usage: node merge-zinc-usage.mjs --usage <file.json> --out <out.json>');
    process.exit(2);
  }
  const raw = fs.readFileSync(args.usage, 'utf8');
  const usage = JSON.parse(raw);
  const index = buildIndex(usage);
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, JSON.stringify(index, null, 2));
  const n = Object.keys(index.byKey).length;
  console.error(`[merge-zinc-usage] wrote ${args.out} (${n} variant×repo entries)`);
}

main();
