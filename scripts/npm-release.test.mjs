import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { verifyNpmRelease } from "./verify-npm-release.mjs";

const manifest = { name: "@fixture/pi-test", version: "1.2.3" };
const dir = mkdtempSync(join(tmpdir(), "npm-release-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, "package"));
writeFileSync(join(dir, "package/package.json"), JSON.stringify(manifest));
const archive = join(dir, "release.tgz");
execFileSync("tar", ["-czf", archive, "-C", dir, "package"]);
const integrity = "sha512-" + createHash("sha512").update(readFileSync(archive)).digest("base64");
const packument = (hash, trusted = false) => ({ name: manifest.name, versions: {
  [manifest.version]: { ...manifest,
    ...(trusted && { _npmUser: { trustedPublisher: { id: "github" } } }),
    dist: { integrity: hash, ...(trusted && { attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } }) },
  },
} });

// Match the public registry response format, keeping the release workflow tests offline.
function registry(t, ...responses) {
  return t.mock.method(globalThis, "fetch", async () => {
    assert.ok(responses.length, "unexpected extra registry lookup");
    const next = responses.shift();
    return typeof next === "number" ? new Response("", { status: next }) : Response.json(next);
  });
}

test("a matching prior publication is safe to resume without publishing again", async (t) => {
  registry(t, packument(integrity));
  assert.equal(await verifyNpmRelease(archive, manifest), true);
});

test("only a missing package or version makes the release eligible for publishing", async (t) => {
  registry(t, 404, { name: manifest.name, versions: {} }, 503, 403);
  assert.equal(await verifyNpmRelease(archive, manifest), false);
  assert.equal(await verifyNpmRelease(archive, manifest), false);
  await assert.rejects(verifyNpmRelease(archive, manifest), /503/);
  await assert.rejects(verifyNpmRelease(archive, manifest), /403/);
});

test("a different or missing registry digest fails even when the version exists", async (t) => {
  registry(t, packument("sha512-other"), packument(undefined));
  await assert.rejects(verifyNpmRelease(archive, manifest), /differs from the tested tarball/);
  await assert.rejects(verifyNpmRelease(archive, manifest), /differs from the tested tarball/);
});

test("waits for the published version and its trusted provenance before completing the release", async (t) => {
  const lookup = registry(t, 404, { name: manifest.name, versions: {} }, packument(integrity), packument(integrity, true), 404, 404);
  assert.equal(await verifyNpmRelease(archive, manifest, { wait: true, attempts: 4, intervalMs: 0 }), true);
  await assert.rejects(verifyNpmRelease(archive, manifest, { wait: true, attempts: 2, intervalMs: 0 }), /after 2 checks/);
  assert.equal(lookup.mock.callCount(), 6);
});

test("matching manual uploads skip the upload and cannot complete the GitHub release", async (t) => {
  const manual = packument(integrity);
  const wrongPublisher = packument(integrity, true);
  wrongPublisher.versions[manifest.version]._npmUser.trustedPublisher.id = "gitlab";
  const wrongAttestation = packument(integrity, true);
  wrongAttestation.versions[manifest.version].dist.attestations.provenance.predicateType = "different";
  registry(t, manual, manual, wrongPublisher, wrongAttestation);
  assert.equal(await verifyNpmRelease(archive, manifest), true);
  await assert.rejects(verifyNpmRelease(archive, manifest, { wait: true, attempts: 3, intervalMs: 0 }),
    /matches the tested tarball.*GitHub trusted publisher and SLSA v1 provenance after 3 checks/);
});

test("a tarball with the wrong package or version fails before any lookup or publish", async (t) => {
  const lookup = registry(t);
  for (const wrong of [{ ...manifest, name: "other" }, { ...manifest, version: "2.0.0" }]) {
    await assert.rejects(verifyNpmRelease(archive, wrong), /in the CI tarball/);
  }
  assert.equal(lookup.mock.callCount(), 0);
});
