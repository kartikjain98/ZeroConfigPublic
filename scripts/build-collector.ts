/**
 * Builds a collector from the portable core plus one platform adapter.
 *
 *   node --experimental-strip-types scripts/build-collector.ts            # write
 *   node --experimental-strip-types scripts/build-collector.ts --check    # verify only
 *
 * WHY A BUILD STEP AT ALL
 *
 * The core is TypeScript so it can be type-checked and unit-tested, but it has
 * to end up as plain JavaScript inlined into a worker, because the generated
 * worker is a standalone script with no module loader and no node_modules.
 *
 * No bundler is involved. The core is deliberately one file with no imports, so
 * "bundling" is a concatenation, and the only transformation needed is erasing
 * the types. That is done with the TypeScript compiler already in this repo's
 * dependencies rather than a new one.
 *
 * `--check` is what keeps the committed output honest: the generated file is
 * read by a deployed edge function, so an edit to the core that was never
 * rebuilt would mean the reviewed source and the shipped code disagree. Same
 * reasoning as scripts/credential-crypto.test.ts, which exists because that
 * format is implemented twice.
 *
 * WHERE THE OUTPUT GOES
 *
 * Into supabase/functions/_shared/, as a .ts module exporting the source as a
 * string. It has to live there because only files under supabase/functions are
 * uploaded when an edge function deploys -- the deployer cannot read a build
 * artifact from anywhere else at runtime. A plain .js copy is also written
 * under collector/dist/ for `node --check` and local poking; that path is
 * gitignored, so the .ts module is the committed source of truth.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CORE = join(ROOT, "collector", "core", "collector.ts");

/**
 * Whether this checkout is the ZeroConfig application, or only the public
 * collector repository.
 *
 * The public repository carries collector/ and scripts/ and nothing else, so
 * the site and edge-function outputs have nowhere to go there. Without this,
 * a build in that checkout would invent a `public/` and a
 * `supabase/functions/_shared/`, committing generated application files into
 * the public repository -- and `--check` would report drift on five files that
 * are not supposed to exist there at all.
 *
 * collector/dist is built identically either way, which is the part that has
 * to be reproducible by anyone reviewing the code.
 */
const APP = existsSync(join(ROOT, "public")) && existsSync(join(ROOT, "supabase", "functions"));

/**
 * The released version, read from the one place it is declared.
 *
 * Stamped into every built collector and into the public manifest, so a
 * customer's update check and our own Server Logs are comparing the same
 * number. It was previously written out in five files, which is four chances
 * for the version to stop meaning anything.
 */
const RELEASE = JSON.parse(readFileSync(join(ROOT, "collector", "release.json"), "utf8")) as {
  version: string;
  clientScriptVersion: string;
  released: string;
  notes: string;
  targets: Record<string, { injects: boolean; verified: string }>;
};

/** Both numbers are SemVer, and a typo here would travel a long way. */
const SEMVER = /^\d+\.\d+\.\d+$/;
for (const [field, value] of [
  ["version", RELEASE.version],
  ["clientScriptVersion", RELEASE.clientScriptVersion],
] as const) {
  if (!SEMVER.test(value)) {
    throw new Error(`collector/release.json: ${field} must be SemVer (x.y.z), got ${value}`);
  }
}

/** One entry per platform. More land here as each target is built. */
const TARGETS = [
  {
    name: "cloudflare",
    adapter: "collector/targets/cloudflare/adapter.js",
    /**
     * The committed module the deployer imports. Only Cloudflare needs one:
     * we build that collector server-side on every deploy. The other targets
     * are deployed by the customer from their own repo, so their artifact is
     * the file under collector/dist, not a module an edge function reads.
     */
    module: "supabase/functions/_shared/collector-cloudflare.generated.ts",
    constant: "CLOUDFLARE_COLLECTOR",
  },
  {
    name: "fastly",
    adapter: "collector/targets/fastly/adapter.js",
    module: null,
    constant: null,
  },
  {
    name: "akamai",
    adapter: "collector/targets/akamai/adapter.js",
    module: null,
    constant: null,
  },
  {
    name: "nginx",
    adapter: "collector/targets/nginx/adapter.js",
    module: null,
    constant: null,
  },
  {
    name: "lambda-edge",
    adapter: "collector/targets/lambda-edge/adapter.js",
    module: null,
    constant: null,
  },
];

type Target = (typeof TARGETS)[number];

/**
 * Erases the types and the module syntax.
 *
 * The core's exports exist for the unit tests and for any adapter that can use
 * real modules. Inlined into one scope they are meaningless, and `export`
 * outside a module is a syntax error, so they are stripped — then asserted
 * gone, because a missed one would only surface as a broken deploy.
 */
function toPlainJs(source: string, label: string): string {
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ESNext,
      removeComments: false,
      newLine: ts.NewLineKind.LineFeed,
    },
  }).outputText;

  // Only ever at the start of a line, which the core's style guarantees: every
  // export is `export function` or `export const`.
  const stripped = transpiled.replace(/^export (function|const|async function) /gm, "$1 ");

  const leftover = stripped.match(/^\s*export\b.*$/m);
  if (leftover) {
    throw new Error(
      `${label}: an export survived stripping, which would not parse in a worker:\n  ${leftover[0].trim()}`,
    );
  }
  return stripped;
}

function build(target: Target): string {
  const core = toPlainJs(readFileSync(CORE, "utf8"), "core");
  const adapter = readFileSync(join(ROOT, target.adapter), "utf8");

  // Import declarations are hoisted to the top of the generated file. They are
  // legal anywhere at module top level, so leaving them where the adapter has
  // them parses -- but a module whose imports appear halfway down is the sort
  // of thing a platform's own bundler is entitled to object to, and finding
  // that out at deploy time on a platform I cannot test is a bad trade.
  const imports: string[] = [];
  const adapterBody = adapter
    .split("\n")
    .filter((line) => {
      if (/^import\s.*from\s+["'][^"']+["'];?\s*$/.test(line)) {
        imports.push(line);
        return false;
      }
      return true;
    })
    .join("\n");

  const leftover = adapterBody.match(/^import\s.*$/m);
  if (leftover) {
    throw new Error(
      `${target.name}: an import was not hoisted, so it would sit mid-module:\n  ${leftover[0].trim()}`,
    );
  }

  return [
    `// GENERATED — do not edit.`,
    `// Built by scripts/build-collector.ts from:`,
    `//   collector/core/collector.ts`,
    `//   ${target.adapter}`,
    `// Run that script after changing either, or --check will fail.`,
    `//`,
    `// ZeroConfig collector ${target.name}/${RELEASE.version}`,
    "",
    // Stamped so a built file states its own version, which is what an update
    // check reads: a customer comparing versions should not have to trust a
    // filename or a changelog entry.
    `const COLLECTOR_RELEASE = ${JSON.stringify(`${target.name}/${RELEASE.version}`)};`,
    "",
    ...(imports.length ? [...imports, ""] : []),
    core,
    "",
    adapterBody.replace(/^\n+/, ""),
  ].join("\n");
}

const check = process.argv.includes("--check");
let drifted = 0;

/** Everything written this run, so --check and --write share one list. */
const emitted: Array<[string, string]> = [];

function emit(path: string, contents: string): void {
  // Outside the application checkout, only collector/dist is ours to write.
  if (!APP && !path.startsWith(join(ROOT, "collector"))) return;
  emitted.push([path, contents]);
}

/**
 * The committed module. JSON.stringify rather than a template literal because
 * the collector source contains template literals of its own, and one
 * unescaped backtick would turn a deploy into a syntax error.
 */
function moduleSource(target: Target, built: string): string {
  return [
    `// GENERATED -- do not edit. Run scripts/build-collector.ts.`,
    `//`,
    `// The ${target.name} collector, as one JavaScript source string, ready to be`,
    `// deployed with this account's config prepended. Built from`,
    `// collector/core/collector.ts and ${target.adapter}.`,
    `//`,
    `// It lives here rather than in collector/dist because only files under`,
    `// supabase/functions are uploaded when an edge function is deployed.`,
    "",
    `export const ${target.constant}: string = ${JSON.stringify(built)};`,
    "",
  ].join("\n");
}

for (const target of TARGETS) {
  const built = build(target);
  void built;
  const outputs: Array<[string, string]> = [
    [join(ROOT, "collector", "dist", `${target.name}.js`), built],
    // Served from the site, so a customer's update check needs no GitHub
    // access and no repository URL -- one stable address, available before the
    // public repository exists.
    [join(ROOT, "public", "collector", `${target.name}.js`), built],
  ];
  if (target.module && target.constant) {
    outputs.unshift([join(ROOT, target.module), moduleSource(target, built)]);
  }

  for (const [path, contents] of outputs) emit(path, contents);
}

/**
 * The manifest a customer's update check reads.
 *
 * Carries a hash per target as well as the version, so a check can tell "I am
 * on an older release" from "my file differs from the release it claims to
 * be" -- the second happens when someone edits a built collector in place,
 * and it is worth knowing.
 */
emit(
  join(ROOT, "public", "collector-releases.json"),
  JSON.stringify(
    {
      version: RELEASE.version,
      // The browser script's version, for a check that wants to tell a stale
      // config.js from a stale collector. They are separate releases.
      clientScript: RELEASE.clientScriptVersion,
      released: RELEASE.released,
      notes: RELEASE.notes,
      contract: "https://zer0config.com/guides/self-hosting",
      targets: Object.fromEntries(
        TARGETS.map((target) => {
          const built = build(target);
          return [
            target.name,
            {
              version: `${target.name}/${RELEASE.version}`,
              url: `https://zer0config.com/collector/${target.name}.js`,
              sha256: createHash("sha256").update(built).digest("hex"),
              bytes: built.length,
              ...RELEASE.targets[target.name],
            },
          ];
        }),
      ),
    },
    null,
    2,
  ) + "\n",
);

// The same two numbers for the app, which cannot import from
// supabase/functions: that tree is Deno code deployed separately, and reaching
// into it from the browser bundle would pull edge-function imports with it.
// Generated rather than hand-copied, because a hand-copied version is the
// thing release.json exists to stop.
emit(
  join(ROOT, "src", "lib", "collector-release.generated.ts"),
  [
    "// GENERATED -- do not edit. Run scripts/build-collector.ts.",
    "//",
    "// The published collector and browser-script versions, from",
    "// collector/release.json. Used to tell a customer whether what they have",
    "// deployed is current.",
    "",
    `export const COLLECTOR_RELEASE = ${JSON.stringify(RELEASE.version)};`,
    `export const CLIENT_SCRIPT_VERSION = ${JSON.stringify(RELEASE.clientScriptVersion)};`,
    "",
  ].join("\n"),
);

// The version the edge functions report and stamp, from the same source.
emit(
  join(ROOT, "supabase", "functions", "_shared", "collector-release.generated.ts"),
  [
    "// GENERATED -- do not edit. Run scripts/build-collector.ts.",
    "//",
    "// The released versions, from collector/release.json. Imported rather than",
    "// repeated so the version an event reports and the version a customer's",
    "// update check compares against cannot drift apart.",
    "//",
    "// Two numbers, because the collector and the browser script ship apart: the",
    "// script is a string inside the customer's config.js, so a current collector",
    "// can be serving a script months old.",
    "",
    `export const COLLECTOR_RELEASE = ${JSON.stringify(RELEASE.version)};`,
    `export const CLIENT_SCRIPT_VERSION = ${JSON.stringify(RELEASE.clientScriptVersion)};`,
    "",
  ].join("\n"),
);

for (const [path, contents] of emitted) {
  const label = path.slice(ROOT.length + 1);
  if (check) {
    let current = "";
    try {
      current = readFileSync(path, "utf8");
    } catch {
      current = "";
    }
    if (current !== contents) {
      drifted++;
      console.error(
        `DRIFT  ${label} does not match the source.\n` +
          `       Run: node --experimental-strip-types scripts/build-collector.ts`,
      );
    } else {
      console.log(`ok     ${label} is current`);
    }
    continue;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
  console.log(`wrote  ${label} (${contents.length} bytes)`);
}

if (check && drifted) process.exit(1);
