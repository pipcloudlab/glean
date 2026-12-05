import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const coreDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(coreDir, "glean-plugin-cli", "bin", "glean-plugin.mjs");
const pluginsDir = path.join(coreDir, "plugins");

function runCli(pluginDir: string, ...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: pluginDir,
    encoding: "utf8",
    timeout: 30_000,
  });
}

for (const pluginId of ["floating-dock", "alternative-launcher"]) {
  test(`CLI accepts uiComponents as a declarative contribution: ${pluginId}`, () => {
    const result = runCli(path.join(pluginsDir, pluginId), "doctor");
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /doctor ok \(\d+ declarative contributions\)/);
  });
}

test("CLI still rejects a declarative plugin without any static contribution", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "glean-cli-empty-contribution-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const source = JSON.parse(fs.readFileSync(path.join(pluginsDir, "floating-dock", "manifest.json"), "utf8"));
  source.id = "gleanlab.empty-contribution";
  source.contributes = {};
  fs.writeFileSync(path.join(tempDir, "manifest.json"), JSON.stringify(source, null, 2));

  const result = runCli(tempDir, "validate");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /declarative plugin requires a static contribution/);
});
