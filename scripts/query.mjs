#!/usr/bin/env node
// Query results.json the same way `/mezz-agent <component> <url|feature>` works.
//
//   node scripts/query.mjs --component Button --url /search
//   node scripts/query.mjs --component Popover --url "/practice/pt_*/calendar"
//   node scripts/query.mjs --component Modal --feature "insurance upload"
//   node scripts/query.mjs --component Tooltip
//
// On every invocation this script pulls the 12 repos and re-scans before
// answering, so results.json is always current. Pass --no-refresh to skip.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const RESULTS_PATH = path.join(ROOT, 'out/results.json');
const PROP_INDEX_PATH = path.join(ROOT, 'out/prop-index.json');
const RUN_SH = path.join(SCRIPT_DIR, 'run.sh');
const TMP_DIR = '/tmp';

// ---- @zinc/component-usage prop index (optional) ----
// Loaded from out/prop-index.json if present. Built by scripts/merge-zinc-usage.mjs
// from a Jason-style zinc-usage.json. Missing file = empty index, no enrichment.
function loadPropIndex() {
  if (!fs.existsSync(PROP_INDEX_PATH)) return { byKey: {} };
  try { return JSON.parse(fs.readFileSync(PROP_INDEX_PATH, 'utf8')); }
  catch { return { byKey: {} }; }
}
function formatTopProps(topProps) {
  if (!topProps?.length) return '';
  return topProps.map(p => p.value === null ? `${p.name}(${p.count})` : `${p.name}=${p.value}(${p.count})`).join('; ');
}
function repoFromPath(p) {
  // path format: "<short-repo>: <file>:<line>". Reconstruct full repo name.
  const short = (p.split(':')[0] || '').trim();
  return short ? `Zocdoc/${short}` : '';
}
function enrichRowWithProps(row, propIndex) {
  if (!propIndex || !propIndex.byKey) return row;
  const repo = repoFromPath(row.path);
  // variants may be a comma list; use the first canonical variant for the join
  const variant = (row.variants || '').split(',')[0].trim();
  if (!repo || !variant) return row;
  const hit = propIndex.byKey[`${repo}:${variant}`];
  if (!hit) return row;
  return { ...row, usage_count: hit.usageCount, top_props: formatTopProps(hit.topProps) };
}

function refreshResults() {
  console.error('[refresh] pulling all repos + re-scanning (use --no-refresh to skip)...');
  const t0 = Date.now();
  const r = spawnSync('bash', [RUN_SH], {
    stdio: ['ignore', process.stderr, process.stderr], // keep stdout clean for CSV
    cwd: ROOT,
  });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  if (r.status !== 0) {
    console.error(`[refresh] FAILED (exit ${r.status}) after ${secs}s — falling back to existing results.json`);
  } else {
    console.error(`[refresh] done in ${secs}s`);
  }
}

// ---- Component family table (subset of SKILL.md) ----
// Maps a user-typed component name to canonical family + variant names.
const FAMILIES = [
  { family: 'Avatar', variants: ['Avatar'] },
  { family: 'Button', variants: ['PrimaryButton','SecondaryButton','ButtonGhost','ButtonIcon','ButtonDestructive','ButtonSelect'] },
  { family: 'Checkbox', variants: ['Checkbox','CheckboxGroup','CheckboxNoText'] },
  { family: 'Choicetile', variants: ['ListTile','ListTileButton','CenteredListTile'] },
  { family: 'ErrorMessage', variants: ['ErrorMessage'] },
  { family: 'Flag', variants: ['Flag'] },
  { family: 'Link', variants: ['Link','UnstyledLink','HeaderLink','InlineLink'] },
  { family: 'List', variants: ['ListItem'] },
  { family: 'Modal', variants: ['Modal','ModalHeader','OverlayButtonGroup','CompactModal','EmptyModal','ConfigurableModal','ConfirmationModal'] },
  { family: 'Popover', variants: ['Popover'] },
  { family: 'Pill', variants: ['Pill'] },
  { family: 'Progressbar', variants: ['PrimaryProgressBar'] },
  { family: 'Prompt', variants: ['Prompt'] },
  { family: 'Radio', variants: ['PrimaryRadioButton','PrimaryRadioGroup'] },
  { family: 'Ratings', variants: ['StarRatingDisplay','StarRatingInput'] },
  { family: 'SegmentedControl', variants: ['SegmentedControl','Segment'] },
  { family: 'Select', variants: ['PrimarySelect'] },
  { family: 'Tag', variants: ['StatusTag'] },
  { family: 'Textarea', variants: ['Textarea','TextArea'] },
  { family: 'Textfield', variants: ['Textfield','TextField','SearchField'] },
  { family: 'Toast', variants: ['ToastManager','useToast'] },
  { family: 'Tooltip', variants: ['Tooltip'] },
  { family: 'Text', variants: ['Text'] },
  { family: 'Banner', variants: ['Banner'] },
  { family: 'Datepicker', variants: ['DateField','DatePickerInput','Calendar'] },
  { family: 'Globalnav', variants: ['GlobalNav'] },
];

function resolveFamily(input) {
  const q = input.toLowerCase();
  // exact family-name match wins
  const exact = FAMILIES.find(f => f.family.toLowerCase() === q);
  if (exact) return exact;
  // prefix/substring on family name
  const sub = FAMILIES.find(f => f.family.toLowerCase().includes(q));
  if (sub) return sub;
  // variant name match
  const byVariant = FAMILIES.find(f => f.variants.some(v => v.toLowerCase() === q));
  if (byVariant) return byVariant;
  return null;
}

// ---- URL → primary app routing (mirrors SKILL.md routing table) ----
// Returns an array of { repo, prefixes:[...], shellNote, label } describing which
// file-path prefixes belong to the page. shellNote becomes the CSV `shell` column
// for "main content" rows. Shell chrome (header/navbar) is appended separately.
function routeFor(url) {
  if (!url) return null;
  const u = url.replace(/^https?:\/\/[^/]+/, ''); // strip host if user pasted one
  const matches = [];

  // ---- Provider routes first (more specific than patient /practice/x/y) ----
  if (u.startsWith('/provider/inbox')) {
    matches.push({ repo: 'Zocdoc/frontend-monorepo', prefixes: ['webapps/provider-inbox/'], shellNote: 'inbox content', shell: 'provider' });
  } else if (/^\/provider\/pt_[^/]+\/home/.test(u) || u.startsWith('/provider/dash/')) {
    matches.push({ repo: 'Zocdoc/frontend-monorepo', prefixes: ['webapps/provider-dashboard-web-app/'], shellNote: 'dashboard', shell: 'provider' });
  } else if (/^\/practice\/pt_[^/]+\/calendar/.test(u)) {
    matches.push({ repo: 'Zocdoc/frontend-monorepo', prefixes: ['webapps/provider-calendar/'], shellNote: 'calendar content', shell: 'provider' });
  } else if (u.startsWith('/provider/config/settings')) {
    matches.push({ repo: 'Zocdoc/provider-fe-monorepo', prefixes: ['apps/settings/','shared/'], shellNote: 'settings', shell: 'provider-settings' });
    matches.push({ repo: 'Zocdoc/provider-settings-webapp', prefixes: [''], shellNote: 'settings', shell: 'provider-settings' });
  } else if (u.startsWith('/provider/join')) {
    matches.push({ repo: 'Zocdoc/frontend-monorepo', prefixes: ['webapps/provider-join/'], shellNote: 'provider join', shell: 'provider' });
  } else if (u.startsWith('/provider/professionalsschedule')) {
    matches.push({ repo: 'Zocdoc/frontend-monorepo', prefixes: ['webapps/'], shellNote: 'legacy HS', shell: 'provider' });
  }
  // ---- Patient routes ----
  else if (u === '/' || u === '') {
    matches.push({ repo: 'Zocdoc/frontend-monorepo', prefixes: ['webapps/patient-web-app/'], shellNote: 'patient home', shell: 'patient' });
  } else if (u.startsWith('/search')) {
    matches.push({ repo: 'Zocdoc/frontend-monorepo', prefixes: ['webapps/patient-web-app/'], shellNote: 'patient search', shell: 'patient' });
  } else if (u.startsWith('/doctor/') || /^\/practice\/[^/]+\/[^/]+$/.test(u)) {
    matches.push({ repo: 'Zocdoc/frontend-monorepo', prefixes: ['webapps/patient-web-app/','webapps/listing-web-app/'], shellNote: 'patient profile', shell: 'patient' });
  } else if (u.startsWith('/preview/booking/') || u.startsWith('/booking/')) {
    matches.push({ repo: 'Zocdoc/frontend-monorepo', prefixes: ['webapps/booking-web-app/'], shellNote: 'booking', shell: 'patient' });
  } else if (u.startsWith('/guided-search')) {
    matches.push({ repo: 'Zocdoc/frontend-monorepo', prefixes: ['webapps/patient-web-app/'], shellNote: 'guided search', shell: 'patient' });
  } else if (u.startsWith('/my-account')) {
    matches.push({ repo: 'Zocdoc/frontend-monorepo', prefixes: ['webapps/my-accounts-web-app/'], shellNote: 'my-account', shell: 'patient' });
  }

  if (matches.length === 0) return null;
  // Pick the page "shell" from the first match
  const shell = matches[0].shell;
  return { matches, shell };
}

// Shell-chrome prefixes (always rendered on a given page type)
function shellChromeFor(shell) {
  if (shell === 'patient') return [{ repo: 'Zocdoc/frontend-common', prefixes: ['packages/components/header/'], note: 'patient header' }];
  if (shell === 'provider' || shell === 'provider-settings') return [{ repo: 'Zocdoc/frontend-common', prefixes: ['packages/components/provider-navbar/'], note: 'provider navbar' }];
  return [];
}

// ---- File filter helpers ----
function fileMatchesPrefixes(file, prefixes) {
  if (!prefixes || prefixes.length === 0) return false;
  return prefixes.some(p => p === '' || file.startsWith(p));
}
function fileMatchesAnyMatch(file, repo, matches) {
  return matches.some(m => m.repo === repo && fileMatchesPrefixes(file, m.prefixes));
}
function whichMatch(file, repo, matches) {
  return matches.find(m => m.repo === repo && fileMatchesPrefixes(file, m.prefixes));
}

// ---- CSV helpers ----
function csvEscape(v) {
  if (v == null) return '';
  const s = String(v);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
function toCsv(rows) {
  const headers = ['name','location','steps_to_access','variants','path','shell','usage_count','top_props'];
  const lines = [headers.join(',')];
  for (const r of rows) lines.push(headers.map(h => csvEscape(r[h])).join(','));
  return lines.join('\n') + '\n';
}

// ---- Row builders ----
function shortRepo(repo) { return repo.replace(/^Zocdoc\//, ''); }
function basenameNoExt(p) { return path.basename(p).replace(/\.[^.]+$/, ''); }

function describeShell(matches, repo, file, defaultLabel) {
  const m = whichMatch(file, repo, matches);
  if (m) return `both (${m.shellNote})`;
  return defaultLabel;
}

// Pick best display name: v2ComponentName > dataTest > enclosing component > filename
function displayName(inst) {
  if (inst.v2ComponentName) return inst.v2ComponentName;
  if (inst.dataTest) return inst.dataTest;
  if (inst.componentName) return inst.componentName;
  return basenameNoExt(inst.file);
}

// Location string: enclosing component + tail directory
function locationFor(inst) {
  const tailDir = path.dirname(inst.file).split('/').slice(-2).join('/');
  if (inst.componentName) return `${inst.componentName} in ${tailDir}`;
  return tailDir;
}

// Steps-to-access string: URL + gates (if any) + dataTest hint
function stepsFor(inst, url) {
  const parts = [];
  if (url) parts.push(`Go to ${url}`);
  if (inst.gates?.length) parts.push(`rendered when ${inst.gates.join(' && ')}`);
  else if (url) parts.push('rendered on load');
  if (inst.dataTest && (!inst.v2ComponentName || inst.v2ComponentName !== inst.dataTest)) {
    parts.push(`(dataTest=${inst.dataTest})`);
  }
  return parts.join('; ');
}

// Collect direct usages (from repos[].packages[].components[].instances)
function collectDirectRows(data, family, route) {
  const rows = [];
  const variantSet = new Set(family.variants);
  const repos = data.designSystems.mezzanine.repos;
  const shellChrome = route ? shellChromeFor(route.shell) : [];

  for (const [repo, repoEntry] of Object.entries(repos)) {
    for (const [pkg, pkgEntry] of Object.entries(repoEntry.packages)) {
      for (const [variant, compEntry] of Object.entries(pkgEntry.components)) {
        if (!variantSet.has(variant)) continue;
        for (const inst of compEntry.instances) {
          const file = inst.file;
          let shellLabel = null;
          if (route) {
            if (fileMatchesAnyMatch(file, repo, route.matches)) {
              const m = whichMatch(file, repo, route.matches);
              shellLabel = `both (${m.shellNote})`;
            } else {
              const chrome = shellChrome.find(c => c.repo === repo && fileMatchesPrefixes(file, c.prefixes));
              if (chrome) shellLabel = `legacy only (${chrome.note})`;
            }
            if (!shellLabel) continue;
          }
          rows.push({
            name: displayName(inst),
            location: locationFor(inst),
            steps_to_access: stepsFor(inst, route ? (route.url || '(page)') : ''),
            variants: variant,
            path: `${shortRepo(repo)}: ${file}:${inst.line}`,
            shell: shellLabel || '',
          });
        }
      }
    }
  }
  return rows;
}

// Collect wrapper consumers (transitive)
function collectWrapperRows(data, family, route) {
  const rows = [];
  const variantSet = new Set(family.variants);
  const wrappers = data.designSystems.mezzanine.wrappers;
  const shellChrome = route ? shellChromeFor(route.shell) : [];

  for (const w of wrappers) {
    const wrapsFamily = w.wraps.some(v => variantSet.has(v));
    if (!wrapsFamily) continue;
    for (const c of w.consumers) {
      let shellLabel = null;
      if (route) {
        if (fileMatchesAnyMatch(c.file, c.repo, route.matches)) {
          const m = whichMatch(c.file, c.repo, route.matches);
          shellLabel = `both (${m.shellNote})`;
        } else {
          const chrome = shellChrome.find(ch => ch.repo === c.repo && fileMatchesPrefixes(c.file, ch.prefixes));
          if (chrome) shellLabel = `legacy only (${chrome.note})`;
        }
        if (!shellLabel) continue;
      }
      rows.push({
        name: w.name,
        location: `Rendered via wrapper ${w.name} (defined in ${shortRepo(w.definedAt.repo)}: ${w.definedAt.file})`,
        steps_to_access: route ? `Go to ${route.url || '(page)'}; ${w.name} renders ${w.wraps.join('+')}` : '',
        variants: w.wraps.filter(v => variantSet.has(v)).join(', '),
        path: `${shortRepo(c.repo)}: ${c.file}:${c.line}`,
        shell: shellLabel || '',
      });
    }
  }
  return rows;
}

// ---- Feature keyword filter ----
function applyFeatureFilter(rows, feature) {
  if (!feature) return rows;
  const slug = feature.toLowerCase().replace(/\s+/g, '-');
  const tokens = feature.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter(r => {
    const p = r.path.toLowerCase();
    if (p.includes(slug)) return true;
    return tokens.every(t => p.includes(t));
  });
}

// ---- CLI ----
function parseArgs(argv) {
  const a = { component: null, url: null, feature: null, refresh: true };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--component' || k === '-c') a.component = argv[++i];
    else if (k === '--url' || k === '-u') a.url = argv[++i];
    else if (k === '--feature' || k === '-f') a.feature = argv[++i];
    else if (k === '--no-refresh') a.refresh = false;
    else if (!a.component) a.component = k;
  }
  return a;
}

// Derive a coarse "app" label from a file path for full-repo CSV mode.
// e.g. "webapps/provider-inbox/src/foo.tsx" -> "provider-inbox"
//      "packages/insurance-picker/..."       -> "pkg:insurance-picker"
//      "apps/settings/..."                   -> "settings"
function appLabel(file) {
  const seg = file.split('/');
  if (seg[0] === 'webapps' && seg[1]) return seg[1];
  if (seg[0] === 'apps' && seg[1]) return seg[1];
  if (seg[0] === 'packages' && seg[1]) return `pkg:${seg[1]}`;
  if (seg[0] === 'shared' && seg[1]) return `shared/${seg[1]}`;
  return seg[0] || '';
}

function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.component) {
    console.error('Usage: node query.mjs --component <name> [--url <url> | --feature <keyword>]');
    process.exit(2);
  }
  const family = resolveFamily(args.component);
  if (!family) {
    const all = FAMILIES.map(f => f.family).join(', ');
    console.error(`No component family matched '${args.component}'. Known families: ${all}`);
    process.exit(2);
  }

  // Hardcoded: refresh repos + re-scan before every query, unless --no-refresh.
  if (args.refresh) refreshResults();

  if (!fs.existsSync(RESULTS_PATH)) {
    console.error(`results.json not found at ${RESULTS_PATH}. Refresh may have failed.`);
    process.exit(2);
  }
  const data = JSON.parse(fs.readFileSync(RESULTS_PATH, 'utf8'));
  const propIndex = loadPropIndex();
  const enrichedCount = Object.keys(propIndex.byKey || {}).length;
  if (enrichedCount) {
    console.error(`[prop-index] loaded ${enrichedCount} variant×repo entries from out/prop-index.json`);
  }

  let route = null;
  if (args.url) {
    route = routeFor(args.url);
    if (!route) {
      console.error(`No route mapping for URL '${args.url}'. Falling back to full-repo mode.`);
    } else {
      route.url = args.url;
    }
  }

  let directRows = collectDirectRows(data, family, route);
  let wrapperRows = collectWrapperRows(data, family, route);

  if (args.feature) {
    directRows = applyFeatureFilter(directRows, args.feature);
    wrapperRows = applyFeatureFilter(wrapperRows, args.feature);
  }

  // De-dupe by path
  const seen = new Set();
  const dedupe = r => { if (seen.has(r.path)) return false; seen.add(r.path); return true; };
  directRows = directRows.filter(dedupe);
  wrapperRows = wrapperRows.filter(dedupe);

  // Enrich with prop-distribution data when available
  directRows = directRows.map(r => enrichRowWithProps(r, propIndex));
  wrapperRows = wrapperRows.map(r => enrichRowWithProps(r, propIndex));

  // Output
  if (route) {
    const rows = [...directRows, ...wrapperRows];
    const csv = toCsv(rows);
    const pageSlug = slug(args.url);
    const file = path.join(TMP_DIR, `${slug(family.family)}-${pageSlug}.csv`);
    fs.writeFileSync(file, csv);
    process.stdout.write(csv);
    console.error(`\nFile: ${file} (${rows.length} rows)`);
    console.error(`To move: cp ${file} ~/Downloads/`);
    console.error('');
    console.error('### Caveats');
    console.error('- Source: out/results.json (AST-based). Re-scan via scripts/run.sh to refresh.');
    console.error('- Wrapper consumer matching covers cross-repo packages and tsconfig aliases.');
    console.error('- Dynamic React.lazy / import() is not traced.');
    console.error('- Same-repo files outside the target route are excluded; pass no --url to see them.');
  } else {
    // Full-repo CSV (no URL): shell column becomes the app/package label derived from path
    const labeled = (r) => ({ ...r, shell: appLabel(r.path.split(': ')[1] || '') });
    const rows = [...directRows.map(labeled), ...wrapperRows.map(labeled)];
    const csv = toCsv(rows);
    const tag = args.feature ? `-${slug(args.feature)}` : '-all';
    const file = path.join(TMP_DIR, `${slug(family.family)}${tag}.csv`);
    fs.writeFileSync(file, csv);
    process.stdout.write(csv);
    console.error(`\nFile: ${file} (${rows.length} rows)`);
    console.error(`To move: cp ${file} ~/Downloads/`);
    console.error('');
    console.error('### Caveats');
    console.error('- Source: out/results.json (AST-based). Re-scan via scripts/run.sh to refresh.');
    console.error('- "shell" column shows the app/package the file lives in (full-repo mode has no URL).');
    console.error('- Wrapper consumer matching covers cross-repo packages and tsconfig aliases.');
    console.error('- Dynamic React.lazy / import() is not traced.');
  }
}

main().catch(e => { console.error(e); process.exit(1); });
