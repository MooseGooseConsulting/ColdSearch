import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const searxngDir = path.join(repoRoot, "docker", "searxng");

const EXPECTED_NAME = "searxng-settings";
const EXPECTED_NAMESPACE = "searxng";

function renderKustomize(dir) {
  return spawnSync("kubectl", ["kustomize", dir], { encoding: "utf8" });
}

function requireKubectl(t) {
  const probe = spawnSync("kubectl", ["version", "--client"], { encoding: "utf8" });
  if (probe.error && probe.error.code === "ENOENT") {
    t.skip("kubectl not available; kustomize render check skipped");
    return false;
  }
  return true;
}

// Build a Kustomization whose only job is to assert — via JSON6902 `test`
// operations (exact equality, evaluated by kustomize itself) — that the
// generated resource has exactly the expected fields. This keeps the
// assertions structural without adding a YAML parser or any other
// test-only dependency, and without contacting a cluster/API: it uses
// the same `kubectl kustomize` the previous regex checks used, and the
// test still skips when kubectl is absent (ubuntu-latest CI provides it).
function testPatchKustomization({ resources, target, ops }) {
  const lines = [
    "apiVersion: kustomize.config.k8s.io/v1beta1",
    "kind: Kustomization",
    "resources:",
    ...resources.map((resource) => `- ${resource}`),
    "patches:",
    "- patch: |-",
  ];
  for (const op of ops) {
    lines.push(
      "    - op: test",
      `      path: ${op.path}`,
      `      value: ${JSON.stringify(op.value)}`
    );
  }
  lines.push("  target:");
  for (const [key, value] of target) {
    lines.push(`    ${key}: ${value}`);
  }
  lines.push("");
  return lines.join("\n");
}

function makeTempBase(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coldsearch-searxng-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const base = path.join(tmp, "base");
  fs.mkdirSync(base);
  fs.copyFileSync(
    path.join(searxngDir, "kustomization.yaml"),
    path.join(base, "kustomization.yaml")
  );
  fs.copyFileSync(path.join(searxngDir, "settings.yml"), path.join(base, "settings.yml"));
  return { tmp, base };
}

// Render a temp copy of the committed kustomization through an overlay
// whose JSON6902 test operations require the exact ConfigMap name,
// namespace, and settings.yml payload. A mismatch fails the kustomize
// build (non-zero exit), so a passing render is the structural assertion.
function assertRenderedConfigMap(t, tmp, expectedSettings) {
  const overlay = path.join(tmp, "overlay");
  fs.mkdirSync(overlay, { recursive: true });
  fs.writeFileSync(
    path.join(overlay, "kustomization.yaml"),
    testPatchKustomization({
      resources: ["../base"],
      target: [
        ["group", '""'],
        ["version", "v1"],
        ["kind", "ConfigMap"],
        ["name", EXPECTED_NAME],
        ["namespace", EXPECTED_NAMESPACE],
      ],
      ops: [
        { path: "/metadata/name", value: EXPECTED_NAME },
        { path: "/metadata/namespace", value: EXPECTED_NAMESPACE },
        { path: "/data/settings.yml", value: expectedSettings },
      ],
    })
  );
  const rendered = renderKustomize(overlay);
  assert.equal(rendered.status, 0, rendered.stderr);

  // Patches run before name-suffix hashing, so passing test ops above
  // cannot by themselves prove disableNameSuffixHash kept the final name
  // stable. Re-render the rendered document through a second pass to
  // assert the final name/namespace structurally. The target deliberately
  // omits name/namespace: a named target would not match a hashed name
  // and the patch would be silently skipped, hiding that failure.
  const finalCheck = path.join(tmp, "final-check");
  fs.mkdirSync(finalCheck, { recursive: true });
  fs.writeFileSync(path.join(finalCheck, "rendered.yaml"), rendered.stdout);
  fs.writeFileSync(
    path.join(finalCheck, "kustomization.yaml"),
    testPatchKustomization({
      resources: ["rendered.yaml"],
      target: [
        ["group", '""'],
        ["version", "v1"],
        ["kind", "ConfigMap"],
      ],
      ops: [
        { path: "/metadata/name", value: EXPECTED_NAME },
        { path: "/metadata/namespace", value: EXPECTED_NAMESPACE },
      ],
    })
  );
  const finalRendered = renderKustomize(finalCheck);
  assert.equal(finalRendered.status, 0, finalRendered.stderr);
}

test("kustomize builds ConfigMap/searxng-settings from settings.yml", (t) => {
  if (!requireKubectl(t)) return;

  const { tmp } = makeTempBase(t);
  const expectedSettings = fs.readFileSync(
    path.join(searxngDir, "settings.yml"),
    "utf8"
  );
  assertRenderedConfigMap(t, tmp, expectedSettings);
});

test("settings.yml edits flow through to the rendered ConfigMap", (t) => {
  if (!requireKubectl(t)) return;

  const { tmp, base } = makeTempBase(t);
  const settingsPath = path.join(base, "settings.yml");

  // Before: the rendered payload is exactly the committed settings.yml.
  assertRenderedConfigMap(t, tmp, fs.readFileSync(settingsPath, "utf8"));

  // After: editing only the temp copy changes the rendered payload to
  // exactly the edited file, with no other step.
  fs.appendFileSync(settingsPath, "\n# single-source-marker\n");
  assertRenderedConfigMap(t, tmp, fs.readFileSync(settingsPath, "utf8"));
});
