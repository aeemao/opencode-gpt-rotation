#!/usr/bin/env node
/**
 * Isolated runner for the `opencode-gpt-rotation` tests, locally and in CI.
 *
 * The tests read the real profile through `os.homedir()`, `tmpdir()` and the
 * platform data directory, and some depend on ambient `OPENAI_OAUTH_*` values.
 * Every run therefore gets a fresh temporary root that stands in for the whole
 * profile: the child receives the environment with each `OPENAI_OAUTH_*` entry
 * removed and every location variable redirected into that root. The real
 * profile is never read, written or modified, and no feature flag is switched
 * on here - each test enables the flags it needs by itself.
 *
 * Usage: `node tools/test-isolated.mjs [tests/<name>.test.ts ...]`; without
 * arguments every `tests/opencode-gpt-rotation*.test.ts` runs. The child's exit
 * status is forwarded; a child killed by a signal re-raises that signal here.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TESTS = join(ROOT, "tests");
const TEST_PATTERN = /^opencode-gpt-rotation.*\.test\.ts$/;
const FLAG_PREFIX = "OPENAI_OAUTH_";
const TEMP_PREFIX = "opencode-gpt-rotation-tests-";

/** Locations the child must find inside its temporary root, instead of the profile. */
const LAYOUT = {
  HOME: "home",
  USERPROFILE: "home",
  LOCALAPPDATA: "localappdata",
  APPDATA: "appdata",
  XDG_DATA_HOME: "xdg/data",
  XDG_STATE_HOME: "xdg/state",
  XDG_CONFIG_HOME: "xdg/config",
  TEMP: "temp",
  TMP: "temp",
  TMPDIR: "temp",
};
const REDIRECTED = new Set(Object.keys(LAYOUT));

/** Environment names are case-blind on Windows, so match them that way. */
const fold = (value) => (process.platform === "win32" ? value.toLowerCase() : value);

/** Report a problem and stop before any test runs. */
function fail(message) {
  process.stderr.write(`test-isolated: ${message}\n`);
  process.exit(1);
}

/** Absolute path of one requested test; refused unless it is a real test file. */
function picked(argument) {
  const named = /[/\\]/.test(argument) ? argument : join("tests", argument);
  const path = isAbsolute(named) ? resolve(named) : resolve(ROOT, named);
  if (!TEST_PATTERN.test(basename(path))) fail(`not a rotation test: ${argument}`);
  if (!fold(path).startsWith(fold(TESTS) + sep)) fail(`outside tests/: ${argument}`);
  if (!existsSync(path) || !statSync(path).isFile()) fail(`missing test: ${argument}`);
  return path;
}

/** Every rotation test in the tests directory, sorted for a stable argument list. */
function discovered() {
  const files = readdirSync(TESTS)
    .filter((name) => TEST_PATTERN.test(name))
    .sort()
    .map((name) => join(TESTS, name))
    .filter((path) => statSync(path).isFile());
  if (files.length === 0) fail(`no rotation tests in ${TESTS}`);
  return files;
}

/** Child environment: no `OPENAI_OAUTH_*`, every location inside `root`. */
function childEnvironment(root) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (value === undefined || upper.startsWith(FLAG_PREFIX) || REDIRECTED.has(upper)) continue;
    env[key] = value;
  }
  for (const [name, offset] of Object.entries(LAYOUT)) {
    const path = join(root, offset);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    env[name] = path;
  }
  return env;
}

/** Remove the temporary root this run created, and nothing else. */
function cleanup(root) {
  if (!isAbsolute(root) || !basename(root).startsWith(TEMP_PREFIX)) {
    process.stderr.write(`test-isolated: refusing to remove ${root}\n`);
    return;
  }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (error) {
    process.stderr.write(`test-isolated: could not remove ${root}: ${error?.message ?? error}\n`);
  }
}

const files = process.argv.length > 2 ? process.argv.slice(2).map(picked) : discovered();
const base = tmpdir();
if (!isAbsolute(base)) fail(`temporary directory is not absolute: ${base}`);
let root;
try {
  root = mkdtempSync(join(base, TEMP_PREFIX));
} catch (error) {
  fail(`cannot create a temporary root: ${error?.message ?? error}`);
}

process.stdout.write(`test-isolated: ${files.length} file(s), temp root ${root}\n`);

let code = 1;
let signal = null;
try {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--test", ...files], {
    cwd: ROOT,
    env: childEnvironment(root),
    stdio: "inherit",
    shell: false,
  });
  if (result.error) process.stderr.write(`test-isolated: ${result.error.message}\n`);
  else if (result.signal) signal = result.signal;
  else code = typeof result.status === "number" ? result.status : 1;
} finally {
  cleanup(root);
}

if (signal !== null) {
  try {
    process.kill(process.pid, signal);
  } catch {
    code = 1;
  }
}
process.exit(code);