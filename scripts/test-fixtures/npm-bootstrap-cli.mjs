// Shared, file-backed state for the npm CLI, GitHub CLI and public registry fixtures.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const name = "@example/bootstrap-fixture";
export const version = "1.2.3";
export const placeholder = "0.0.0-stage";
const bootstrap = "0.0.0-bootstrap";
const stageId = "12345678-1234-4000-a000-123456789abc";

function state() {
  return JSON.parse(readFileSync(process.env.FIXTURE_STATE, "utf8"));
}
function save(value) {
  writeFileSync(process.env.FIXTURE_STATE, JSON.stringify(value));
}
function record(op, details = {}) {
  appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ op, ...details }) + "\n");
}

export async function registryFetch(input) {
  const url = new URL(input instanceof Request ? input.url : input);
  assert.equal(url.origin, "https://registry.npmjs.org");
  assert.equal(decodeURIComponent(url.pathname.slice(1)), name);
  const s = state();
  if (s.removing && s.registryLag-- <= 0) s.placeholder = false;
  const provenance = s.real && !(s.provenanceLag > 0);
  if (s.real && s.provenanceLag > 0) s.provenanceLag--;
  save(s);
  record("registry", { real: s.real, placeholder: s.placeholder, provenance });
  if (!s.real && !s.placeholder) return Response.json({ error: "Not found" }, { status: 404 });
  const versions = {};
  if (s.placeholder) versions[placeholder] = { name, version: placeholder };
  if (s.real) {
    versions[version] = {
      name, version,
      _npmUser: { trustedPublisher: { id: "github" } },
      dist: provenance ? { attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } } : {},
    };
  }
  return Response.json({ name, versions, "dist-tags": { latest: s.real ? version : placeholder } });
}

function npm(args) {
  const s = state();
  if (args[0] === "--version") return console.log("11.21.3");
  if (args[0] === "whoami") {
    record("whoami");
    if (s.authError) {
      console.error("npm error code " + s.authError);
      process.exitCode = 1;
      return;
    }
    return console.log("example-maintainer");
  }
  if (args[0] === "login") {
    assert(process.stdin.isTTY && args.includes("--auth-type=web"));
    assert(["E401", "ENEEDAUTH"].includes(s.authError));
    record("login");
    delete s.authError;
    save(s);
    return;
  }
  if (args[0] === "stage" && args[1] === "list") {
    assert(args.includes(name) && args.includes("--json"));
    if (s.rejecting && s.stageLag-- <= 0) s.pending = false;
    save(s);
    record("stage list", { pending: s.pending });
    if (s.stageError === "forbidden") {
      console.error("npm error E403 permission denied");
      process.exitCode = 1;
      return;
    }
    if (s.stageError === "invalid") return console.log("invalid stage response");
    const stages = s.pending ? [{ id: stageId, packageName: name, version: bootstrap, status: "staged" }] : [];
    return console.log(JSON.stringify([...(s.otherStages ?? []), ...stages]));
  }
  if (args[0] === "stage" && args[1] === "publish") {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, bootstrap);
    if (args.includes("--dry-run")) return record("stage preview");
    record("stage publish");
    assert.equal(s.pending, false, "duplicate throwaway");
    s.pending = true;
    save(s);
    return console.log("Request accepted");
  }
  if (args[0] === "trust" && args[1] === "github") {
    assert(process.stdin.isTTY);
    assert(args.includes(name) && args.includes("example/fixture") && args.includes("--allow-publish"));
    record("trust");
    return;
  }
  if (args[0] === "stage" && args[1] === "reject") {
    record("reject");
    assert(process.stdin.isTTY);
    assert(args.includes(stageId));
    assert(s.real && s.pending);
    s.rejecting = true;
    save(s);
    return;
  }
  if (args[0] === "unpublish") {
    record("unpublish");
    assert(process.stdin.isTTY);
    assert(args.includes(name + "@" + placeholder));
    assert(s.real && s.placeholder);
    s.removing = true;
    save(s);
    return;
  }
  throw Error("Unexpected npm command " + JSON.stringify(args));
}

function gh(args) {
  if (args[0] === "auth" && args[1] === "status") return;
  if (args[0] === "repo" && args[1] === "view") {
    assert(args.includes("example/fixture") && args.includes("visibility"));
    record("repo visibility");
    const visibility = state().visibility ?? "PUBLIC";
    return console.log(args.includes("-q") || args.includes("--jq") ? visibility : JSON.stringify({ visibility }));
  }
  if (args[0] === "run" && args[1] === "list") {
    const workflow = args[args.indexOf("--workflow") + 1];
    assert(["ci.yml", "publish.yml"].includes(workflow));
    const ci = workflow === "ci.yml";
    const result = ci ? { status: "completed", conclusion: "success" } : { databaseId: 42 };
    return console.log(args.includes("-q") || args.includes("--jq") ? (ci ? "completed success" : "42") : JSON.stringify([result]));
  }
  if (args[0] === "run" && args[1] === "watch") {
    assert(args.includes("42"));
    record("CI publish");
    const s = state();
    s.real = true;
    s.placeholder = true;
    save(s);
    return;
  }
  throw Error("Unexpected gh command " + JSON.stringify(args));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , command, ...args] = process.argv;
  if (command === "npm") npm(args);
  else if (command === "gh") gh(args);
  else throw Error("Unexpected fixture command " + command);
}
