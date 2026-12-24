#!/usr/bin/env node
/**
 * Incremental sync: by default yesterday's settled dump and today's new dump,
 * or exactly the day(s) asked for.
 *
 * `npm run sync` walks every dump (1,800+ tips) in one big transaction, which
 * is slow over a remote connection such as Neon. Everything older than
 * yesterday is already in the database, so this script copies only the days
 * it needs into a temporary folder and hands that folder to the same backend
 * seed. Same validation, same reconciliation, same idempotent upserts; a
 * fraction of the rows. Days are Nairobi calendar days, like the rest of the
 * pipeline.
 *
 *   Production   npm run sync:prod:recent
 *   Local        npm run sync:recent
 *   One day      npm run sync:prod:recent -- --date=2026-12-20
 *
 * Options
 *   --target=...       production | local (default local)
 *   --date=YYYY-MM-DD  sync ONLY this day (repeat the flag for several days).
 *                      Without it, yesterday and today are synced.
 *   --dry-run          validate and report, write nothing
 *
 * Place this file at cli/sync-recent.js.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { parseDumpDay, businessDayKey, DAY_MS } = require("./lib/dump-day");
const { readEnvValue, describeDatabase, findDuplicateTips, targets } = require("./sync");

const repoRoot = path.resolve(__dirname, "..");
const seedScript = path.join(repoRoot, "backend", "scripts", "seed.js");
const dumpDirectory = path.join(__dirname, "settlement", "previous-day-results");

function parseArgs(argv) {
  const args = { target: "local", days: [], dryRun: false };

  for (const arg of argv) {
    if (arg === "--dry-run" || arg === "-n") args.dryRun = true;
    else if (arg.startsWith("--target=")) args.target = arg.slice("--target=".length);
    else if (arg === "--prod" || arg === "--production") args.target = "production";
    else if (arg === "--local") args.target = "local";
    else if (arg.startsWith("--date=")) args.days.push(arg.slice("--date=".length));
  }

  return args;
}

// The days to sync. An explicit --date means exactly those days; otherwise
// yesterday and today, the two dumps that can have changed overnight.
function daysToSync(explicitDays = [], now = new Date()) {
  const today = businessDayKey(now);
  const yesterday = businessDayKey(new Date(now.getTime() - DAY_MS));
  if (explicitDays.length > 0) {
    return { today, yesterday, explicit: true, days: new Set(explicitDays) };
  }
  return { today, yesterday, explicit: false, days: new Set([yesterday, today]) };
}

// The dump files that belong to those days, oldest first.
function selectDumps(directory, days) {
  return fs
    .readdirSync(directory)
    .map((fileName) => ({ fileName, day: parseDumpDay(fileName) }))
    .filter((dump) => dump.day && days.has(dump.day))
    .sort((a, b) => a.day.localeCompare(b.day));
}

// How many tips a dump holds and how many already carry a result.
function summarise(directory, fileName) {
  try {
    const tips = JSON.parse(fs.readFileSync(path.join(directory, fileName), "utf8"));
    const total = Array.isArray(tips) ? tips.length : 0;
    const settled = Array.isArray(tips)
      ? tips.filter((tip) => tip && (tip.status === "settled" || tip.outcome)).length
      : 0;
    return { total, settled, pending: total - settled };
  } catch {
    return { total: 0, settled: 0, pending: 0 };
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = targets[args.target];

  if (!target) {
    console.error(`Unknown target "${args.target}". Use "local" or "production".`);
    process.exitCode = 1;
    return;
  }

  const badDate = args.days.find((day) => !/^\d{4}-\d{2}-\d{2}$/.test(day));
  if (badDate) {
    console.error(`--date must look like 2026-11-20 (got "${badDate}").`);
    process.exitCode = 1;
    return;
  }

  const { today, yesterday, explicit, days } = daysToSync(args.days);
  const scope = explicit
    ? `day(s) ${args.days.join(", ")}`
    : "yesterday + today";

  console.log(`\n⚡ Sync (${scope}) to the ${target.label}\n`);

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

  const selected = selectDumps(dumpDirectory, days);
  const found = new Set(selected.map((dump) => dump.day));

  if (explicit) {
    for (const day of args.days) {
      if (!found.has(day)) console.log(`   ⚠ No dump found for ${day}.`);
    }
  } else {
    if (!found.has(yesterday)) {
      console.log(`\n   ⚠ No dump for yesterday (${yesterday}), so no settlement results will be synced.`);
    }
    if (!found.has(today)) {
      console.log(`\n   ⚠ No dump for today (${today}). Run \`npm run expertise\` to create it,`);
      console.log("     otherwise today's tips will not reach the database.");
    }
  }

  if (selected.length === 0) {
    console.error("\n❌ Nothing to sync.");
    process.exitCode = 1;
    return;
  }

  const stagingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "tew-sync-"));

  try {
    console.log("");

    for (const { fileName, day } of selected) {
      fs.copyFileSync(path.join(dumpDirectory, fileName), path.join(stagingDirectory, fileName));
      const { total, settled, pending } = summarise(dumpDirectory, fileName);
      const label = !explicit
        ? day === today ? " (today)" : day === yesterday ? " (yesterday)" : ""
        : "";
      console.log(`   Including ${day}${label}: ${total} tip(s), ${settled} settled, ${pending} pending`);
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
        : `\n✅ Synced ${selected.length} day(s) to the ${target.label}.`
    );
  } finally {
    fs.rmSync(stagingDirectory, { recursive: true, force: true });
  }
}

if (require.main === module) main();

module.exports = { parseArgs, daysToSync, selectDumps, summarise };
