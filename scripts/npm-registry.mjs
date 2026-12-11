export const npmRegistry = "https://registry.npmjs.org/";
export const provenanceType = "https://slsa.dev/provenance/v1";

export function hasGithubProvenance(release) {
  return release?._npmUser?.trustedPublisher?.id === "github"
    && release.dist?.attestations?.provenance?.predicateType === provenanceType;
}

// Full public metadata includes the publisher, attestations and tarball integrity.
export async function readPackage(name) {
  const url = new URL(encodeURIComponent(name).replace(/^%40/, "@"), npmRegistry);
  url.searchParams.set("t", String(Date.now()));
  let response;
  try {
    response = await fetch(url, {
      headers: { accept: "application/json", "cache-control": "no-cache" },
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new Error("Cannot reach the npm registry for " + name + ": " + (error.cause?.message ?? error.message));
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("npm registry returned HTTP " + response.status + " for " + name);
  const pkg = await response.json();
  if (pkg?.name !== name || !pkg.versions || typeof pkg.versions !== "object" || Array.isArray(pkg.versions)) {
    throw new Error("Invalid npm registry metadata for " + name);
  }
  return pkg;
}
