// Match the archive before publishing. In wait mode also verify the GitHub publisher and provenance.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { hasGithubProvenance, readPackage } from "./npm-registry.mjs";

export async function verifyNpmRelease(tarball, manifest, { wait = false, attempts = 60, intervalMs = 10_000 } = {}) {
  const { name, version } = manifest;
  const packed = JSON.parse(execFileSync("tar", ["-xOzf", tarball, "package/package.json"], { encoding: "utf8" }));
  if (packed.name !== name || packed.version !== version) {
    throw new Error(`Expected ${name}@${version} in the CI tarball, found ${packed.name}@${packed.version}`);
  }
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(tarball)) hash.update(chunk);
  const integrity = "sha512-" + hash.digest("base64");

  let versionVisible = false;
  for (let i = 0; i < (wait ? attempts : 1); i++) {
    const packument = await readPackage(name);
    versionVisible = packument !== null && Object.hasOwn(packument.versions, version);
    if (versionVisible) {
      const release = packument.versions[version];
      if (release?.name !== name || release.version !== version || release.dist?.integrity !== integrity) {
        throw new Error(`The registry record for ${name}@${version} differs from the tested tarball (expected ${integrity}, found ${release?.dist?.integrity ?? "no integrity"}).`);
      }
      if (!wait || hasGithubProvenance(release)) return true;
    } else if (!wait) return false;
    if (i + 1 < attempts) await delay(intervalMs);
  }
  if (versionVisible) {
    throw new Error(`${name}@${version} matches the tested tarball, but npm has not reported a GitHub trusted publisher and SLSA v1 provenance after ${attempts} checks. If published manually, release a new version through the trusted workflow.`);
  }
  throw new Error(`${name}@${version} has not appeared on npm after ${attempts} checks. Rerun the publish job to resume.`);
}

if (import.meta.main) {
  const [tarball, flag] = process.argv.slice(2);
  if (!tarball || process.argv.length > 4 || (flag !== undefined && flag !== "--wait")) {
    throw new Error("Usage: node scripts/verify-npm-release.mjs <tarball.tgz> [--wait]");
  }
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  console.log(await verifyNpmRelease(tarball, manifest, { wait: flag === "--wait" }));
}
