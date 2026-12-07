import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import test from "node:test";
import JSZip from "jszip";
import {
  createBackupFilename,
  createFullBackupArchive,
  hashFileSha256,
  scrubPluginStudioProjectsFromBackup,
} from "../src/services/backup-archive";
import Database from "better-sqlite3";
import { verifyOfficeStagedFiles } from "../src/services/officeBackupAudit";
import { resolveSafeBackupEntry, extractDirFromZip } from "../src/services/backup";

test("同一秒创建的备份仍使用不同文件名", () => {
  const now = new Date("2026-08-14T02:00:00.000Z");
  const first = createBackupFilename("full", "11111111-1111-4111-8111-111111111111", now);
  const second = createBackupFilename("full", "22222222-2222-4222-8222-222222222222", now);
  assert.notEqual(first, second);
  assert.match(first, /^glean-backup-full-2026-08-14T02-00-00-[a-f0-9]{8}\.zip$/);
});

test("完整备份创建时不会把附件或最终 ZIP 整包读入内存", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "glean-full-backup-streaming-"));
  const dataDir = path.join(root, "data");
  const backupDir = path.join(root, "backups");
  const attachmentDir = path.join(dataDir, "attachments");
  const attachmentPath = path.join(attachmentDir, "sample.bin");
  const officeDir = path.join(dataDir, "office");
  const officePath = path.join(officeDir, "note-probe.docx");
  const studioProjectPath = path.join(dataDir, "plugin-projects", "draft-project", "src", "index.ts");
  const dbPath = path.join(root, "db.sqlite");
  const zipPath = path.join(backupDir, "glean-backup-full-test.zip");
  fs.mkdirSync(attachmentDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(attachmentPath, Buffer.alloc(256 * 1024, 0x5a));
  fs.mkdirSync(officeDir, { recursive: true });
  const officeBytes = Buffer.from("PK\u0003\u0004-office-main-file");
  fs.writeFileSync(officePath, officeBytes);
  fs.mkdirSync(path.dirname(studioProjectPath), { recursive: true });
  fs.writeFileSync(studioProjectPath, "export const draft = true;\n");
  fs.writeFileSync(dbPath, Buffer.from("SQLite format 3\0test database snapshot"));

  const originalReadFileSync = fs.readFileSync;
  (fs as any).readFileSync = function guardedReadFileSync(target: fs.PathOrFileDescriptor, ...args: unknown[]) {
    const resolved = typeof target === "string" ? path.resolve(target) : "";
    const isFinalZip = resolved.startsWith(path.resolve(backupDir) + path.sep) && resolved.endsWith(".zip");
    if (resolved === path.resolve(attachmentPath) || isFinalZip) {
      throw new Error(`禁止整包读取：${resolved}`);
    }
    return (originalReadFileSync as any).call(fs, target, ...args);
  };

  try {
    const stats = await createFullBackupArchive({
      zipPath,
      dbPath,
      dataDir,
      buildMeta: (files) => ({ formatVersion: 2, type: "full", files }),
    });
    const hashed = await hashFileSha256(zipPath);
    assert.equal(stats.attachments.count, 1);
    assert.equal(stats.office.count, 1);
    assert.equal(stats.office.bytes, officeBytes.length);
    assert.equal(hashed.size, fs.statSync(zipPath).size);
    assert.match(hashed.checksum, /^[a-f0-9]{64}$/);
  } finally {
    (fs as any).readFileSync = originalReadFileSync;
  }

  try {
    const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));
    assert.ok(zip.file("db.sqlite"));
    assert.ok(zip.file("attachments/sample.bin"));
    const archivedOffice = zip.file("office/note-probe.docx");
    assert.ok(archivedOffice, "完整备份必须包含 Office 主文件");
    assert.deepEqual(await archivedOffice.async("nodebuffer"), officeBytes);
    assert.ok(zip.file("meta.json"));
    assert.equal(zip.file("plugin-projects/draft-project/src/index.ts"), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ZIP 路径校验拒绝 Windows 反斜杠逃逸并允许正常子目录", () => {
  const root = path.resolve(os.tmpdir(), "glean-backup-safe-root");
  assert.equal(resolveSafeBackupEntry("office/a.docx", "sub/a.docx", root), path.join(root, "sub", "a.docx"));
  for (const rel of ["..\\escape.docx", "sub/../../escape.docx", "/abs.docx", "C:\\outside.docx", "sub/\0bad"]) {
    assert.throws(() => resolveSafeBackupEntry(`office/${rel}`, rel, root), /不安全|越界/);
  }
});

test("纯反斜杠 office 条目也能被识别并解压，不会绕过恢复审计", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "glean-backup-backslash-"));
  const dest = path.join(root, "office");
  try {
    const zip = new JSZip();
    zip.file("office\\n1.docx", "PK-backslash-office");
    const buffer = await zip.generateAsync({ type: "nodebuffer" });
    const count = await extractDirFromZip(await JSZip.loadAsync(buffer), "office", dest);
    assert.equal(count, 1);
    assert.equal(fs.readFileSync(path.join(dest, "n1.docx"), "utf8"), "PK-backslash-office");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Office 恢复审计拒绝缺失主文件和不安全元数据路径", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "glean-office-restore-audit-"));
  const dbPath = path.join(root, "audit.db");
  const staged = path.join(root, "office");
  fs.mkdirSync(staged, { recursive: true });
  const db = new Database(dbPath);
  db.exec("CREATE TABLE office_documents (noteId TEXT PRIMARY KEY, filePath TEXT NOT NULL)");
  db.prepare("INSERT INTO office_documents VALUES ('n1','office/n1.docx')").run();
  try {
    assert.throws(() => verifyOfficeStagedFiles(db, staged), /缺少主文件/);
    fs.writeFileSync(path.join(staged, "n1.docx"), "PK");
    assert.equal(verifyOfficeStagedFiles(db, staged), 1);
    db.prepare("UPDATE office_documents SET filePath='office/../outside.docx' WHERE noteId='n1'").run();
    assert.throws(() => verifyOfficeStagedFiles(db, staged), /路径不安全/);
    db.prepare("UPDATE office_documents SET filePath='attachments/n1.docx' WHERE noteId='n1'").run();
    assert.throws(() => verifyOfficeStagedFiles(db, staged), /不在 office/);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("普通数据库备份会移除 Plugin Studio 项目记录", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "glean-studio-backup-scrub-"));
  const dbPath = path.join(root, "backup.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE plugin_studio_projects (id TEXT PRIMARY KEY);
    CREATE TABLE plugin_studio_generations (id TEXT PRIMARY KEY, projectId TEXT);
    CREATE TABLE plugin_studio_artifacts (id TEXT PRIMARY KEY, projectId TEXT);
    INSERT INTO plugin_studio_projects VALUES ('project');
    INSERT INTO plugin_studio_generations VALUES ('generation', 'project');
    INSERT INTO plugin_studio_artifacts VALUES ('artifact', 'project');
  `);
  db.close();

  try {
    scrubPluginStudioProjectsFromBackup(dbPath);
    const scrubbed = new Database(dbPath, { readonly: true });
    try {
      for (const table of ["plugin_studio_projects", "plugin_studio_generations", "plugin_studio_artifacts"]) {
        assert.equal((scrubbed.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count, 0);
      }
    } finally {
      scrubbed.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
