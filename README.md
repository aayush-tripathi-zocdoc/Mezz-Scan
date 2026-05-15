# /mezz-scan

> Find every Mezzanine component. Map every page flow.

An AST-powered cross-repo scanner for the Zocdoc design system. Point it at a
component name (and optionally a URL or feature keyword) and it returns every
place that component renders across the 12 frontend repos — direct usages,
wrapper components, and transitive consumers — with the page context, render
gates, and `dataTest` selectors needed to write targeted tests.

## Why it exists

Mezzanine is being replaced by Zinc. Each migration is a component-level
change that ripples across every consumer in 12 repos, and grep can't see
the full picture:

- Wrapper components (`CmsModal` wraps `Modal`, `MezzHeader` wraps `GlobalNav`)
  hide ~30% of usage.
- `tsconfig` path aliases and cross-repo package imports defeat plain
  text search.
- There's no built-in way to ask "what renders on this URL?"

Before /mezz-scan, the workflow was a GitHub-API crawl that took minutes per
query and missed wrappers. Now it's a local Babel AST scan with a cached
flow graph; queries finish in under 30 seconds.

## Quick start

Once installed and the workspace is seeded, the skill is invoked through
Claude Code with a slash command:

```
/mezz-scan Modal                                     # every usage everywhere
/mezz-scan Tooltip --url /provider/dash/             # only what renders on a page
/mezz-scan Popover --feature "insurance upload"      # filter by feature keyword
```

Each invocation writes a CSV to stdout and to `/tmp/<family>-<slug>.csv`.

### CSV columns

| Column            | What it gives you                                         |
| :---------------- | :-------------------------------------------------------- |
| `name`            | Best of `v2ComponentName` / `dataTest` / enclosing comp   |
| `location`        | Wrapping component + tail directory                       |
| `steps_to_access` | URL + render gates ("rendered when `step === 'upload'`")  |
| `variants`        | Mezz variant (`Modal`, `ConfirmationModal`, …)            |
| `path`            | `repo: file:line` — jump to source                        |
| `shell`           | App / package the file belongs to                         |
| `usage_count`     | (optional) total usages of this variant in this repo      |
| `top_props`       | (optional) top prop=value pairs from @zinc/component-usage |

The last two columns are populated only when `out/prop-index.json` is present
(produced by the `merge-zinc-usage.mjs` adapter — see *Future scope* below).

## Prerequisites

You need these on your `$PATH`:

- `gh` — authenticated against Zocdoc GitHub (`gh auth login`)
- `node` ≥ 18
- `jq`

The first invocation clones all 12 repos (shallow) into `workspace/`.
Subsequent runs fetch + reset the existing checkouts. The total disk footprint
is ~3–4 GB.

## Installation

1. Clone this repo somewhere on your machine, e.g.:

   ```bash
   gh repo clone Zocdoc/mezz-scan ~/Desktop/mezz-scan
   ```

2. Install scanner dependencies:

   ```bash
   cd ~/Desktop/mezz-scan/scripts
   npm install
   ```

3. (Optional) register the Claude Code skill so the slash command works.
   The skill definition lives separately under `~/.claude/skills/` —
   contact the maintainer for the current install steps if you don't
   already have it.

4. Seed the workspace once:

   ```bash
   bash scripts/run.sh
   ```

   This clones the 12 repos and produces `out/results.json`. Expect a few
   minutes the first time; subsequent runs are incremental.

## Project layout

```
mezz-scan/
├── README.md
├── config/
│   └── repos.json                # list of repos to scan
└── scripts/
    ├── run.sh                    # one-shot: sync repos + scan
    ├── clone-repos.sh            # gh-based shallow clone / fetch
    ├── scan-coverage.mjs         # Babel AST walker, writes results.json
    ├── query.mjs                 # CSV-producing query tool (the slash command)
    ├── merge-zinc-usage.mjs      # adapter for @zinc/component-usage data
    ├── com.zocdoc.mezz-scan.plist # launchd plist for nightly 03:00 scan
    ├── package.json
    └── package-lock.json
```

Outputs and the workspace are gitignored:

```
out/                              # results.json, generated CSVs
workspace/                        # cloned repos
```

## Daily refresh (optional)

A launchd plist is included for a nightly 03:00 scan. To enable:

```bash
cp scripts/com.zocdoc.mezz-scan.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.zocdoc.mezz-scan.plist
```

Logs land in `out/scan.log` and `out/scan.err.log`. Disable with
`launchctl unload`.

## Future scope

A complementary package, `@zinc/component-usage` (in `Zocdoc/zinc`,
`packages/component-usage`), tracks broad usage frequency and prop-value
distributions. /mezz-scan can join that data into the CSV via the
`merge-zinc-usage.mjs` adapter:

```bash
npx @zinc/component-usage --output /tmp/zinc-usage.json
node scripts/merge-zinc-usage.mjs --usage /tmp/zinc-usage.json --out out/prop-index.json
```

Once `out/prop-index.json` is present, future `/mezz-scan` queries will
automatically include `usage_count` and `top_props` columns. When the
real-time API ships, the adapter swaps to that.

The longer-term goal is an accessibility-coverage layer — using the
discovered surface area to drive `axe-core` / `jest-axe` tests on every
regression cycle.

## Limits

Static analysis has blind spots; plan around them:

- `React.lazy` / dynamic `import()` — runtime-loaded components aren't traced.
- `React.createElement(...)` — JSX-only walker; constructor calls slip through.
- `cloneElement` / render-prop trees — components passed via props can't be followed.
- `dangerouslySetInnerHTML` — anything injected as raw HTML is invisible to AST.
- CSS-only show/hide — render gates capture JS conditions; CSS toggles aren't tracked.

Use /mezz-scan as the floor, and supplement when you hit one of these.

## Contact

Aayush Tripathi · `aayush.tripathi@zocdoc.com` · QA Engineering
