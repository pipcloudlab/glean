import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const databaseDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "glean-extension-rc1-test-"));
process.env.NODE_ENV = "test";
process.env.DB_PATH = path.join(databaseDirectory, "extension-rc1.test.db");

function signDocument(document: Record<string, unknown>, privateKey: crypto.KeyObject, canonicalJson: (value: unknown) => string) {
  const signature = crypto.sign(null, Buffer.from(canonicalJson(document)), privateKey).toString("base64");
  return { ...document, signature };
}

test("RC1 sandbox hides executable host globals and constructor escape paths", async () => {
  const [{ SandboxRunner }, { ExecutionLogTail }] = await Promise.all([
    import("../src/plugins/sandboxRunner"),
    import("../src/plugins/logs"),
  ]);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "glean-rc1-sandbox-"));
  const manifest = {
    id: "rc1.escape", publisher: "rc1", name: "Escape", description: "RC1", version: "1.0.0", apiVersion: 2 as const,
    engines: { glean: ">=1.5.0 <2.0.0" }, runtime: "sandbox-js" as const, main: "index.js", categories: ["productivity"],
    repository: "https://github.com/example/escape", license: "MIT", permissions: [],
    actions: [{ id: "probe", name: "Probe" }],
  };
  fs.writeFileSync(path.join(directory, "index.js"), `globalThis.__gleanPluginModule={actions:{probe:async()=>({success:true,data:[typeof process,typeof require,typeof fetch,typeof Buffer,typeof WebSocket,typeof XMLHttpRequest,typeof module,typeof exports,typeof eval,typeof Function,typeof (()=>{}).constructor,typeof (async()=>{}).constructor]})}}`);
  const record = {
    id: manifest.id, name: manifest.name, version: manifest.version, apiVersion: 2 as const, runtime: "sandbox-js" as const,
    main: "index.js", source: "dev" as const, trustLevel: "developer" as const, status: "enabled" as const,
    checksum: "test", manifestJson: JSON.stringify(manifest), installedPath: directory, installedBy: null,
    installedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastError: null, previousVersion: null,
  };
  const runner = new SandboxRunner(record as any, async () => null);
  try {
    await runner.preflight();
    const result = await runner.execute({ executionId: "rc1-escape", pluginId: manifest.id, actionId: "probe", userId: "u", workspaceId: null }, {}, 2000, new ExecutionLogTail());
    assert.deepEqual(result, { success: true, data: Array(12).fill("undefined") });
  } finally {
    await runner.terminate();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("RC1 external.fetch blocks local, metadata, IPv6 and credential-confusion targets before I/O", async () => {
  const { secureExternalFetch } = await import("../src/plugins/secureExternalFetch");
  const options = {
    allowedHosts: ["127.0.0.1", "169.254.169.254", "[::1]", "[::ffff:127.0.0.1]"],
    timeoutMs: 500,
    maxRedirects: 2,
    maxResponseBytes: 1024,
  };
  const denied = [
    "https://127.0.0.1/",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
  ];
  for (const url of denied) {
    await assert.rejects(() => secureExternalFetch({ url }, options), (error: any) => error?.code === "EXTERNAL_FETCH_DENIED");
  }
  await assert.rejects(
    () => secureExternalFetch({ url: "https://user@127.0.0.1/" }, options),
    (error: any) => error?.code === "EXTERNAL_FETCH_INVALID_URL",
  );
  await assert.rejects(
    () => secureExternalFetch({ url: "https://127.0.0.1/#secret" }, options),
    (error: any) => error?.code === "EXTERNAL_FETCH_INVALID_URL",
  );
});

test("RC1 Registry metadata rejects rollback, equivocation and time rollback", async () => {
  const [{ RegistryMetadataGuard }, { canonicalJson }, { getDb }] = await Promise.all([
    import("../src/plugins/registryMetadataGuard"),
    import("../src/plugins/signatures"),
    import("../src/db/schema"),
  ]);
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const sourceId = `rc1-${crypto.randomUUID()}`;
  const guard = new RegistryMetadataGuard();
  const createdAt = new Date().toISOString();
  getDb().prepare(`INSERT INTO plugin_sources
    (id,name,indexUrl,official,enabled,registryKeyId,registryPublicKey,createdAt,updatedAt)
    VALUES (?,?,?,0,1,?,?,?,?)`)
    .run(sourceId, "RC1 fixture", "https://registry.example/v2/index.json", "root-1", publicPem, createdAt, createdAt);
  const base = {
    protocolVersion: 2,
    sequence: 10,
    generatedAt: "2026-08-24T06:00:00.000Z",
    expiresAt: "2030-08-24T06:00:00.000Z",
    signerKeyId: "root-1",
    extensions: [],
  };
  const current = signDocument(base, privateKey, canonicalJson);
  const verified = guard.validate(sourceId, current as any, publicPem, Date.parse("2026-08-24T07:00:00.000Z"));
  guard.persist(verified, "2026-08-24T07:00:00.000Z");
  assert.ok(getDb().prepare("SELECT 1 FROM plugin_registry_metadata_state WHERE sourceId=?").get(sourceId));

  const rollback = signDocument({ ...base, sequence: 9 }, privateKey, canonicalJson);
  assert.throws(() => guard.validate(sourceId, rollback as any, publicPem, Date.parse("2026-08-24T07:00:00.000Z")),
    (error: any) => error?.code === "REGISTRY_METADATA_ROLLBACK");

  const equivocation = signDocument({ ...base, extensions: [{ id: "evil.changed" }] }, privateKey, canonicalJson);
  assert.throws(() => guard.validate(sourceId, equivocation as any, publicPem, Date.parse("2026-08-24T07:00:00.000Z")),
    (error: any) => error?.code === "REGISTRY_METADATA_EQUIVOCATION");

  const timeRollback = signDocument({ ...base, sequence: 11, generatedAt: "2026-08-24T05:59:59.000Z" }, privateKey, canonicalJson);
  assert.throws(() => guard.validate(sourceId, timeRollback as any, publicPem, Date.parse("2026-08-24T07:00:00.000Z")),
    (error: any) => error?.code === "REGISTRY_METADATA_TIME_ROLLBACK");
});

test("RC1 unknown Official Registry fails closed without compiled trust root", async () => {
  const { RegistryTrust } = await import("../src/plugins/registryTrust");
  const trust = new RegistryTrust();
  assert.throws(() => trust.assertSourceConfigured({
    id: `unknown-official-${crypto.randomUUID()}`,
    official: true,
    registryKeyId: null,
    registryPublicKey: null,
  }), (error: any) => error?.code === "OFFICIAL_REGISTRY_TRUST_ROOT_MISSING");
});

test("默认 Registry 使用可用的 Glean Lab 信任根并隔离旧 official-v2 ID", async () => {
  const [{ EcosystemRegistry }, { OFFICIAL_REGISTRY_TRUST_ROOTS, RESERVED_OFFICIAL_REGISTRY_SOURCE_IDS }, { getDb }] = await Promise.all([
    import("../src/plugins/ecosystemRegistry"),
    import("../src/plugins/officialRegistryTrustRoots"),
    import("../src/db/schema"),
  ]);
  assert.equal(OFFICIAL_REGISTRY_TRUST_ROOTS.length, 1);
  const root = OFFICIAL_REGISTRY_TRUST_ROOTS[0];
  assert.equal(root.sourceId, "glean-lab-v2");
  assert.equal(root.keyId, "glean-registry-root-2026-v2");
  assert.match(root.indexUrl, /^https:\/\/pipcloudlab\.github\.io\//);
  assert.ok(RESERVED_OFFICIAL_REGISTRY_SOURCE_IDS.has("official-v2"));
  assert.ok(RESERVED_OFFICIAL_REGISTRY_SOURCE_IDS.has("glean-lab-v2"));

  const registry = new EcosystemRegistry();
  const initial = registry.listSources();
  assert.deepEqual(initial.filter((source) => source.official).map((source) => source.id), ["glean-lab-v2"]);
  assert.equal(initial.some((source) => source.id === "official-v2"), false);

  const createdAt = new Date().toISOString();
  getDb().prepare(`INSERT INTO plugin_sources
    (id,name,indexUrl,official,enabled,registryKeyId,registryPublicKey,createdAt,updatedAt)
    VALUES ('glean-lab-v2','已有实验室源','https://example.invalid/old.json',0,0,'old-key',NULL,?,?)
    ON CONFLICT(id) DO UPDATE SET official=0,enabled=0`)
    .run(createdAt, createdAt);
  const merged = registry.listSources();
  assert.equal(merged.filter((source) => source.id === "glean-lab-v2").length, 1);
  assert.equal(merged.find((source) => source.id === "glean-lab-v2")?.official, true);
  assert.equal(merged.find((source) => source.id === "glean-lab-v2")?.enabled, true);
  assert.equal(merged.find((source) => source.id === "glean-lab-v2")?.indexUrl, root.indexUrl);

  assert.throws(() => registry.upsertSource({
    id: "official-v2", name: "冒名旧源", indexUrl: "https://example.invalid/index.json",
    registryKeyId: "old-key", registryPublicKey: root.publicKey,
  }), (error: any) => error?.code === "OFFICIAL_REGISTRY_OVERRIDE_DENIED");
  assert.throws(() => registry.upsertSource({
    id: "glean-lab-v2", name: "冒名新源", indexUrl: "https://example.invalid/index.json",
    registryKeyId: "old-key", registryPublicKey: root.publicKey,
  }), (error: any) => error?.code === "OFFICIAL_REGISTRY_OVERRIDE_DENIED");
});

test("同 ID 自定义源切换编译官方根时隔离旧防回滚状态，但不削弱官方世代检查", async () => {
  const [{ RegistryMetadataGuard }, { getDb }, { OFFICIAL_REGISTRY_TRUST_ROOTS }] = await Promise.all([
    import("../src/plugins/registryMetadataGuard"),
    import("../src/db/schema"),
    import("../src/plugins/officialRegistryTrustRoots"),
  ]);
  const db = getDb();
  const root = OFFICIAL_REGISTRY_TRUST_ROOTS.find((item) => item.sourceId === "glean-lab-v2")!;
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO plugin_sources(id,name,indexUrl,official,enabled,registryKeyId,registryPublicKey,createdAt,updatedAt)
    VALUES ('glean-lab-v2','旧自定义源','https://old.example/index.json',0,1,'old-root','old-public',?,?)
    ON CONFLICT(id) DO UPDATE SET official=0,registryKeyId='old-root',registryPublicKey='old-public'`).run(now, now);
  db.prepare(`INSERT INTO plugin_registry_metadata_state
    (sourceId,highestSeenSequence,documentDigest,generatedAt,expiresAt,verifiedAt,signerKeyId,documentJson)
    VALUES ('glean-lab-v2',999,'old-digest','2026-01-01T00:00:00Z','2030-01-01T00:00:00Z',?,'old-root','{}')
    ON CONFLICT(sourceId) DO UPDATE SET highestSeenSequence=999,documentDigest='old-digest'`).run(now);
  db.prepare(`INSERT INTO plugin_registry_root_chain
    (sourceId,keyId,sequence,parentKeyId,publicKey,state,validFrom,validUntil,documentJson,verifiedAt,createdAt,updatedAt)
    VALUES ('glean-lab-v2','old-rotation',2,'old-root','old-public','active','2026-01-01T00:00:00Z','2030-01-01T00:00:00Z','{}',?,?,?)
    ON CONFLICT(sourceId,keyId) DO UPDATE SET sequence=2`).run(now, now, now);
  db.prepare(`INSERT INTO marketplace_cache(sourceId,extensionId,metadataJson,fetchedAt)
    VALUES ('glean-lab-v2','old.extension','{}',?) ON CONFLICT(sourceId,extensionId) DO UPDATE SET metadataJson='{}'`).run(now);

  const guard = new RegistryMetadataGuard();
  guard.prepareSource("glean-lab-v2");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM plugin_registry_metadata_state WHERE sourceId='glean-lab-v2'").get()!.n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM plugin_registry_root_chain WHERE sourceId='glean-lab-v2'").get()!.n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM marketplace_cache WHERE sourceId='glean-lab-v2'").get()!.n, 0);

  const metadata = { sourceId: "glean-lab-v2", sequence: 10, digest: "new-digest", generatedAt: "2026-08-24T06:00:00.000Z" };
  guard.persist({ ...metadata, expiresAt: "2030-01-01T00:00:00Z", signerKeyId: root.keyId, documentJson: "{}" }, now);
  assert.throws(() => guard.assertCurrent({ ...metadata, sequence: 9 }), (error: any) => error.code === "REGISTRY_METADATA_ROLLBACK");
  assert.throws(() => guard.assertCurrent({ ...metadata, digest: "changed" }), (error: any) => error.code === "REGISTRY_METADATA_EQUIVOCATION");

  db.prepare("DELETE FROM plugin_registry_metadata_state WHERE sourceId='glean-lab-v2'").run();
  db.prepare(`INSERT INTO plugin_advisory_sequence_state(sourceId,highestSeenSequence,documentJson,updatedAt)
    VALUES ('glean-lab-v2',999,'{}',?) ON CONFLICT(sourceId) DO UPDATE SET highestSeenSequence=999`).run(now);
  db.prepare(`INSERT INTO plugin_security_advisories
    (advisoryId,sourceId,sequence,pluginId,affectedVersionRange,severity,action,state,title,publishedAt,expiresAt,signerKeyId,signature,documentJson,verifiedAt,createdAt,updatedAt)
    VALUES ('old-advisory','glean-lab-v2',999,'old.plugin','*','high','disable','active','旧公告',?, ?,?,'sig','{}',?,?,?)`).run(now, "2030-01-01T00:00:00Z", root.keyId, now, now, now);
  db.prepare(`UPDATE plugin_sources SET official=0,registryKeyId='old-root-2',registryPublicKey='old-public-2' WHERE id='glean-lab-v2'`).run();
  assert.equal(guard.prepareSource("glean-lab-v2"), true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM plugin_advisory_sequence_state WHERE sourceId='glean-lab-v2'").get()!.n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM plugin_security_advisories WHERE sourceId='glean-lab-v2'").get()!.n, 0);
  assert.equal(guard.prepareSource("glean-lab-v2"), false, "官方世代重复检查不得再次清空 Advisory");

  guard.persist({ ...metadata, expiresAt: "2030-01-01T00:00:00Z", signerKeyId: root.keyId, documentJson: "{}" }, now);
  assert.throws(() => guard.assertCurrent({ ...metadata, sequence: 9 }), (error: any) => error.code === "REGISTRY_METADATA_ROLLBACK");
});

test.after(async () => {
  try {
    const { closeDb } = await import("../src/db/schema");
    closeDb();
  } finally {
    fs.rmSync(databaseDirectory, { recursive: true, force: true });
  }
});
