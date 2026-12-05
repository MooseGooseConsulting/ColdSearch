import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const searxngDir = path.join(repoRoot, "docker", "searxng");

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

test("kustomize builds ConfigMap/searxng-settings from settings.yml", (t) => {
  if (!requireKubectl(t)) return;

  const result = renderKustomize(searxngDir);
  assert.equal(result.status, 0, result.stderr);

  assert.match(result.stdout, /kind: ConfigMap/);
  // disableNameSuffixHash: the name stays stable, with no -<hash> suffix.
  assert.match(result.stdout, /name: searxng-settings$/m);
  assert.match(result.stdout, /namespace: searxng/);
  assert.match(result.stdout, /settings\.yml:/);
});

test("settings.yml edits flow through to the rendered ConfigMap", async (t) => {
  if (!requireKubectl(t)) return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coldsearch-searxng-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  fs.copyFileSync(
    path.join(searxngDir, "kustomization.yaml"),
    path.join(tmp, "kustomization.yaml")
  );
  fs.copyFileSync(path.join(searxngDir, "settings.yml"), path.join(tmp, "settings.yml"));

  const before = renderKustomize(tmp);
  assert.equal(before.status, 0, before.stderr);
  assert.doesNotMatch(before.stdout, /single-source-marker/);

  fs.appendFileSync(path.join(tmp, "settings.yml"), "\n# single-source-marker\n");
  const after = renderKustomize(tmp);
  assert.equal(after.status, 0, after.stderr);
  assert.match(
    after.stdout,
    /single-source-marker/,
    "editing settings.yml must change the rendered ConfigMap with no other step"
  );
});
