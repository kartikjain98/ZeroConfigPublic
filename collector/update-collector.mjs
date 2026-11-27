#!/usr/bin/env node
/**
 * Checks whether your ZeroConfig collector is up to date, and updates it.
 *
 *   node update-collector.mjs --target=fastly              # check only
 *   node update-collector.mjs --target=fastly --write      # download the new build
 *   node update-collector.mjs --target=fastly --config=config.js
 *
 * THE TWO VERSIONS
 *
 * The collector and the browser script it serves are released separately,
 * because the script is a string inside your config.js and we cannot rebuild
 * that file for you. So a collector can be perfectly current while the script
 * it hands to visitors is months old. Pass --config= and this checks that too;
 * it never edits your config, it only says when the script in it has fallen
 * behind.
 *
 * Exit codes, chosen so this is usable in CI:
 *   0  up to date
 *   1  an update is available (or was written with --write)
 *   2  could not check, or the local file has been edited
 *
 * WHY THIS EXISTS RATHER THAN DEPENDABOT
 *
 * Dependabot watches dependency manifests. A collector you deployed from a
 * copy of a file is not a dependency of anything, and a fork is not an
 * ecosystem Dependabot tracks, so it will never raise a PR for it. This does
 * that job: it reads one published manifest, compares it to your file, and
 * with --write replaces it. Run it from a scheduled workflow and open a pull
 * request with whatever it changed -- update-check.yml alongside this file is
 * that workflow.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *
 * It does not deploy. It writes a file in your repository and stops, so the
 * change goes through whatever review and release process you already have.
 *
 * And the collector never updates itself. It could not without holding
 * credentials for your CDN, which is the thing self-hosting exists to avoid --
 * and it would mean we could change code running in front of your traffic
 * without you seeing it, which is the argument self-hosting is supposed to
 * win. An update is always something you apply.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const MANIFEST = "https://zer0config.com/collector-releases.json";

const args = process.argv.slice(2);
const flag = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const write = args.includes("--write");
const configFile = flag("config");
const target = flag("target");
const file = flag("file") ?? (target ? `collector.js` : null);

if (!target) {
  console.error(`usage: node update-collector.mjs --target=<platform> [--file=collector.js]
       [--config=config.js] [--write]

  --target=   cloudflare | fastly | nginx | akamai | lambda-edge
  --file=     the collector file in this repository (default: collector.js)
  --config=   your config.js, to also check the browser script inside it
  --write     download and replace it when an update is available
`);
  process.exit(2);
}

let manifest;
try {
  const res = await fetch(MANIFEST, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`manifest returned ${res.status}`);
  manifest = await res.json();
} catch (e) {
  console.error(`Could not read ${MANIFEST}: ${e.message}`);
  process.exit(2);
}

const release = manifest.targets?.[target];
if (!release) {
  console.error(
    `Unknown target ${target}. The manifest lists: ${Object.keys(manifest.targets ?? {}).join(", ")}`,
  );
  process.exit(2);
}

let local = null;
try {
  local = readFileSync(file, "utf8");
} catch {
  console.error(`Could not read ${file}. Pass --file= if your collector is elsewhere.`);
  process.exit(2);
}

const localHash = createHash("sha256").update(local).digest("hex");

/**
 * The version the local file states about itself.
 *
 * Read from the file rather than from a note or a filename, because that is
 * the only version that is certainly the one running.
 */
const stamped = local.match(/const COLLECTOR_RELEASE = "([^"]+)"/)?.[1] ?? null;

console.log(`ZeroConfig collector — ${target}`);
console.log(`  installed  ${stamped ?? "unknown (no version stamp — an old build)"}`);
console.log(`  published  ${release.version}  (${manifest.released})`);

/**
 * The browser script's version, read out of the config if we were given one.
 *
 * Reported but never acted on: updating it means rebuilding config.js in
 * ZeroConfig, which only the account holder can do, and overwriting their
 * config here would discard their credential and path prefix.
 */
let scriptBehind = false;
if (configFile) {
  const published = manifest.clientScript ?? null;
  let config = null;
  try {
    config = readFileSync(configFile, "utf8");
  } catch {
    console.error(`  script     could not read ${configFile}`);
  }
  if (config !== null) {
    // The property name, not a variable: terser mangles local names but
    // leaves property names alone, so this is the form that survives in a
    // deployed config.
    //
    // The quotes may be escaped. ZeroConfig emits config.js as
    // `const CONFIG = ${JSON.stringify(...)}`, so the whole browser script is
    // a JSON string and every quote inside it arrives as \". Matching only
    // bare quotes finds the version in the script as written and never in the
    // file a customer actually has.
    const found = config.match(/script_version\s*:\s*\\?"(\d+\.\d+\.\d+)\\?"/)?.[1] ?? null;
    scriptBehind = Boolean(found && published && found !== published);
    console.log(
      `  script     ${found ?? "unknown (a script built before versions were stamped)"}` +
        (published ? `  (published ${published})` : ""),
    );
  }
}

if (localHash === release.sha256) {
  if (scriptBehind) {
    console.log(
      "\nThe collector is up to date, but the browser script in your config is not.\n" +
        "Rebuild the collector config in ZeroConfig (Setup, then Build my collector),\n" +
        "replace your config.js with the new one, and redeploy. The collector file\n" +
        "itself does not change, so nothing here needs downloading.",
    );
    process.exit(1);
  }
  console.log("\nUp to date.");
  process.exit(0);
}

// Same version, different bytes: somebody edited the built file. Worth saying
// plainly, because --write would discard those edits.
if (stamped === release.version) {
  console.error(
    `\nYour file claims ${stamped} but does not match the published build.\n` +
      `It has been edited locally, or truncated.\n` +
      (write
        ? "Refusing to overwrite local edits. Move them into your own config and rerun.\n"
        : "Run with --write only if you are sure those edits can be discarded.\n"),
  );
  process.exit(2);
}

console.log(`\nAn update is available: ${stamped ?? "unknown"} → ${release.version}`);
if (manifest.notes) console.log(`  ${manifest.notes}`);

if (!write) {
  console.log(`\nRun again with --write to download it, then review the diff.`);
  process.exit(1);
}

let fresh;
try {
  const res = await fetch(release.url);
  if (!res.ok) throw new Error(`download returned ${res.status}`);
  fresh = await res.text();
} catch (e) {
  console.error(`Could not download ${release.url}: ${e.message}`);
  process.exit(2);
}

// Verify before writing. A truncated download that happened to parse would be
// a collector that silently stops collecting.
const freshHash = createHash("sha256").update(fresh).digest("hex");
if (freshHash !== release.sha256) {
  console.error(
    `\nThe downloaded file does not match the hash in the manifest.\n` +
      `  expected ${release.sha256}\n  got      ${freshHash}\nNothing was written.`,
  );
  process.exit(2);
}

writeFileSync(file, fresh);
console.log(`\nWrote ${file} (${fresh.length} bytes, ${release.version}).`);
console.log(
  `\nYour config is a separate file and was not touched. Deploy as usual, then run\n` +
    `the conformance test against the deployment before it takes real traffic.`,
);
process.exit(1);
