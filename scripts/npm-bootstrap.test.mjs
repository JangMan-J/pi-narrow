import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { name, version } from "./test-fixtures/npm-bootstrap-cli.mjs";

const fixtureCli = new URL("./test-fixtures/npm-bootstrap-cli.mjs", import.meta.url);
const origin = "https://github.com/example/fixture.git";
function executable(command) {
  const path = process.env.PATH.split(delimiter).map((dir) => join(dir, command)).find(existsSync);
  assert(path, "Missing test prerequisite " + command);
  return path;
}

function fixture(t, initial = {}, { git = true, manifestVersion = version, staleTag } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "npm-bootstrap-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "package");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const remote = join(dir, "origin.git");
  const log = join(dir, "commands.jsonl");
  const state = join(dir, "state.json");
  for (const p of [join(repo, "scripts"), bin, home]) mkdirSync(p, { recursive: true });
  writeFileSync(log, "");
  writeFileSync(state, JSON.stringify({ pending: false, real: false, placeholder: false, stageLag: 0, registryLag: 0, ...initial }));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name, version: manifestVersion, repository: { url: origin } }));
  for (const filename of ["npm-bootstrap.sh", "npm-bootstrap.mjs", "npm-registry.mjs"]) {
    copyFileSync(new URL(filename, import.meta.url), join(repo, "scripts", filename));
  }

  // Cleanup fixtures have no Git or gh on PATH.
  for (const command of ["bash", "dirname"]) {
    symlinkSync(executable(command), join(bin, command));
  }
  symlinkSync(process.execPath, join(bin, "node"));
  const shim = (command, source) => writeFileSync(join(bin, command), "#!/bin/sh\n" + source + "\n", { mode: 0o755 });
  const cli = (command) => shim(command, 'exec node "$FIXTURE_CLI" ' + command + ' "$@"');
  cli("npm");
  const preload = join(dir, "offline-registry.mjs");
  writeFileSync(preload, [
    'import { createRequire, syncBuiltinESMExports } from "node:module";',
    'import { registryFetch } from ' + JSON.stringify(fixtureCli.href) + ';',
    'createRequire(import.meta.url)("node:timers/promises").setTimeout = async () => {};',
    'syncBuiltinESMExports();',
    'globalThis.fetch = registryFetch;',
  ].join("\n"));
  const env = {
    PATH: bin, HOME: home, TMPDIR: dir, SHELL: "/bin/sh",
    NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0",
    FIXTURE_CLI: fileURLToPath(fixtureCli), FIXTURE_STATE: state, FIXTURE_LOG: log,
  };
  if (git) {
    const realGit = executable("git");
    const runGit = (...args) => execFileSync(realGit, args, { cwd: repo, env, stdio: "pipe" });
    runGit("init", "--quiet", "--bare", "--initial-branch=main", remote);
    runGit("init", "--quiet", "--initial-branch=main");
    runGit("config", "user.name", "Fixture");
    runGit("config", "user.email", "fixture@example.invalid");
    runGit("remote", "add", "origin", origin);
    if (staleTag) {
      runGit("commit", "--quiet", "--allow-empty", "-m", "earlier commit");
      runGit("tag", "-a", "v" + version, "-m", "stale tag");
    }
    mkdirSync(join(repo, ".github/workflows"), { recursive: true });
    writeFileSync(join(repo, ".github/workflows/publish.yml"), "jobs:\n  publish:\n    environment: npm\n");
    runGit("add", ".");
    runGit("commit", "--quiet", "-m", "fixture");
    env.FIXTURE_GIT = realGit;
    env.FIXTURE_REDIRECT = "url.file://" + remote + ".insteadOf=" + origin;
    runGit("-c", env.FIXTURE_REDIRECT, "push", "--quiet", "--set-upstream", "origin", "main");
    if (staleTag === "remote") {
      runGit("-c", env.FIXTURE_REDIRECT, "push", "--quiet", "origin", "refs/tags/v" + version);
      runGit("tag", "-d", "v" + version);
    }
    // Keep the public origin visible for metadata checks and redirect every transport to the bare fixture.
    shim("git", 'case "$1" in fetch|push|ls-remote) exec "$FIXTURE_GIT" -c "$FIXTURE_REDIRECT" "$@" ;; esac\nexec "$FIXTURE_GIT" "$@"');
    cli("gh");
  }
  return {
    remoteTag() {
      const tag = spawnSync(executable("git"), ["--git-dir", remote, "rev-parse", "--verify", "--quiet", "refs/tags/v" + version], { env, encoding: "utf8" });
      if (tag.error) throw tag.error;
      return tag.stdout.trim();
    },
    run(...args) {
      const cmd = ["bash", "scripts/npm-bootstrap.sh", ...args];
      const options = { cwd: repo, env, encoding: "utf8", timeout: 15_000 };
      const result = args.includes("--dry-run")
        ? spawnSync(executable("bash"), cmd.slice(1), options)
        : spawnSync(executable("script"), process.platform === "darwin" ? ["-q", "/dev/null", ...cmd] : ["-qec", cmd.join(" "), "/dev/null"], options);
      if (result.error) throw result.error;
      const output = result.stdout + result.stderr;
      const events = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      return { status: result.status, output, events, calls: events.map((e) => e.op) };
    },
  };
}

const writes = (calls) => calls.filter((op) => ["stage publish", "trust", "CI publish", "reject", "unpublish"].includes(op));

test("resumes an authenticated throwaway that is invisible to the public registry", (t) => {
  const r = fixture(t, { pending: true }).run();
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(writes(r.calls), ["trust", "CI publish"]);
  assert(r.events.some((e) => e.op === "registry" && !e.real && !e.placeholder));
  assert(r.events.some((e) => e.op === "stage list" && e.pending));
});

test("a successful staging command proceeds to trust while the public registry still returns 404", (t) => {
  const r = fixture(t).run();
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(writes(r.calls), ["stage publish", "trust", "CI publish"]);
});

test("--with-cleanup completes publication and both cleanup operations in one session", (t) => {
  const r = fixture(t).run("--with-cleanup");
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(writes(r.calls), ["stage publish", "trust", "CI publish", "reject", "unpublish"]);
});

test("--from 3 publishes an approved link without npm login or another trust link", (t) => {
  const f = fixture(t, { authError: "ENEEDAUTH" });
  const r = f.run("--from", "3");
  assert.equal(r.status, 0, r.output);
  assert(!r.calls.includes("login"));
  assert.deepEqual(writes(r.calls), ["CI publish"]);
  assert(f.remoteTag());
});

test("a private GitHub repo stops the release before npm authentication or staging", (t) => {
  const f = fixture(t, { visibility: "PRIVATE", authError: "ENEEDAUTH" });
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert(r.calls.includes("repo visibility"), r.output);
  assert(!r.calls.includes("whoami") && !r.calls.includes("login"));
  assert.deepEqual(writes(r.calls), []);
  assert.equal(f.remoteTag(), "");
});

test("--from 3 waits for the provenance of an existing public version without pushing a tag", (t) => {
  const f = fixture(t, { real: true, provenanceLag: 2, authError: "ENEEDAUTH" });
  const r = f.run("--from", "3");
  assert.equal(r.status, 0, r.output);
  const reads = r.events.filter((e) => e.op === "registry");
  assert(reads.some((e) => !e.provenance) && reads.at(-1)?.provenance);
  assert.deepEqual(writes(r.calls), []);
  assert.equal(f.remoteTag(), "");
});

for (const staleTag of ["local", "remote"]) {
  test("rejects a " + staleTag + " release tag at a different commit", (t) => {
    const f = fixture(t, {}, { staleTag });
    const before = f.remoteTag();
    const r = f.run();
    assert.notEqual(r.status, 0);
    assert.match(r.output, /tag.*different commit/i);
    assert.deepEqual(writes(r.calls), []);
    assert.equal(f.remoteTag(), before);
  });
}

test("--cleanup works without Git or gh and waits for staged and public changes to propagate", (t) => {
  const r = fixture(t, { pending: true, real: true, placeholder: true, stageLag: 2, registryLag: 2 }, { git: false }).run("--cleanup");
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(writes(r.calls), ["reject", "unpublish"]);
  const stage = r.events.slice(r.calls.indexOf("reject") + 1, r.calls.indexOf("unpublish")).filter((e) => e.op === "stage list");
  assert(stage.some((e) => e.pending) && stage.at(-1)?.pending === false, "stage rejection must become visible");
  const registry = r.events.slice(r.calls.indexOf("unpublish") + 1).filter((e) => e.op === "registry");
  assert(registry.some((e) => e.placeholder) && registry.at(-1)?.placeholder === false, "placeholder removal must become visible");
});

for (const args of [["--cleanup"], ["--from", "5"]]) {
  test(args.join(" ") + " protects a package whose only public version is the placeholder", (t) => {
    const r = fixture(t, { pending: true, placeholder: true }, { git: false }).run(...args);
    assert.notEqual(r.status, 0);
    assert(r.events.some((e) => e.op === "registry" && e.placeholder && !e.real), r.output);
    assert.deepEqual(writes(r.calls), []);
  });
}

for (const stageError of ["forbidden", "invalid"]) {
  test("stage lookup failure stops a new throwaway (" + stageError + ")", (t) => {
    const r = fixture(t, { pending: true, stageError }).run();
    assert.notEqual(r.status, 0);
    assert(r.calls.includes("stage list"), r.output);
    assert.deepEqual(writes(r.calls), []);
  });
}

test("a failed cleanup stage lookup leaves the placeholder alone", (t) => {
  const r = fixture(t, { real: true, placeholder: true, pending: true, stageError: "forbidden" }, { git: false }).run("--cleanup");
  assert.notEqual(r.status, 0);
  assert(r.calls.includes("stage list"), r.output);
  assert.deepEqual(writes(r.calls), []);
});

for (const manifestVersion of ["1.2.4", "2.0.0-beta.1"]) {
  test("cleanup uses the published release after the local version advances to " + manifestVersion, (t) => {
    const r = fixture(t, { real: true, pending: true, placeholder: true }, { git: false, manifestVersion }).run("--cleanup");
    assert.equal(r.status, 0, r.output);
    assert.deepEqual(writes(r.calls), ["reject", "unpublish"]);
  });
}

test("cleanup preserves stages for other packages, versions, and statuses", (t) => {
  const stage = { packageName: name, version: "0.0.0-bootstrap", status: "staged" };
  const otherStages = [
    { ...stage, id: "other-package", packageName: "@example/other" },
    { ...stage, id: "other-version", version: "2.0.0" },
    { ...stage, id: "already-rejected", status: "rejected" },
  ];
  const r = fixture(t, { real: true, placeholder: true, otherStages }, { git: false }).run("--cleanup");
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(writes(r.calls), ["unpublish"]);
});

test("a signed-out dry run previews the throwaway without logging in or querying private stages", (t) => {
  const r = fixture(t, { authError: "ENEEDAUTH" }).run("--dry-run");
  assert.equal(r.status, 0, r.output);
  assert(r.calls.includes("stage preview"));
  assert(!r.calls.includes("login") && !r.calls.includes("stage list"));
  assert.deepEqual(writes(r.calls), []);
});

test("an interactive release logs in once and confirms the new session", (t) => {
  const r = fixture(t, { authError: "E401" }).run();
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.calls.filter((op) => op === "whoami" || op === "login"), ["whoami", "login", "whoami"]);
  assert.deepEqual(writes(r.calls), ["stage publish", "trust", "CI publish"]);
});

for (const args of [[], ["--dry-run"]]) {
  test("a whoami transport error stops the " + (args.length ? "dry run" : "release") + " without requesting credentials", (t) => {
    const r = fixture(t, { authError: "ENETUNREACH" }).run(...args);
    assert.notEqual(r.status, 0);
    assert(r.calls.includes("whoami") && !r.calls.includes("login"), r.output);
    assert.deepEqual(writes(r.calls), []);
  });
}
