import "./setup-db-isolation";
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { getDb } from "../src/db/schema";
import { copyWorkspaceScopeToPersonal } from "../src/sync/workspaceScopes";
import { forkConflictVersion } from "../src/sync/resolve";
import { createGleanPackageExport } from "../src/services/gleanPackageExport";

const USER = "office-guard-user";
const WORKSPACE = "office-guard-workspace";
const NOTE = "office-guard-note";

beforeEach(() => {
  const db = getDb();
  db.exec("DELETE FROM sync_conflicts; DELETE FROM sync_outbox; DELETE FROM notes; DELETE FROM notebooks; DELETE FROM users;");
  db.prepare("INSERT INTO users(id,username,passwordHash) VALUES (?,?,'x')").run(USER, USER);
  db.prepare("INSERT INTO notebooks(id,userId,workspaceId,name,createdAt,updatedAt) VALUES (?,?,?,?,datetime('now'),datetime('now'))")
    .run("nb", USER, null, "个人");
  db.prepare(`INSERT INTO notes(id,userId,workspaceId,notebookId,title,content,contentText,contentFormat,note_type,version,createdAt,updatedAt)
    VALUES (?,?,?,?,?,?,?,'office','office-word',1,datetime('now'),datetime('now'))`)
    .run(NOTE, USER, null, "nb", "Office", "{}", "");
});

test("数据包导出明确阻断 Office，不生成静默降级的迁移包", async () => {
  await assert.rejects(
    () => createGleanPackageExport({ userId: USER, notebookId: "nb", packageKind: "glean" } as any),
    /OFFICE_NOTE_PACKAGE_UNSUPPORTED/,
  );
});

test("撤权工作区复制整体回滚，不产生 Office 损坏副本", () => {
  const db = getDb();
  db.prepare("INSERT INTO workspaces(id,name,ownerId) VALUES (?,? ,?)").run(WORKSPACE, "团队", USER);
  db.prepare("UPDATE notes SET workspaceId=? WHERE id=?").run(WORKSPACE, NOTE);
  db.prepare("INSERT INTO notebooks(id,userId,workspaceId,name,createdAt,updatedAt) VALUES (?,?,?,?,datetime('now'),datetime('now'))")
    .run("team-nb", USER, WORKSPACE, "团队");
  db.prepare("UPDATE notes SET notebookId='team-nb' WHERE id=?").run(NOTE);
  const before = (db.prepare("SELECT COUNT(*) n FROM notes").get() as any).n;
  assert.throws(() => copyWorkspaceScopeToPersonal(db, WORKSPACE, USER), /OFFICE_WORKSPACE_COPY_UNSUPPORTED/);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM notes").get() as any).n, before);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM notebooks").get() as any).n, 2);
});

test("contentFormat=office 即使 noteType=normal 也不能绕过工作区复制", () => {
  const db = getDb();
  db.prepare("UPDATE notes SET note_type='normal', contentFormat='office', workspaceId=? WHERE id=?").run(WORKSPACE, NOTE);
  assert.throws(() => copyWorkspaceScopeToPersonal(db, WORKSPACE, USER), /OFFICE_WORKSPACE_COPY_UNSUPPORTED/);
});

test("撤权复制 HTTP 对 Office 阻断返回 400 和稳定错误码", async () => {
  const { Hono } = await import("hono");
  const { default: routes } = await import("../src/routes/sync-local");
  const { createProfile, switchActiveProfile } = await import("../src/sync/profile");
  const db = getDb();
  const profile = createProfile(db, { name: "guard", serverUrl: "http://127.0.0.1:1" });
  switchActiveProfile(db, profile.id);
  db.prepare("INSERT INTO workspaces(id,name,ownerId) VALUES (?,? ,?)").run(WORKSPACE, "团队", USER);
  db.prepare("UPDATE notes SET workspaceId=? WHERE id=?").run(WORKSPACE, NOTE);
  db.prepare(`INSERT INTO sync_workspace_scopes
    (profileId,scopeKey,workspaceId,workspaceName,role,canWrite,accessFingerprint,accessStatus,updatedAt)
    VALUES (?,? ,?,?,'member',0,'fp','access_revoked',datetime('now'))`)
    .run(profile.id, "office-guard-scope", WORKSPACE, "团队");
  const app = new Hono();
  app.route("/", routes);
  const response = await app.request("/scopes/office-guard-scope/copy-to-personal", {
    method: "POST",
    headers: { "X-User-Id": USER },
  });
  assert.equal(response.status, 400);
  const body = await response.json() as any;
  assert.equal(body.code, "OFFICE_WORKSPACE_COPY_UNSUPPORTED");
});

test("contentFormat=office 的冲突分叉同样拒绝", () => {
  const db = getDb();
  const profileId = db.prepare("SELECT id FROM sync_profiles LIMIT 1").get() as { id: string } | undefined;
  const actualProfileId = profileId?.id || "office-guard-profile";
  if (!profileId) {
    db.prepare("INSERT INTO sync_profiles(id,name,serverUrl,createdAt,updatedAt) VALUES (?,?,?,datetime('now'),datetime('now'))")
      .run(actualProfileId, "guard", "http://127.0.0.1:1");
  }
  db.prepare(`INSERT INTO sync_conflicts(id,profileId,entityType,entityId,localPayload,remotePayload,status,createdAt)
    VALUES ('conflict-format-office',?,'note',?,?,'{}','unresolved',datetime('now'))`)
    .run(actualProfileId, NOTE, JSON.stringify({ title: "Office", noteType: "normal", contentFormat: "office" }));
  assert.throws(
    () => forkConflictVersion(db, { conflictId: "conflict-format-office", side: "local", userId: USER, deviceId: "d1" }),
    /OFFICE_CONFLICT_FORK_UNSUPPORTED/,
  );
});

test("Office 冲突另存分叉被拒绝，不写新笔记或 Outbox", () => {
  const db = getDb();
  const profileId = db.prepare("SELECT id FROM sync_profiles LIMIT 1").get() as { id: string } | undefined;
  const actualProfileId = profileId?.id || "office-guard-profile";
  if (!profileId) {
    db.prepare("INSERT INTO sync_profiles(id,name,serverUrl,createdAt,updatedAt) VALUES (?,?,?,datetime('now'),datetime('now'))")
      .run(actualProfileId, "guard", "http://127.0.0.1:1");
  }
  db.prepare(`INSERT INTO sync_conflicts(id,profileId,entityType,entityId,localPayload,remotePayload,status,createdAt)
    VALUES ('conflict-office',?,'note',?,?,'{}','unresolved',datetime('now'))`)
    .run(actualProfileId, NOTE, JSON.stringify({ title: "Office", noteType: "office-word" }));
  const before = (db.prepare("SELECT COUNT(*) n FROM notes").get() as any).n;
  const outboxBefore = (db.prepare("SELECT COUNT(*) n FROM sync_outbox").get() as any).n;
  assert.throws(
    () => forkConflictVersion(db, { conflictId: "conflict-office", side: "local", userId: USER, deviceId: "d1" }),
    /OFFICE_CONFLICT_FORK_UNSUPPORTED/,
  );
  assert.equal((db.prepare("SELECT COUNT(*) n FROM notes").get() as any).n, before);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM sync_outbox").get() as any).n, outboxBefore);
});
