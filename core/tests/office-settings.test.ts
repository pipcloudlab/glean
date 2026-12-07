import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";

import { getDb, closeDb } from "../src/db/schema.js";
import officeRouter from "../src/routes/office.js";
import {
  getOnlyOfficeJwtSecret,
  getOnlyOfficePublicUrl,
  getOnlyOfficeServerUrl,
  readOfficeSettingsPublic,
} from "../src/services/officeDocuments.js";

const app = new Hono();
app.route("/api/office", officeRouter);

function request(method: string, userId: string, body?: unknown) {
  return app.request("/api/office/settings", {
    method,
    headers: { "X-User-Id": userId, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test.before(() => {
  process.env.JWT_SECRET = "office-settings-test-secret";
  delete process.env.ONLYOFFICE_URL;
  delete process.env.ONLYOFFICE_JWT_SECRET;
  delete process.env.GLEAN_PUBLIC_URL;
  const db = getDb();
  for (const [id, role] of [["office-admin", "admin"], ["office-user", "user"]] as const) {
    db.prepare("INSERT OR IGNORE INTO users(id,username,passwordHash,role) VALUES (?,?,?,?)").run(id, id, "unused", role);
  }
});

test.after(() => closeDb());

test("unconfigured office is disabled and only admin can read settings", async () => {
  assert.equal(readOfficeSettingsPublic().enabled, false);
  assert.equal(getOnlyOfficeServerUrl(), "");
  const forbidden = await request("GET", "office-user");
  assert.equal(forbidden.status, 403);
  const ok = await request("GET", "office-admin");
  assert.equal(ok.status, 200);
  const settings = await ok.json() as any;
  assert.equal(settings.enabled, false);
  assert.equal(settings.featureEnabled, false, "未配置的新环境不应在管理页显示总开关已开启");
});

test("environment variables act as fallback", () => {
  process.env.ONLYOFFICE_URL = "http://env.example/";
  process.env.ONLYOFFICE_JWT_SECRET = "env-secret";
  const pub = readOfficeSettingsPublic();
  assert.equal(pub.enabled, true);
  assert.equal(pub.serverUrl, "http://env.example");
  assert.equal(pub.serverUrlSource, "environment");
  assert.equal(pub.jwtSecretSource, "environment");
  assert.equal(getOnlyOfficeJwtSecret(), "env-secret");
});

test("non-admin cannot write and invalid urls are rejected", async () => {
  assert.equal((await request("PUT", "office-user", { serverUrl: "http://x.example" })).status, 403);
  assert.equal((await request("PUT", "office-admin", { serverUrl: "ftp://bad.example" })).status, 400);
  assert.equal((await request("PUT", "office-admin", { serverUrl: "not a url" })).status, 400);
});

test("admin write overrides env, secret is encrypted at rest", async () => {
  const res = await request("PUT", "office-admin", {
    serverUrl: "http://ui.example/",
    jwtSecret: "s3cret",
    publicUrl: "https://glean.example/",
  });
  assert.equal(res.status, 200);
  const pub = await res.json() as any;
  assert.equal(pub.serverUrl, "http://ui.example");
  assert.equal(pub.serverUrlSource, "settings");
  assert.equal(pub.jwtSecretSet, true);
  assert.equal(pub.jwtSecretSource, "settings");
  assert.equal(pub.publicUrl, "https://glean.example");
  assert.equal(getOnlyOfficeServerUrl(), "http://ui.example");
  assert.equal(getOnlyOfficeJwtSecret(), "s3cret");
  assert.equal(getOnlyOfficePublicUrl(), "https://glean.example");
  const raw = getDb().prepare("SELECT value FROM system_settings WHERE key = 'office:config'").get() as { value: string };
  assert.ok(!raw.value.includes("s3cret"), "secret must not be plaintext in db");
});

test("clearing ui url falls back to env and keeps secret; clearing secret falls back to env", async () => {
  let pub = await (await request("PUT", "office-admin", { serverUrl: "" })).json() as any;
  assert.equal(pub.serverUrl, "http://env.example");
  assert.equal(pub.serverUrlSource, "environment");
  assert.equal(getOnlyOfficeJwtSecret(), "s3cret");
  pub = await (await request("PUT", "office-admin", { jwtSecret: "" })).json() as any;
  assert.equal(pub.jwtSecretSource, "environment");
  assert.equal(getOnlyOfficeJwtSecret(), "env-secret");
});
