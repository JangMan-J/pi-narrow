#!/usr/bin/env node
// Install the release archive before supplying the same peer modules that the fork supplies.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const readManifest = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

async function verifyConsumer(name) {
  const installed = realpathSync(join(process.cwd(), "node_modules", name));
  const manifest = readManifest(installed);
  const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
  const { errors, extensions } = await discoverAndLoadExtensions([installed], process.cwd());
  assert.deepEqual(errors, [], "Pi failed to load the installed extension: " + JSON.stringify(errors));
  const entries = manifest.pi.extensions.map((entry) => resolve(installed, entry));
  assert.deepEqual(extensions.map((ext) => ext.resolvedPath), entries);
  assert(extensions.some((ext) => ext.tools.has("recall")), "Pi did not register the recall tool");
  for (const command of ["narrow", "window"]) {
    assert(extensions.some((ext) => ext.commands.has(command)), "Pi did not register /" + command);
  }

  for (const specifier of [name, name + "/engine", name + "/durable"]) {
    const path = realpathSync(fileURLToPath(import.meta.resolve(specifier)));
    assert(path.startsWith(installed + sep) && path.endsWith(".js"),
      "Expected installed JavaScript for " + specifier + ", got " + path);
  }
  const stock = await import(name);
  const engine = await import(name + "/engine");
  const durable = await import(name + "/durable");
  assert.equal(typeof stock.default, "function");
  assert.equal(engine.parseTokenCount("1k"), 1000);
  const prompt = readFileSync(join(installed, "synthesis.md"), "utf8");
  assert.match(prompt, /Return only the handoff/);
  assert.equal(engine.synthesisPrompt(), prompt);
  assert.equal(readFileSync(join(process.env.PI_CODING_AGENT_DIR, "narrow", "synthesis.md"), "utf8"), prompt);
  assert.equal(typeof durable.narrowDurable, "function");
  console.log(name + "@" + manifest.version + " passed: recall, /narrow, /window, and all three JavaScript exports.");
}

function smokePack(prepacked) {
  const root = resolve(dirname(script), "..");
  const scratch = mkdtempSync(join(tmpdir(), "pi-narrow-pack-"));
  try {
    const home = join(scratch, "home");
    mkdirSync(home);
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
      PI_OFFLINE: "1",
      npm_config_cache: join(scratch, "npm-cache"),
      npm_config_update_notifier: "false",
    };
    const npm = (args, cwd) => execFileSync("npm", args, {
      cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    });
    const tarball = prepacked ? resolve(prepacked) : join(scratch, JSON.parse(
      npm(["pack", "--json", "--foreground-scripts=false", "--pack-destination", scratch], root),
    )[0].filename);
    writeFileSync(join(scratch, "package.json"), JSON.stringify({ name: "pi-narrow-consumer", private: true, type: "module" }));
    npm(["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tarball], scratch);

    const name = readManifest(root).name;
    const modules = join(scratch, "node_modules");
    const installed = join(modules, name);
    for (const peer of Object.keys(readManifest(installed).peerDependencies)) {
      const target = join(modules, peer);
      mkdirSync(dirname(target), { recursive: true });
      symlinkSync(realpathSync(join(root, "node_modules", peer)), target, "dir");
    }

    // Node resolves bare imports relative to this copy inside the installed consumer.
    const verifier = join(scratch, "verify-consumer.mjs");
    copyFileSync(script, verifier);
    execFileSync(process.execPath, [verifier, "--verify-installed", name], { cwd: scratch, env, stdio: "inherit" });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--verify-installed") {
  await verifyConsumer(process.argv[3]);
} else {
  assert(process.argv.length <= 3, "Usage: node scripts/smoke-pack.mjs [tarball.tgz]");
  smokePack(process.argv[2]);
}
