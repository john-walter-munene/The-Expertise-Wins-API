/**
 * Give the CLI a Prisma query engine that works in the `db` container.
 *
 * The app image is Debian, so `prisma generate` there writes only
 * `libquery_engine-debian-openssl-3.0.x.so.node` into the shared backend
 * `node_modules`. The `db` container is Alpine, and Prisma then refuses to run:
 *
 *   Prisma Client could not locate the Query Engine for runtime
 *   "linux-musl-openssl-3.0.x"
 *
 * Prisma keeps every engine it downloads in ~/.cache/prisma, so the Alpine
 * engine is usually already on disk - it only needs copying into the generated
 * client under the name Prisma looks for. Nothing is fetched when the cache
 * holds it, which is what makes this work on a slow or flaky network.
 *
 * Idempotent: does nothing when the Alpine engine is already installed, so it
 * is safe to run on every container start.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const BACKEND = path.resolve(__dirname, "..", "backend");
const PRISMA_DIR = path.join(BACKEND, "node_modules", ".prisma");
const CLIENT_DIR = path.join(PRISMA_DIR, "client");
const ENGINES_DIR = path.join(BACKEND, "node_modules", "@prisma", "engines");
const CACHE_ROOT = path.join(os.homedir(), ".cache", "prisma", "master");

// Both engines Prisma needs here, and where each one belongs.
//   libquery-engine  -> the client's query engine (all CLI database work)
//   schema-engine    -> `prisma migrate` / `prisma generate`
const TARGETS = [
  {
    cached: "libquery-engine",
    file: "libquery_engine-linux-musl-openssl-3.0.x.so.node",
    dir: CLIENT_DIR,
  },
  {
    cached: "schema-engine",
    file: "schema-engine-linux-musl-openssl-3.0.x.so.node",
    dir: ENGINES_DIR,
  },
];

/** Newest copy of one cached Alpine engine Prisma has already downloaded. */
function cachedEngine(cachedName) {
  if (!fs.existsSync(CACHE_ROOT)) return null;
  const found = [];
  for (const commit of fs.readdirSync(CACHE_ROOT)) {
    const file = path.join(CACHE_ROOT, commit, "linux-musl", cachedName);
    if (fs.existsSync(file)) found.push({ file, mtime: fs.statSync(file).mtimeMs });
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.length > 0 ? found[0].file : null;
}

function install(source, target) {
  fs.mkdirSync(target.dir, { recursive: true });
  const destination = path.join(target.dir, target.file);
  fs.copyFileSync(source, destination);
  fs.chmodSync(destination, 0o755);
  console.log(`[prisma] installed ${destination}`);
}

/** Ask the Prisma CLI to fetch engines for this platform into its cache. */
function populateCache() {
  const cli = path.join(BACKEND, "node_modules", "prisma", "build", "index.js");
  if (!fs.existsSync(cli)) return false;
  console.log("[prisma] no cached Alpine engine yet; asking Prisma to fetch one...");
  const result = spawnSync(process.execPath, [cli, "fetch"], {
    cwd: BACKEND,
    stdio: "inherit",
    env: { ...process.env, PRISMA_CLI_QUERY_ENGINE_TYPE: "library" },
  });
  return result.status === 0;
}

function main() {
  let failed = false;

  const missing = TARGETS.filter((target) => !fs.existsSync(path.join(target.dir, target.file)));
  if (missing.length === 0) {
    console.log("[prisma] the Alpine engines are already installed.");
    return 0;
  }

  let populated = false;
  for (const target of missing) {
    let cached = cachedEngine(target.cached);
    if (!cached && !populated) {
      // Not cached yet: let Prisma download it (no npm install needed).
      populateCache();
      populated = true;
      cached = cachedEngine(target.cached);
    }
    if (!cached) {
      console.error(`[prisma] no Alpine "${target.cached}" engine is available.`);
      failed = true;
      continue;
    }
    install(cached, target);
  }

  if (failed) {
    console.error(
      "[prisma] the database itself is unaffected; only the CLI commands that " +
        "need the missing engine fail."
    );
    return 1;
  }
  return 0;
}
process.exitCode = main();
