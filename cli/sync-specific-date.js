#!/usr/bin/env node
/**
 * Temporary one-off sync: exactly one settled day, chosen with --date.
 *
 * The daily routine is "today's tips are pending, they settle tomorrow": so
 * `sync:prod:recent` copies yesterday and today by default and you rarely
 * need to name a day. But when a day is settled out of order (or after a few
 * days away from the PC), this script copies ONLY that day's dump into a
 * temporary folder and hands it to the same backend seed.
 *
 * Same validation, same reconciliation, same idempotent upserts as sync-recent.
 * Days are Nairobi calendar days, like the rest of the pipeline.
 *
 *   Production   npm run sync:prod:specific -- --date=2026-12-16
 *   Local        npm run sync:specific -- --date=2026-12-16
 *
 * Options
 *   --date=YYYY-MM-DD  required: the one dump day to sync
 *   --target=...       production | local (default local)
 *   --dry-run          validate and report, write nothing
 *
 * Temporary: delete once the out-of-order days are back in the database.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { readEnvValue, describeDatabase, findDuplicateTips, targets } = require("./sync");
const { selectDumps, summarise } = require("./sync-recent");

const repoRoot = path.resolve(__dirname, "..");
const seedScript = path.join(repoRoot, "backend", "scripts", "seed.js");
const dumpDirectory = path.join(__dirname, "settlement", "previous-day-results");

function parseArgs(argv) {
  const args = { target: "local", day: null, dryRun: false };

  for (const arg of argv) {
    if (arg === "--dry-run" || arg === "-n") args.dryRun = true;
    else if (arg.startsWith("--target=")) args.target = arg.slice("--target=".length);
    else if (arg === "--prod" || arg === "--production") args.target = "production";
    else if (arg === "--local") args.target = "local";
    else if (arg.startsWith("--date=")) args.day = arg.slice("--date=".length);
  }

  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = targets[args.target];

  if (!target) {
    console.error(`Unknown target "${args.target}". Use "local" or "production".`);
    process.exitCode = 1;
    return;
  }

  if (!args.day) {
    console.error("❌ Pass the dump day to sync, e.g. `--date=2026-12-16`.");
    process.exitCode = 1;
    return;
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.day)) {
    console.error(`--date must look like 2026-11-20 (got "${args.day}").`);
    process.exitCode = 1;
    return;
  }

  console.log(`\n⚡ One-off sync (${args.day}) to the ${target.label}\n`);

  const databaseUrl = fs.existsSync(target.envFile) ? readEnvValue(target.envFile, "DATABASE_URL") : null;
  if (!databaseUrl || /USER:PASSWORD/i.test(databaseUrl)) {
    console.error(`❌ Set a real DATABASE_URL in ${target.envFile}.`);
    process.exitCode = 1;
    return;
  }

  console.log(`   Target: ${describeDatabase(databaseUrl)}`);

  if (!fs.existsSync(dumpDirectory)) {
    console.error(`❌ Dump folder not found: ${dumpDirectory}`);
    process.exitCode = 1;
    return;
  }

  const selected = selectDumps(dumpDirectory, new Set([args.day]));

  if (selected.length === 0) {
    console.error(`\n❌ No dump found for ${args.day}. Nothing to sync.`);
    process.exitCode = 1;
    return;
  }

  const stagingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "tew-sync-"));

  try {
    console.log("");

    for (const { fileName, day } of selected) {
      fs.copyFileSync(path.join(dumpDirectory, fileName), path.join(stagingDirectory, fileName));
      const { total, settled, pending } = summarise(dumpDirectory, fileName);
      console.log(`   Including ${day}: ${total} tip(s), ${settled} settled, ${pending} pending`);
      if (settled === 0) {
        console.log(`\n   ⚠ ${args.day} has no settled results yet. It will be written as pending tips.`);
      }
    }

    // Same guard as the full sync: a dump that lists a tip twice is a scrape bug.
    const duplicates = findDuplicateTips(stagingDirectory);
    if (duplicates.length > 0) {
      console.error(`❌ ${duplicates.length} tip(s) appear twice in their own dump:`);
      for (const { fileName, key, count } of duplicates) {
        console.error(`     ${fileName}: ${key} (${count} copies)`);
      }
      process.exitCode = 1;
      return;
    }

    console.log("");

    const result = spawnSync(process.execPath, [seedScript, ...(args.dryRun ? ["--dry-run"] : [])], {
      stdio: "inherit",
      env: {
        ...process.env,
        // Set explicitly so a DATABASE_URL already present in the shell or
        // container can never redirect this sync to a different database.
        DATABASE_URL: databaseUrl,
        SEED_ENV_FILE: target.envFile,
        SEED_DUMP_DIR: stagingDirectory,
      },
    });

    if (result.status !== 0) {
      console.error(`\n❌ Sync failed. The ${target.label} was not updated.`);
      process.exitCode = result.status ?? 1;
      return;
    }

    console.log(
      args.dryRun
        ? "\n✅ Dry run passed. Re-run without --dry-run to write."
        : `\n✅ Synced ${args.day} to the ${target.label}.`
    );
  } finally {
    fs.rmSync(stagingDirectory, { recursive: true, force: true });
  }
}

if (require.main === module) main();

module.exports = { parseArgs };
