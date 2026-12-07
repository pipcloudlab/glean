import "./setup-db-isolation";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";

import { getDb } from "../src/db/schema";
import { applyMutation } from "../src/sync/apply";
import { applyRemoteChanges } from "../src/sync/applyLocal";
import { readLocalState } from "../src/sync/bootstrap";
import { createProfile, switchActiveProfile } from "../src/sync/profile";
import { ensureDevice } from "../src/sync/device";
import { Hono } from "hono";
import syncRoutes from "../src/routes/sync-v2";
import { syncNoteTypeMigration } from "../src/db/syncNoteTypeMigration";

const USER_ID = "sync-note-type-user";
const DEVICE_ID = "sync-note-type-device";

function resetNotes(): void {
  const db = getDb();
  db.exec(`
    DELETE FROM notes;
    DELETE FROM sync_outbox;
    DELETE FROM sync_applied_mutations;
    DELETE FROM sync_changes_v2;
    DELETE FROM sync_conflicts;
    DELETE FROM sync_state;
    DELETE FROM sync_profile_devices;
    DELETE FROM sync_device_identity;
    DELETE FROM sync_devices;
    DELETE FROM sync_profiles;
  `);
  db.prepare("INSERT OR IGNORE INTO users(id,username,passwordHash,role) VALUES (?,?,?,?)")
    .run(USER_ID, USER_ID, "unused", "user");
}

function payload(noteType?: string) {
  const db = getDb();
  const notebookId = "sync-type-notebook";
  db.prepare(`
    INSERT OR IGNORE INTO notebooks(id,userId,name,createdAt,updatedAt)
    VALUES (?,?,?,datetime('now'),datetime('now'))
  `).run(notebookId, USER_ID, "同步类型测试目录");
  return {
    title: "Office 同步",
    content: "{}",
    contentText: "",
    contentFormat: "office",
    notebookId,
    ...(noteType === undefined ? {} : { noteType }),
  };
}

test("服务端新建与更新保留 Office noteType，旧客户端缺字段不清空", () => {
  resetNotes();
  const db = getDb();
  const noteId = randomUUID();
  let version = applyMutation(db, {
    mutationId: randomUUID(), userId: USER_ID, deviceId: DEVICE_ID,
    entityType: "note", entityId: noteId, operation: "upsert", payload: payload("office-word"),
  }).version;
  assert.equal((db.prepare("SELECT note_type FROM notes WHERE id=?").get(noteId) as any).note_type, "office-word");

  version = applyMutation(db, {
    mutationId: randomUUID(), userId: USER_ID, deviceId: DEVICE_ID,
    entityType: "note", entityId: noteId, operation: "upsert", baseVersion: version,
    payload: { ...payload("office-word"), title: "新标题" },
  }).version;
  assert.equal(version, 2);
  assert.equal((db.prepare("SELECT note_type FROM notes WHERE id=?").get(noteId) as any).note_type, "office-word");

  version = applyMutation(db, {
    mutationId: randomUUID(), userId: USER_ID, deviceId: DEVICE_ID,
    entityType: "note", entityId: noteId, operation: "upsert", baseVersion: version,
    payload: { ...payload(), title: "旧设备正文更新" },
  }).version;
  assert.equal(version, 3);
  assert.equal((db.prepare("SELECT note_type FROM notes WHERE id=?").get(noteId) as any).note_type, "office-word");

  const invalidId = randomUUID();
  applyMutation(db, {
    mutationId: randomUUID(), userId: USER_ID, deviceId: DEVICE_ID,
    entityType: "note", entityId: invalidId, operation: "upsert", payload: payload("not-allowed"),
  });
  const invalid = db.prepare("SELECT note_type FROM notes WHERE id=?").get(invalidId) as any;
  assert.equal(invalid.note_type, "normal");
});

test("本地 apply 保留合法类型且旧消息不退化，bootstrap 与 Outbox 携带 noteType", () => {
  resetNotes();
  const db = getDb();
  const noteId = randomUUID();
  applyRemoteChanges(db, [{
    entityType: "note", entityId: noteId, operation: "upsert",
    payload: { ...payload("office-excel"), version: 1 },
  }], { userId: USER_ID, deviceId: DEVICE_ID });
  assert.equal((db.prepare("SELECT note_type FROM notes WHERE id=?").get(noteId) as any).note_type, "office-excel");

  applyRemoteChanges(db, [{
    entityType: "note", entityId: noteId, operation: "upsert",
    payload: { ...payload(), version: 2 },
  }], { userId: USER_ID, deviceId: DEVICE_ID });
  assert.equal((db.prepare("SELECT note_type FROM notes WHERE id=?").get(noteId) as any).note_type, "office-excel");

  const bootstrapped = readLocalState(db, USER_ID, "note");
  const exported = bootstrapped.find((item) => item.entityType === "note" && item.entityId === noteId);
  assert.equal((exported?.payload as any).noteType, "office-excel");

  const profile = createProfile(db, { name: "sync-type-test", serverUrl: "http://sync.test" });
  switchActiveProfile(db, profile.id);
  db.prepare("UPDATE sync_profiles SET bootstrapStatus='ready', bootstrapReadyAt=datetime('now') WHERE id=?").run(profile.id);
  ensureDevice(db, { profileId: profile.id, platform: "win32" });
  db.prepare("UPDATE notes SET title='触发 Outbox' WHERE id=?").run(noteId);
  const row = db.prepare("SELECT payload FROM sync_outbox WHERE entityType='note' AND entityId=? ORDER BY rowid DESC LIMIT 1").get(noteId) as any;
  assert.ok(row, "v151 后笔记更新必须产生 Outbox 事件");
  assert.equal(JSON.parse(row.payload).noteType, "office-excel");
});

test("HTTP Snapshot 与 engine 使用同一 noteType 协议，全量重建不退化", async () => {
  resetNotes();
  const db = getDb();
  const noteId = randomUUID();
  applyMutation(db, {
    mutationId: randomUUID(), userId: USER_ID, deviceId: DEVICE_ID,
    entityType: "note", entityId: noteId, operation: "upsert", payload: payload("office-powerpoint"),
  });
  const app = new Hono();
  app.use("*", async (c, next) => { c.req.raw.headers.set("X-User-Id", USER_ID); await next(); });
  app.route("/api/sync/v2", syncRoutes);
  const response = await app.request("/api/sync/v2/snapshot?deviceId=fresh-device&entityTypes=notebook,tag,note,note_tag,favorite,attachment,task,task_reminder,diary,mindmap");
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as any;
  const item = body.items.find((entry: any) => entry.entityType === "note" && entry.entityId === noteId);
  assert.ok(item, "Snapshot 必须包含测试笔记");
  assert.equal(item.payload.noteType, "office-powerpoint");
  assert.equal(Object.prototype.hasOwnProperty.call(item.payload, "note_type"), false);

  // 模拟新设备只拿到 Snapshot 后应用到本地。
  applyRemoteChanges(db, [{
    entityType: item.entityType, entityId: item.entityId, operation: "upsert", payload: item.payload,
  }], { userId: USER_ID, deviceId: "fresh-device" });
  assert.equal((db.prepare("SELECT note_type FROM notes WHERE id=?").get(noteId) as any).note_type, "office-powerpoint");
});

test("v151 回填升级前积压 Outbox，且不覆盖已有类型或改写非法 JSON", () => {
  resetNotes();
  const db = getDb();
  const notebookId = payload().notebookId;
  const rows: Array<{ id: string; type: string; status: string; body: Record<string, unknown> | string }> = [
    { id: randomUUID(), type: "office-word", status: "pending", body: { title: "旧创建" } },
    { id: randomUUID(), type: "office-excel", status: "inflight", body: { title: "旧更新" } },
    {
      id: randomUUID(), type: "office-powerpoint", status: "failed",
      body: { title: "删除恢复", _deletionRecovery: { note: { title: "旧正文" } } },
    },
    { id: randomUUID(), type: "office-word", status: "pending", body: { title: "已有类型", noteType: "office-excel" } },
    { id: randomUUID(), type: "office-excel", status: "pending", body: "{not-json" },
  ];
  const insert = db.prepare(`
    INSERT INTO notes (id,userId,notebookId,title,content,contentText,contentFormat,note_type,version,createdAt,updatedAt)
    VALUES (?,?,?,?, '{}', '', 'office', ?, 1, datetime('now'), datetime('now'))
  `);
  const outbox = db.prepare(`
    INSERT INTO sync_outbox
      (id,mutationId,profileId,deviceId,entityType,entityId,operation,baseVersion,payload,status,retryCount,createdAt)
    VALUES (?,?,?,?, 'note', ?, 'upsert', 1, ?, ?, 0, datetime('now'))
  `);
  const profile = createProfile(db, { name: "old-outbox", serverUrl: "http://old.test" });
  for (const [index, row] of rows.entries()) {
    insert.run(row.id, USER_ID, notebookId, `旧笔记${index}`, row.type);
  }
  db.prepare("DELETE FROM sync_outbox").run();
  for (const row of rows) {
    outbox.run(randomUUID(), randomUUID(), profile.id, DEVICE_ID, row.id,
      typeof row.body === "string" ? row.body : JSON.stringify(row.body), row.status);
  }
  // delete 不属于本次 upsert 回填范围，避免改写删除恢复的历史语义。
  const deleteId = rows[0].id;
  outbox.run(randomUUID(), randomUUID(), profile.id, DEVICE_ID, deleteId,
    JSON.stringify({ _deletionRecovery: { note: { title: "删除" } } }), "pending");
  db.prepare("UPDATE sync_outbox SET operation='delete' WHERE entityId=? AND operation='upsert' AND payload LIKE '%删除%'").run(deleteId);

  syncNoteTypeMigration.up(db);

  for (const row of rows.slice(0, 3)) {
    const payloadJson = JSON.parse((db.prepare("SELECT payload FROM sync_outbox WHERE entityId=? AND status=? AND operation='upsert'").get(row.id, row.status) as any).payload);
    assert.equal(payloadJson.noteType, row.type);
    if (row.status === "failed") {
      assert.equal(payloadJson._deletionRecovery.note.noteType, row.type);
    }
  }
  const existing = JSON.parse((db.prepare("SELECT payload FROM sync_outbox WHERE entityId=? AND status='pending' AND operation='upsert'").get(rows[3].id) as any).payload);
  assert.equal(existing.noteType, "office-excel", "已有合法值不得被当前笔记类型覆盖");
  const invalid = (db.prepare("SELECT payload FROM sync_outbox WHERE entityId=?").get(rows[4].id) as any).payload;
  assert.equal(invalid, "{not-json");
  const deletion = JSON.parse((db.prepare("SELECT payload FROM sync_outbox WHERE entityId=? AND operation='delete'").get(deleteId) as any).payload);
  assert.equal(deletion.noteType, undefined);
  assert.equal(deletion._deletionRecovery.note.noteType, undefined);

  // 模拟另一台服务器首次接收这个升级前积压的创建事件：不得退化为 normal。
  const pushed = JSON.parse((db.prepare(
    "SELECT payload FROM sync_outbox WHERE entityId=? AND status='pending' AND operation='upsert' AND payload LIKE '%旧创建%'",
  ).get(rows[0].id) as any).payload);
  const serverNoteId = randomUUID();
  applyMutation(db, {
    mutationId: randomUUID(), userId: USER_ID, deviceId: "old-client",
    entityType: "note", entityId: serverNoteId, operation: "upsert",
    payload: { ...pushed, notebookId },
  });
  assert.equal((db.prepare("SELECT note_type FROM notes WHERE id=?").get(serverNoteId) as any).note_type, "office-word");
});
