import assert from "node:assert/strict"
import path from "node:path"
import os from "node:os"
import test, { after } from "node:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const projectDir = mkdtempSync(path.join(os.tmpdir(), "glean-https-compose-"))
writeFileSync(path.join(projectDir, ".env"), "")
after(() => {
  assert.equal(path.dirname(projectDir), path.resolve(os.tmpdir()))
  assert.ok(path.basename(projectDir).startsWith("glean-https-compose-"))
  rmSync(projectDir, { recursive: true, force: true })
})

function composeConfig({ https = true, domain = "note.example.com" } = {}) {
  const args = [
    "--project-directory", projectDir, "--project-name", "glean-https-test",
    "--env-file", path.join(projectDir, ".env"),
    "-f", path.join(rootDir, "installer/docker/docker-compose.yml"),
  ]
  if (https) args.push("-f", path.join(rootDir, "installer/docker/docker-compose.https.yml"))
  args.push("config", "--format", "json")
  const env = {
    ...process.env, COMPOSE_FILE: "", COMPOSE_PROFILES: "",
    GLEAN_DOMAIN: domain, GLEAN_PORT: "43210", GLEAN_IMAGE_TAG: "v1.5.1",
    PUBLIC_WEB_ORIGIN: "http://old.example.com", FILE_PUBLIC_ORIGIN: "",
  }
  const binary = process.env.GLEAN_TEST_COMPOSE_BIN || "docker"
  return spawnSync(binary, process.env.GLEAN_TEST_COMPOSE_BIN ? args : ["compose", ...args], {
    encoding: "utf8", env,
  })
}

function readConfig(options) {
  const result = composeConfig(options)
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test("HTTPS merge removes host HTTP access and sets the HTTPS public origin", () => {
  const config = readConfig()
  const app = config.services["glean"]
  assert.equal(app.ports?.length || 0, 0)
  assert.equal(app.environment.PUBLIC_WEB_ORIGIN, "https://note.example.com")
  assert.equal(app.environment.PORT, "3001")
  assert.equal(app.volumes.find((volume) => volume.target === "/app/data").source, "glean-data")
  assert.match(app.healthcheck.test.at(-1), /http:\/\/127\.0\.0\.1:/)

  const caddy = config.services.caddy
  assert.deepEqual(caddy.ports.map(({ target, published, protocol }) => [target, published, protocol]), [
    [80, "80", "tcp"], [443, "443", "tcp"], [443, "443", "udp"],
  ])
  assert.equal(caddy.environment.GLEAN_DOMAIN, "note.example.com")
  assert.equal(caddy.volumes.find((volume) => volume.target === "/etc/caddy/Caddyfile").read_only, true)
  assert.equal(caddy.volumes.find((volume) => volume.target === "/data").type, "volume")
  assert.equal(caddy.volumes.find((volume) => volume.target === "/config").type, "volume")
  assert.deepEqual(Object.keys(caddy.networks), ["glean-network"])
  assert.equal(caddy.volumes.some((volume) => volume.target === "/var/run/docker.sock"), false)
})

test("HTTPS merge keeps single-container self-update posture and data volume", () => {
  const base = readConfig({ https: false })
  const config = readConfig()
  assert.deepEqual(config.volumes["glean-data"], base.volumes["glean-data"])
  assert.deepEqual(config.services["glean"].volumes, base.services["glean"].volumes)
  // v1.0.10+ 单容器自更新：无 updater 服务，docker.sock 与 updater state 卷挂到主服务
  assert.equal(config.services["glean-updater"], undefined)
  assert.deepEqual(config.networks["glean-update-internal"], undefined)
  const app = config.services["glean"]
  assert.equal(app.volumes.some((volume) => volume.target === "/var/run/docker.sock"), true)
  assert.equal(app.volumes.some((volume) => volume.target === "/var/lib/glean-updater" && volume.type === "volume"), true)
  assert.equal(app.environment.GLEAN_DEPLOYMENT_TYPE, "docker-self-update")
})

test("HTTPS refuses an empty domain before starting any containers", () => {
  const result = composeConfig({ domain: "" })
  assert.ifError(result.error)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /GLEAN_DOMAIN/)
})

test("base HTTP deployment still works without a domain or Caddy", () => {
  const config = readConfig({ https: false, domain: "" })
  assert.equal(config.services.caddy, undefined)
  assert.equal(config.services["glean"].ports[0].published, "43210")
})
