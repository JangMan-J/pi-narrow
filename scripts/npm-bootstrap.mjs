import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { hasGithubProvenance, npmRegistry, provenanceType, readPackage } from "./npm-registry.mjs";

const bootstrap = "0.0.0-bootstrap";
const placeholder = "0.0.0-stage";
const workflow = "publish.yml";
const stableVersion = /^\d+\.\d+\.\d+(?:\+[0-9A-Za-z.-]+)?$/;
const usage = "npm run bootstrap:npm -- [--dry-run] [--with-cleanup | --cleanup] [--from <1-5>]";

function parseOptions(args) {
  const { values } = parseArgs({ args, options: {
    "dry-run": { type: "boolean" }, "with-cleanup": { type: "boolean" },
    cleanup: { type: "boolean" }, from: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.from !== undefined && !/^[1-5]$/.test(values.from)) throw new Error("--from takes a step number from 1 to 5");
  const from = Number(values.from ?? (values.cleanup ? 4 : 1));
  if (values.cleanup && (values["with-cleanup"] || from < 4)) throw new Error("Usage: " + usage);
  return { from, dryRun: values["dry-run"], cleanup: values["with-cleanup"] || from >= 4, help: values.help };
}

function command(program, args, { capture = false, allowFailure = false, cwd } = {}) {
  const result = spawnSync(program, args, {
    cwd, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    if (result.stderr) process.stderr.write(result.stderr);
    throw new Error([program, ...args].join(" ") + " failed" + (result.signal ? " (" + result.signal + ")" : ""));
  }
  return result;
}

const output = (program, args) => command(program, args, { capture: true }).stdout.trim();
const note = (message) => console.log("    " + message);
const heading = (message) => console.log("\n==> " + message);

function authenticate(dryRun) {
  const npmVersion = output("npm", ["--version"]);
  const [major, minor] = npmVersion.split(".").map(Number);
  if (!(major > 11 || (major === 11 && minor >= 15))) throw new Error("Staged publishing requires npm 11.15.0 or later");
  if (!dryRun && !process.stdin.isTTY) throw new Error("Run this in an interactive terminal for npm approvals");
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && process.platform !== "darwin") {
    process.env.npm_config_browser = "false";
  }
  const identity = command("npm", ["whoami"], { capture: true, allowFailure: true });
  if (identity.status === 0) return identity.stdout.trim();
  if (!/\b(?:E401|ENEEDAUTH)\b/.test(identity.stderr + identity.stdout)) {
    throw new Error("npm whoami failed: " + identity.stderr.trim());
  }
  if (dryRun) {
    note("Signed out of npm. The dry run will skip private stage lookups.");
    return null;
  }
  note("Sign in to npm using the browser link. This command will continue after approval.");
  command("npm", ["login", "--auth-type=web"]);
  return output("npm", ["whoami"]);
}

function githubRepo(url) {
  const match = /^(?:git\+)?(?:https:\/\/|ssh:\/\/git@|git@)github\.com[:/]([^/]+\/[^/]+?)\/?$/.exec(url);
  if (!match) throw new Error("Expected a GitHub repository URL, got " + url);
  return match[1].replace(/\.git$/, "");
}

function checkCheckout(manifest) {
  command("gh", ["auth", "status"], { capture: true });
  const repo = githubRepo(output("git", ["config", "--get", "remote.origin.url"]));
  const manifestRepo = githubRepo(manifest.repository?.url ?? manifest.repository);
  if (manifestRepo !== repo) throw new Error("package.json repository does not match origin " + repo);
  const visibility = output("gh", ["repo", "view", repo, "--json", "visibility", "-q", ".visibility"]);
  if (visibility !== "PUBLIC") throw new Error("npm provenance requires a public GitHub repository. " + repo + " reports " + visibility);
  const yaml = readFileSync(".github/workflows/" + workflow, "utf8");
  const environment = /^\s*environment:[ \t]*([A-Za-z0-9_.-]+)[ \t]*$/m.exec(yaml)?.[1];
  if (output("git", ["status", "--porcelain"])) throw new Error("The working tree has uncommitted changes");
  const head = output("git", ["rev-parse", "HEAD"]);
  const branch = output("git", ["symbolic-ref", "--short", "HEAD"]);
  const tag = "v" + manifest.version;
  const tagRef = "refs/tags/" + tag;
  const refs = output("git", ["ls-remote", "origin", "refs/heads/" + branch, tagRef, tagRef + "^{}"]);
  const remote = new Map(refs.split("\n").map(line => line.split("\t").reverse()));
  if (remote.get("refs/heads/" + branch) !== head) throw new Error("HEAD is not pushed to origin/" + branch);
  const remoteTag = remote.get(tagRef + "^{}") ?? remote.get(tagRef);
  const localTag = command("git", ["rev-parse", "--verify", "--quiet", tagRef + "^{commit}"],
    { capture: true, allowFailure: true }).stdout.trim();
  if ((localTag && localTag !== head) || (remoteTag && remoteTag !== head)) {
    throw new Error("Tag " + tag + " already points to a different commit");
  }
  const ci = output("gh", ["run", "list", "--repo", repo, "--workflow", "ci.yml", "--branch", branch, "--commit", head,
    "--limit", "1", "--json", "status,conclusion", "-q", '.[0] | "\\(.status) \\(.conclusion)"']);
  if (ci !== "completed success") throw new Error("CI on " + branch + " at HEAD is not green (" + (ci || "no run found") + ")");
  return { repo, head, tag, remoteTag, localTag, environment };
}

function pendingStage(name) {
  // npm lists the maintainer's private stages even while the public package returns 404.
  const items = JSON.parse(output("npm", ["stage", "list", name, "--json"]));
  if (!Array.isArray(items) || items.some(item => !item?.packageName || !item.version || !item.status)) {
    throw new Error("Invalid npm stage list for " + name);
  }
  const matches = items.filter(item => item.packageName === name && item.version === bootstrap && item.status === "staged");
  if (matches.length === 0) return null;
  if (matches.length !== 1 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(matches[0].id)) {
    throw new Error("Cannot identify the staged " + name + "@" + bootstrap);
  }
  return matches[0].id;
}

function stagePackage(manifest, dryRun) {
  const scratch = mkdtempSync(join(tmpdir(), "npm-bootstrap-"));
  try {
    writeFileSync(join(scratch, "package.json"), JSON.stringify({
      name: manifest.name, version: bootstrap, license: "MIT", repository: manifest.repository,
      description: "Temporary package for configuring npm trusted publishing.",
    }));
    writeFileSync(join(scratch, "README.md"), "Temporary package for configuring npm trusted publishing.\n");
    const args = ["stage", "publish", "--tag", "bootstrap", "--access", "public"];
    if (dryRun) args.push("--dry-run");
    command("npm", args, { cwd: scratch });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function waitFor(description, check, attempts = 60, seconds = 10) {
  for (let i = 0; i < attempts; i++) {
    const value = await check();
    if (value) return value;
    if (i + 1 < attempts) await delay(seconds * 1000);
  }
  throw new Error("Timed out waiting for " + description);
}

function stableRelease(pkg) {
  if (!pkg) return null;
  const candidates = [pkg["dist-tags"]?.latest, ...Object.keys(pkg.versions)];
  return candidates.find(v => stableVersion.test(v) && Object.hasOwn(pkg.versions, v));
}

function requireRealRelease(pkg, name) {
  const stable = stableRelease(pkg);
  if (!stable) throw new Error("No stable release of " + name + " is public. Removing its bootstrap versions could delete the package.");
  return stable;
}

let step = 0;
let options;
function enter(number, title) {
  step = number;
  heading(number + "/5 " + title);
}
function act(program, args) {
  if (options.dryRun) note("[dry-run] " + [program, ...args].join(" "));
  else command(program, args);
}

function waitForProvenance(name, version) {
  note("Waiting for the public release and its GitHub provenance.");
  return waitFor(name + "@" + version + " with GitHub trusted publishing and SLSA provenance",
    async () => hasGithubProvenance((await readPackage(name))?.versions[version]));
}

async function firstPublish(manifest, checkout, initial, user) {
  const { name, version } = manifest;
  const { from, dryRun } = options;
  const { repo, head, tag, remoteTag, localTag, environment } = checkout;
  if (from <= 1) {
    enter(1, "Stage " + name + "@" + bootstrap);
    if (initial) note("Package already exists on npm.");
    else if (user && pendingStage(name)) note("npm already has this private stage. Continuing to the trust link.");
    else stagePackage(manifest, dryRun);
  }
  if (from <= 2) {
    enter(2, "Link " + repo + " to npm (" + workflow + ")");
    note("If you have already approved this link, resume with --from 3.");
    const args = ["trust", "github", name, "--file", workflow, "--repo", repo, "--allow-publish", "--yes"];
    if (environment) args.push("--env", environment);
    act("npm", args);
  }

  enter(3, "Publish " + name + "@" + version + " through GitHub Actions");
  if (!remoteTag) {
    if (!localTag) act("git", ["tag", "-a", tag, "-m", name + " " + version]);
    act("git", ["push", "origin", "refs/tags/" + tag]);
  }
  if (dryRun) return;
  const run = await waitFor(workflow + " for " + tag, () => output("gh", [
    "run", "list", "--repo", repo, "--workflow", workflow, "--branch", tag, "--commit", head,
    "--limit", "1", "--json", "databaseId", "-q", ".[0].databaseId",
  ]), 30, 5);
  note("https://github.com/" + repo + "/actions/runs/" + run);
  const watch = command("gh", ["run", "watch", run, "--repo", repo, "--exit-status"], { allowFailure: true });
  if (watch.status !== 0) throw new Error("Inspect the publish run with gh run view " + run + " --repo " + repo + " --log-failed");
  await waitForProvenance(name, version);
}

async function cleanup(name, user, simulatedPublish) {
  const { dryRun, from } = options;
  if (from <= 4) {
    enter(4, "Reject the staged " + bootstrap);
    if (!simulatedPublish) requireRealRelease(await readPackage(name), name);
    const id = user ? pendingStage(name) : null;
    if (id) {
      act("npm", ["stage", "reject", id]);
      if (!dryRun) await waitFor("npm to remove the pending stage", () => !pendingStage(name), 30, 5);
    } else if (dryRun && (!user || simulatedPublish)) note("[dry-run] npm stage reject <pending bootstrap stage ID, if present>");
    else note("No pending bootstrap stage.");
  }
  enter(5, "Remove the " + placeholder + " placeholder");
  const pkg = await readPackage(name);
  if (!simulatedPublish) requireRealRelease(pkg, name);
  if (simulatedPublish || Object.hasOwn(pkg.versions, placeholder)) {
    act("npm", ["unpublish", name + "@" + placeholder, "--registry=" + npmRegistry]);
    if (!dryRun) await waitFor("the public registry to confirm removal of " + placeholder, async () => {
      const current = await readPackage(name);
      return stableRelease(current) && !Object.hasOwn(current.versions, placeholder);
    }, 30, 5);
  } else note("The public registry has no bootstrap placeholder.");
}

async function main() {
  options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
    console.log("By default, stage the package, link GitHub and publish the first version.");
    console.log("--with-cleanup also removes both bootstrap versions under the same npm login.");
    console.log("--cleanup runs only those removals after a stable release is public.");
    console.log("--from 3 resumes after approving the publisher link. --dry-run previews the selected steps.");
    return;
  }
  process.chdir(fileURLToPath(new URL("../", import.meta.url)));
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  const { name, version } = manifest;
  if (!name || name === "pi-package-template") throw new Error("Set the package name with npm run init-package first");
  // Query and change the same public registry even when the user's npmrc sets a mirror.
  process.env.npm_config_registry = npmRegistry;
  if (name.startsWith("@")) process.env["npm_config_" + name.split("/")[0] + ":registry"] = npmRegistry;
  heading("Checking " + name + " on npm");
  const pkg = await readPackage(name);
  const wantsRelease = options.from <= 3;
  const alreadyPublished = !!pkg && Object.hasOwn(pkg.versions, version);
  const publishing = wantsRelease && !alreadyPublished;
  if (publishing && manifest.private) throw new Error("package.json marks this package as private");
  if (publishing && !stableVersion.test(version)) throw new Error("Set the first stable release version in package.json");
  if (wantsRelease && alreadyPublished) {
    if (!hasGithubProvenance(pkg.versions[version])) {
      if (options.from !== 3 || options.dryRun) {
        throw new Error(name + "@" + version + " is public without GitHub provenance. If CI just published it, use --from 3 to wait.");
      }
      enter(3, "Verify the existing release");
      await waitForProvenance(name, version);
    }
    note(name + "@" + version + " is already published with GitHub provenance.");
  }
  if (!wantsRelease) requireRealRelease(pkg, name);
  const checkout = publishing ? checkCheckout(manifest) : null;
  const needsNpm = (publishing && options.from <= 2) || options.cleanup;
  const user = needsNpm ? authenticate(options.dryRun) : null;
  if (user) note("npm user: " + user);
  if (publishing) await firstPublish(manifest, checkout, pkg, user);
  if (options.cleanup) await cleanup(name, user, publishing && options.dryRun);
  if (options.dryRun) return heading("Dry run complete. Nothing was changed.");
  if (wantsRelease) note("Verified " + name + "@" + version + " with GitHub trusted publishing and " + provenanceType);
  if (options.cleanup) heading("Cleanup complete.");
  else note("Optional cleanup: npm run bootstrap:npm -- --cleanup");
  note("For the next release: npm version patch && git push --follow-tags");
}

try {
  await main();
} catch (error) {
  console.error("error: " + error.message);
  if (step && !options?.dryRun) {
    console.error("Resume with: npm run bootstrap:npm -- --from " + step + (options.cleanup && step <= 3 ? " --with-cleanup" : ""));
    if (step === 2) console.error("If npm already created the trust link, resume from step 3.");
  }
  process.exitCode = options ? 1 : 2;
}
