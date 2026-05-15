#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import process from 'node:process';
import fg from 'fast-glob';
import * as parser from '@babel/parser';
import _traverse from '@babel/traverse';

const traverse = _traverse.default || _traverse;

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const WORKSPACE = arg('workspace', process.env.MEZZ_SCAN_WORKSPACE || path.join(ROOT, 'workspace'));
const OUT = arg('out', path.join(ROOT, 'out', 'results.json'));
const REPOS_FILE = arg('repos', path.join(ROOT, 'config', 'repos.json'));

const MEZZ_PREFIX = '@zocdoc-mezzanine/';

const SOURCE_GLOB = ['**/*.{ts,tsx,js,jsx}'];

const COMMON_EXCLUDES = [
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/.next/**',
  '**/.turbo/**',
  '**/coverage/**',
  '**/__tests__/**',
  '**/__stories__/**',
  '**/__mocks__/**',
  '**/__fixtures__/**',
  '**/*.stories.*',
  '**/*-stories.*',
  '**/*.story.*',
  '**/*-story.*',
  '**/*.test.*',
  '**/*-test.*',
  '**/*-tests.*',
  '**/*.spec.*'
];

const REPO_SPECIFIC_EXCLUDES = {
  'frontend-common': ['packages/mezzanine/**'],
  'frontend-monorepo': ['packages/mezzanine-overrides/**']
};

const PARSER_PLUGINS = [
  'jsx', 'typescript', 'classProperties', 'decorators-legacy',
  'objectRestSpread', 'optionalChaining', 'nullishCoalescingOperator',
  'dynamicImport', 'topLevelAwait', 'asyncGenerators',
  'exportDefaultFrom', 'exportNamespaceFrom'
];

const CANONICAL_MEZZ_NAMES = new Set([
  'Avatar',
  'PrimaryButton','SecondaryButton','ButtonGhost','ButtonIcon','ButtonDestructive','ButtonSelect','DestructiveButton',
  'Checkbox','CheckboxGroup','CheckboxNoText',
  'ListTile','ListTileButton','CenteredListTile',
  'ErrorMessage','Flag',
  'Link','UnstyledLink','HeaderLink','InlineLink',
  'ListItem',
  'Modal','ModalHeader','OverlayButtonGroup','CompactModal','EmptyModal','ConfigurableModal','ConfirmationModal',
  'Popover','Pill','PrimaryProgressBar','Prompt',
  'PrimaryRadioButton','PrimaryRadioGroup',
  'StarRatingDisplay','StarRatingInput',
  'SegmentedControl','Segment',
  'PrimarySelect','StatusTag',
  'Textarea','TextArea','Textfield','TextField','SearchField',
  'ToastManager','useToast','Tooltip','Text',
  'Banner','DateField','DatePickerInput','Calendar','GlobalNav'
]);

const HOC_CALLEES = new Set([
  'forwardRef', 'memo', 'observer',
  'withRouter', 'withTheme', 'withTranslation', 'withStyles',
  'connect', 'compose'
]);

const FILE_EXTS = ['.tsx', '.ts', '.jsx', '.js'];

// =====================================================================
// JSONC + tsconfig handling
// =====================================================================

function parseJsonC(text) {
  let s = text.replace(/\/\*[\s\S]*?\*\//g, '');
  s = s.replace(/(^|[^:"\\])\/\/[^\n]*/g, '$1');
  s = s.replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(s);
}

function loadTsconfig(filePath, seen = new Set()) {
  if (seen.has(filePath)) return null;
  seen.add(filePath);
  let text;
  try { text = fs.readFileSync(filePath, 'utf8'); } catch { return null; }
  let json;
  try { json = parseJsonC(text); } catch { return null; }

  let merged = { compilerOptions: { ...(json.compilerOptions || {}) } };

  if (json.extends) {
    const ext = Array.isArray(json.extends) ? json.extends : [json.extends];
    for (const e of ext) {
      if (typeof e !== 'string') continue;
      if (!e.startsWith('.') && !e.startsWith('/')) continue;
      let extPath = path.resolve(path.dirname(filePath), e);
      if (!extPath.endsWith('.json')) extPath += '.json';
      const parent = loadTsconfig(extPath, seen);
      if (parent?.compilerOptions) {
        merged.compilerOptions = {
          ...parent.compilerOptions,
          ...merged.compilerOptions,
          paths: {
            ...(parent.compilerOptions.paths || {}),
            ...(merged.compilerOptions.paths || {})
          }
        };
      }
    }
  }

  return merged;
}

// Returns array of { dir (relative to repo), baseUrl, paths } sorted deepest-first.
function buildAliasEntries(repoRoot) {
  const files = fg.sync(['**/tsconfig*.json'], {
    cwd: repoRoot,
    ignore: ['**/node_modules/**', '**/dist/**', '**/build/**'],
    suppressErrors: true
  });
  const entries = [];
  for (const f of files) {
    const abs = path.join(repoRoot, f);
    const cfg = loadTsconfig(abs);
    if (!cfg?.compilerOptions?.paths) continue;
    entries.push({
      dir: path.posix.dirname(f),
      baseUrl: cfg.compilerOptions.baseUrl ?? '.',
      paths: cfg.compilerOptions.paths
    });
  }
  entries.sort((a, b) => {
    const da = a.dir === '.' ? 0 : a.dir.split('/').length;
    const db = b.dir === '.' ? 0 : b.dir.split('/').length;
    return db - da;
  });
  return entries;
}

// Match `spec` against tsconfig paths pattern; returns wildcard portion or null.
function matchPathPattern(spec, pattern) {
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -2);
    if (spec === prefix) return '';
    if (spec.startsWith(prefix + '/')) return spec.slice(prefix.length + 1);
    return null;
  }
  return spec === pattern ? '' : null;
}

function substitutePathTarget(target, wildcard) {
  return target.includes('*') ? target.replace('*', wildcard) : target;
}

// Returns array of resolved paths (relative to repo root, no extension).
function expandAliasedImport(importerFile, spec, aliasEntries) {
  for (const entry of aliasEntries) {
    if (entry.dir !== '.' && !importerFile.startsWith(entry.dir + '/')) continue;
    for (const [pattern, targets] of Object.entries(entry.paths)) {
      const w = matchPathPattern(spec, pattern);
      if (w === null) continue;
      const out = [];
      for (const t of targets) {
        const expanded = substitutePathTarget(t, w);
        const resolved = path.posix.normalize(
          path.posix.join(entry.dir, entry.baseUrl, expanded)
        );
        out.push(resolved);
      }
      return out;
    }
  }
  return [];
}

// =====================================================================
// Cross-repo package discovery
// =====================================================================

function discoverPackages(workspace, repos) {
  const map = new Map(); // packageName -> { repo, dir }
  for (const r of repos) {
    const repoRoot = path.join(workspace, r.name);
    if (!fs.existsSync(repoRoot)) continue;
    const fullName = `${r.org}/${r.name}`;
    const pkgFiles = fg.sync(['**/package.json'], {
      cwd: repoRoot,
      ignore: ['**/node_modules/**', '**/dist/**', '**/build/**'],
      suppressErrors: true
    });
    for (const pf of pkgFiles) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, pf), 'utf8'));
        if (pkg.name) {
          const dir = path.posix.dirname(pf);
          map.set(pkg.name, { repo: fullName, dir });
        }
      } catch {}
    }
  }
  return map;
}

function pkgRoot(spec) {
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    return parts.slice(0, 2).join('/');
  }
  return spec.split('/')[0];
}

// =====================================================================
// Path / file matching helpers
// =====================================================================

function fileMatches(resolved, candidate) {
  for (const ext of FILE_EXTS) {
    if (candidate === resolved + ext) return true;
    if (candidate === resolved + '/index' + ext) return true;
  }
  if (candidate === resolved) return true;
  return false;
}

function resolveRelative(importerFile, spec) {
  const dir = path.posix.dirname(importerFile);
  return path.posix.normalize(path.posix.join(dir, spec));
}

// =====================================================================
// AST helpers
// =====================================================================

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }
function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

function parseFile(code) {
  return parser.parse(code, {
    sourceType: 'module',
    allowReturnOutsideFunction: true,
    errorRecovery: true,
    plugins: PARSER_PLUGINS
  });
}

function jsxNameToString(node) {
  if (node.type === 'JSXIdentifier') return node.name;
  if (node.type === 'JSXMemberExpression') {
    return jsxNameToString(node.object) + '.' + node.property.name;
  }
  return null;
}

function literalFromNode(n) {
  if (!n) return undefined;
  if (n.type === 'StringLiteral') return n.value;
  if (n.type === 'NumericLiteral') return n.value;
  if (n.type === 'BooleanLiteral') return n.value;
  if (n.type === 'NullLiteral') return null;
  if (n.type === 'JSXExpressionContainer') return literalFromNode(n.expression);
  if (n.type === 'TemplateLiteral' && n.expressions.length === 0 && n.quasis.length === 1) {
    return n.quasis[0].value.cooked;
  }
  return undefined;
}

function attrName(attr) {
  if (attr.name.type === 'JSXIdentifier') return attr.name.name;
  if (attr.name.type === 'JSXNamespacedName') {
    return `${attr.name.namespace.name}:${attr.name.name.name}`;
  }
  return null;
}

function unwrapComponentBinding(node) {
  if (!node) return null;
  if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' ||
      node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration' ||
      node.type === 'ClassExpression') return node;
  if (node.type === 'CallExpression') {
    const callee = node.callee;
    if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier'
        && callee.object.name === 'styled') return null;
    if (callee.type === 'CallExpression' && callee.callee?.type === 'Identifier'
        && callee.callee.name === 'styled') return null;
    if (callee.type === 'Identifier' && HOC_CALLEES.has(callee.name)) {
      const arg = node.arguments[0];
      if (arg) return unwrapComponentBinding(arg);
    }
    if (callee.type === 'MemberExpression' && callee.property?.name && HOC_CALLEES.has(callee.property.name)) {
      const arg = node.arguments[0];
      if (arg) return unwrapComponentBinding(arg);
    }
    return null;
  }
  return null;
}

function collectJsxHeadsInBody(node) {
  const heads = new Set();
  if (!node) return heads;
  traverse(node, {
    noScope: true,
    JSXOpeningElement(p) {
      const name = jsxNameToString(p.node.name);
      if (name) heads.add(name.split('.')[0]);
    }
  });
  return heads;
}

function collectExportBindings(ast) {
  const topLevel = new Map();
  for (const stmt of ast.program.body) {
    if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (decl.id?.type === 'Identifier') topLevel.set(decl.id.name, decl.init);
      }
    } else if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id) {
      topLevel.set(stmt.id.name, stmt);
    }
  }

  const exportBindings = new Map();
  for (const stmt of ast.program.body) {
    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration) {
        const d = stmt.declaration;
        if (d.type === 'VariableDeclaration') {
          for (const decl of d.declarations) {
            if (decl.id?.type === 'Identifier') exportBindings.set(decl.id.name, decl.init);
          }
        } else if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) {
          exportBindings.set(d.id.name, d);
        }
      }
      for (const spec of stmt.specifiers || []) {
        if (spec.type === 'ExportSpecifier') {
          const out = spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value;
          if (out === 'default') continue;
          const local = spec.local?.name;
          const binding = local ? topLevel.get(local) : null;
          exportBindings.set(out, binding ?? null);
        }
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      const d = stmt.declaration;
      if (d.type === 'Identifier') {
        exportBindings.set('default', topLevel.get(d.name) ?? null);
      } else if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) {
        exportBindings.set(d.id.name, d);
      } else if (d.type === 'FunctionExpression' || d.type === 'ArrowFunctionExpression' || d.type === 'ClassExpression') {
        exportBindings.set('default', d);
      }
    }
  }
  return exportBindings;
}

// Extract a short source snippet for a node (single line, trimmed, capped).
function snippetFor(node, code) {
  if (!node || node.start == null || node.end == null) return null;
  let s = code.slice(node.start, node.end).replace(/\s+/g, ' ').trim();
  if (s.length > 120) s = s.slice(0, 117) + '...';
  return s || null;
}

// Walk the AST parents from a JSXOpeningElement path. Capture:
//   - enclosing component (first FunctionDeclaration / ArrowFunctionExpression
//     bound to a PascalCase identifier / ClassDeclaration)
//   - gating predicates: &&-left, ternary test, enclosing if-test, switch-case
function extractJsxContext(p, code) {
  let componentName = null;
  const gates = [];

  let cur = p;
  let child = p.node;
  while (cur && cur.node) {
    const node = cur.node;

    // --- gating predicates ---
    if (node.type === 'LogicalExpression' && node.operator === '&&' && child === node.right) {
      const snip = snippetFor(node.left, code);
      if (snip) gates.push(snip);
    }
    if (node.type === 'ConditionalExpression') {
      const branch = child === node.consequent ? '' : child === node.alternate ? '!' : null;
      if (branch !== null) {
        const snip = snippetFor(node.test, code);
        if (snip) gates.push(`${branch}(${snip})`);
      }
    }
    if (node.type === 'IfStatement' && child === node.consequent) {
      const snip = snippetFor(node.test, code);
      if (snip) gates.push(snip);
    }
    if (node.type === 'IfStatement' && child === node.alternate) {
      const snip = snippetFor(node.test, code);
      if (snip) gates.push(`!(${snip})`);
    }
    if (node.type === 'SwitchCase' && node.test) {
      const sw = cur.parent;
      const lhs = sw && sw.discriminant ? snippetFor(sw.discriminant, code) : null;
      const rhs = snippetFor(node.test, code);
      if (lhs && rhs) gates.push(`${lhs} === ${rhs}`);
    }

    // --- enclosing component name (first hit wins) ---
    if (!componentName) {
      if (node.type === 'FunctionDeclaration' && node.id?.name && /^[A-Z]/.test(node.id.name)) {
        componentName = node.id.name;
      } else if (node.type === 'ClassDeclaration' && node.id?.name) {
        componentName = node.id.name;
      } else if ((node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') && cur.parent?.type === 'VariableDeclarator' && cur.parent.id?.type === 'Identifier' && /^[A-Z]/.test(cur.parent.id.name)) {
        componentName = cur.parent.id.name;
      }
    }

    child = node;
    cur = cur.parentPath;
  }

  return {
    componentName: componentName || null,
    gates: gates.slice(0, 4), // cap to keep JSON small
  };
}

// =====================================================================
// File scan
// =====================================================================

function scanFile(code, rel) {
  let ast;
  try { ast = parseFile(code); }
  catch { return null; }

  const importMap = new Map();      // localName -> {pkg, exported} for Mezz imports
  const allImports = new Map();     // localName -> source
  const fileJsx = [];
  const mezzUsages = [];

  try {
    traverse(ast, {
      ImportDeclaration(p) {
        const src = p.node.source.value;
        if (typeof src !== 'string') return;
        for (const spec of p.node.specifiers) {
          let local;
          if (spec.type === 'ImportSpecifier') {
            const exp = spec.imported.type === 'Identifier'
              ? spec.imported.name : spec.imported.value;
            local = spec.local.name;
            allImports.set(local, src);
            if (src.startsWith(MEZZ_PREFIX)) {
              importMap.set(local, { pkg: src, exported: exp });
            }
          } else if (spec.type === 'ImportDefaultSpecifier') {
            local = spec.local.name;
            allImports.set(local, src);
            if (src.startsWith(MEZZ_PREFIX)) {
              importMap.set(local, { pkg: src, exported: 'default' });
            }
          } else if (spec.type === 'ImportNamespaceSpecifier') {
            allImports.set(spec.local.name, src);
          }
        }
      },
      JSXOpeningElement(p) {
        const name = jsxNameToString(p.node.name);
        if (!name) return;
        const line = p.node.loc?.start.line ?? 0;
        fileJsx.push({ name, line });

        const head = name.split('.')[0];
        const info = importMap.get(head);
        if (!info) return;

        // Default-export fix: prefer the local binding name over the literal "default".
        const canonical = info.exported === 'default' ? head : info.exported;
        const finalName = name === head ? canonical : name;

        const attrs = [];
        let v2ComponentName = null;
        let dataTest = null;
        for (const attr of p.node.attributes) {
          if (attr.type !== 'JSXAttribute') continue;
          const aname = attrName(attr);
          if (!aname) continue;
          let valueLit;
          if (attr.value !== null) {
            const lit = literalFromNode(attr.value);
            if (typeof lit === 'string' && lit.length > 0 && lit.length <= 200) valueLit = lit;
          }
          if (aname === 'v2ComponentName' && typeof valueLit === 'string') v2ComponentName = valueLit;
          if ((aname === 'dataTest' || aname === 'data-test' || aname === 'data-testid') && typeof valueLit === 'string' && !dataTest) dataTest = valueLit;
          attrs.push({ name: aname, valueLit });
        }
        const context = extractJsxContext(p, code);
        mezzUsages.push({ finalName, line, pkg: info.pkg, attrs, v2ComponentName, dataTest, context });
      }
    });
  } catch {
    return null;
  }

  return { ast, importMap, allImports, fileJsx, mezzUsages };
}

function detectWrapperCandidates(ast, importMap) {
  if (importMap.size === 0) return [];
  let exportBindings;
  try { exportBindings = collectExportBindings(ast); }
  catch { return []; }
  const out = [];
  for (const [exportName, bindingNode] of exportBindings) {
    if (CANONICAL_MEZZ_NAMES.has(exportName)) continue;
    if (exportName === 'default') continue;
    if (exportName.length < 4) continue;
    if (!/^[A-Z]/.test(exportName)) continue;
    const inner = unwrapComponentBinding(bindingNode);
    if (!inner) continue;
    let heads;
    try { heads = collectJsxHeadsInBody(inner); }
    catch { continue; }
    const wraps = new Set();
    const packages = new Set();
    for (const h of heads) {
      const info = importMap.get(h);
      if (!info) continue;
      // Default-export fix: use the local binding name when underlying export is "default"
      const canonical = info.exported === 'default' ? h : info.exported;
      wraps.add(canonical);
      packages.add(info.pkg);
    }
    if (wraps.size === 0) continue;
    out.push({
      exportName,
      wraps: [...wraps].sort(),
      packages: [...packages].sort()
    });
  }
  return out;
}

function scanRepo(repoRoot, repoExcludes, repoFullName, jsxIndex) {
  const result = { totalUsages: 0, packages: {} };
  const wrapperCandidates = [];

  const files = fg.sync(SOURCE_GLOB, {
    cwd: repoRoot,
    ignore: [...COMMON_EXCLUDES, ...repoExcludes],
    dot: false,
    followSymbolicLinks: false,
    suppressErrors: true
  });

  let parsed = 0, skipped = 0, mezzFiles = 0;

  for (const rel of files) {
    const abs = path.join(repoRoot, rel);
    let code;
    try { code = fs.readFileSync(abs, 'utf8'); } catch { continue; }

    const r = scanFile(code, rel);
    if (!r) { skipped++; continue; }
    parsed++;

    const { ast, importMap, allImports, fileJsx, mezzUsages } = r;

    if (mezzUsages.length > 0) mezzFiles++;

    for (const u of mezzUsages) {
      const pkgBucket = (result.packages[u.pkg] ??= { totalUsages: 0, components: {} });
      const compBucket = (pkgBucket.components[u.finalName] ??= { usageCount: 0, instances: [], props: {} });
      compBucket.usageCount += 1;
      pkgBucket.totalUsages += 1;
      result.totalUsages += 1;
      const instance = { file: rel, line: u.line };
      if (u.v2ComponentName) instance.v2ComponentName = u.v2ComponentName;
      if (u.dataTest) instance.dataTest = u.dataTest;
      if (u.context?.componentName) instance.componentName = u.context.componentName;
      if (u.context?.gates?.length) instance.gates = u.context.gates;
      compBucket.instances.push(instance);
      for (const a of u.attrs) {
        const propBucket = (compBucket.props[a.name] ??= { count: 0 });
        propBucket.count += 1;
        if (a.valueLit !== undefined) {
          propBucket.values ??= {};
          propBucket.values[a.valueLit] = (propBucket.values[a.valueLit] ?? 0) + 1;
        }
      }
    }

    if (fileJsx.length > 0) {
      jsxIndex.set(`${repoFullName}::${rel}`, {
        repo: repoFullName,
        file: rel,
        jsx: fileJsx,
        imports: allImports
      });
    }

    const cands = detectWrapperCandidates(ast, importMap);
    for (const c of cands) {
      wrapperCandidates.push({
        repo: repoFullName,
        file: rel,
        exportName: c.exportName,
        wraps: c.wraps,
        packages: c.packages
      });
    }
  }

  return { result, wrapperCandidates, parsed, skipped, fileCount: files.length, mezzFiles };
}

// =====================================================================
// Wrapper consumer matching (relative + alias + cross-repo package)
// =====================================================================

function importMatchesWrapper(consumer, wrapper, importSpec, aliasByRepo, packagesMap) {
  // Relative — same-repo only
  if (importSpec.startsWith('.')) {
    if (consumer.repo !== wrapper.repo) return false;
    const resolved = resolveRelative(consumer.file, importSpec);
    return fileMatches(resolved, wrapper.file);
  }

  // Aliased — same-repo only (path aliases are repo-local)
  if (consumer.repo === wrapper.repo) {
    const aliasEntries = aliasByRepo.get(consumer.repo) || [];
    const expansions = expandAliasedImport(consumer.file, importSpec, aliasEntries);
    for (const e of expansions) {
      if (fileMatches(e, wrapper.file)) return true;
    }
  }

  // Cross-repo via package name
  const root = pkgRoot(importSpec);
  const pkg = packagesMap.get(root);
  if (pkg && pkg.repo === wrapper.repo) {
    if (pkg.dir === '.') return true;
    if (wrapper.file === pkg.dir) return true;
    if (wrapper.file.startsWith(pkg.dir + '/')) return true;
  }

  // Try longer prefix (e.g. `@scope/pkg/sub` — for monorepos with nested packages)
  if (importSpec.startsWith('@')) {
    const parts = importSpec.split('/');
    for (let n = parts.length; n >= 3; n--) {
      const candidate = parts.slice(0, n).join('/');
      const p = packagesMap.get(candidate);
      if (p && p.repo === wrapper.repo) {
        if (p.dir === '.') return true;
        if (wrapper.file === p.dir) return true;
        if (wrapper.file.startsWith(p.dir + '/')) return true;
      }
    }
  } else {
    const parts = importSpec.split('/');
    for (let n = parts.length; n >= 2; n--) {
      const candidate = parts.slice(0, n).join('/');
      const p = packagesMap.get(candidate);
      if (p && p.repo === wrapper.repo) {
        if (p.dir === '.') return true;
        if (wrapper.file === p.dir) return true;
        if (wrapper.file.startsWith(p.dir + '/')) return true;
      }
    }
  }

  return false;
}

function findWrapperConsumers(wrapper, jsxIndex, aliasByRepo, packagesMap) {
  const consumers = [];
  for (const [, entry] of jsxIndex) {
    if (entry.repo === wrapper.repo && entry.file === wrapper.file) continue;
    const importSpec = entry.imports.get(wrapper.exportName);
    if (!importSpec) continue;
    if (!importMatchesWrapper(entry, wrapper, importSpec, aliasByRepo, packagesMap)) continue;

    for (const j of entry.jsx) {
      if (j.name.split('.')[0] !== wrapper.exportName) continue;
      consumers.push({ repo: entry.repo, file: entry.file, line: j.line });
    }
  }
  return consumers;
}

// =====================================================================
// Main
// =====================================================================

function main() {
  if (!fs.existsSync(REPOS_FILE)) {
    console.error(`repos.json not found at ${REPOS_FILE}`);
    process.exit(1);
  }
  const repos = readJson(REPOS_FILE).repos;

  console.log('[init] discovering packages and tsconfig aliases...');
  const t0 = Date.now();
  const packagesMap = discoverPackages(WORKSPACE, repos);
  const aliasByRepo = new Map();
  for (const r of repos) {
    const repoRoot = path.join(WORKSPACE, r.name);
    if (!fs.existsSync(repoRoot)) continue;
    const fullName = `${r.org}/${r.name}`;
    aliasByRepo.set(fullName, buildAliasEntries(repoRoot));
  }
  console.log(`[init] ${packagesMap.size} packages, ${[...aliasByRepo.values()].reduce((a,b)=>a+b.length,0)} tsconfig path-entries (${Date.now()-t0}ms)`);

  const out = {
    scanDate: new Date().toISOString(),
    designSystems: {
      mezzanine: {
        totalUsages: 0,
        totalComponents: 0,
        componentsUsed: 0,
        repos: {},
        wrappers: []
      }
    }
  };

  const jsxIndex = new Map();
  const allCandidates = [];

  for (const r of repos) {
    const repoRoot = path.join(WORKSPACE, r.name);
    const fullName = `${r.org}/${r.name}`;
    if (!fs.existsSync(repoRoot)) {
      console.warn(`[skip] ${fullName} not present at ${repoRoot}`);
      continue;
    }
    const t1 = Date.now();
    const repoExcludes = REPO_SPECIFIC_EXCLUDES[r.name] || [];
    const { result, wrapperCandidates, parsed, skipped, fileCount, mezzFiles } = scanRepo(repoRoot, repoExcludes, fullName, jsxIndex);
    const ms = Date.now() - t1;
    console.log(`[scan] ${fullName} files=${fileCount} parsed=${parsed} mezz-files=${mezzFiles} unparseable=${skipped} usages=${result.totalUsages} candidates=${wrapperCandidates.length} (${ms}ms)`);
    if (result.totalUsages > 0) {
      out.designSystems.mezzanine.repos[fullName] = result;
      out.designSystems.mezzanine.totalUsages += result.totalUsages;
    }
    allCandidates.push(...wrapperCandidates);
  }

  console.log(`\n[wrappers] resolving ${allCandidates.length} candidates against ${jsxIndex.size} indexed files (relative + alias + cross-repo)...`);
  const dedup = new Map();
  for (const c of allCandidates) {
    const key = `${c.repo}::${c.file}::${c.exportName}`;
    if (!dedup.has(key)) dedup.set(key, c);
  }

  const wrappers = [];
  let totalConsumers = 0;
  let crossRepoCount = 0;
  for (const c of dedup.values()) {
    const consumers = findWrapperConsumers(c, jsxIndex, aliasByRepo, packagesMap);
    if (consumers.length === 0) continue;
    const crossRepo = consumers.some(co => co.repo !== c.repo);
    if (crossRepo) crossRepoCount += 1;
    wrappers.push({
      name: c.exportName,
      definedAt: { repo: c.repo, file: c.file },
      wraps: c.wraps,
      packages: c.packages,
      consumerCount: consumers.length,
      crossRepo,
      consumers
    });
    totalConsumers += consumers.length;
  }
  wrappers.sort((a, b) => b.consumerCount - a.consumerCount);
  out.designSystems.mezzanine.wrappers = wrappers;
  console.log(`[wrappers] ${wrappers.length} wrappers, ${totalConsumers} verified consumers (${crossRepoCount} have cross-repo consumers)`);

  const componentsSeen = new Set();
  for (const repo of Object.values(out.designSystems.mezzanine.repos)) {
    for (const pkg of Object.values(repo.packages)) {
      for (const comp of Object.keys(pkg.components)) componentsSeen.add(comp);
    }
  }
  out.designSystems.mezzanine.componentsUsed = componentsSeen.size;
  out.designSystems.mezzanine.totalComponents = componentsSeen.size;

  ensureDir(path.dirname(OUT));
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`\nWrote: ${OUT}`);
  console.log(`totalUsages=${out.designSystems.mezzanine.totalUsages} componentsUsed=${out.designSystems.mezzanine.componentsUsed} wrappers=${wrappers.length}`);
}

main();
