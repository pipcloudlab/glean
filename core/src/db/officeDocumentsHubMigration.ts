import type { Migration } from "./migrations.impl.js";

/** v149：扩展 Office 文档类型并记录导入前的原始扩展名。 */
export const OFFICE_DOCUMENTS_HUB_SCHEMA_VERSION = 149;

/** 创建三类型 Office 元数据表；索引在正式表名确定后单独创建。 */
function createOfficeDocumentsTable(db: Parameters<Migration["up"]>[0], tableName = "office_documents"): void {
  if (!/^[a-z_][a-z0-9_]*$/i.test(tableName)) throw new Error("OFFICE_MIGRATION_TABLE_INVALID");
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${tableName} (
      noteId TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      workspaceId TEXT,
      docType TEXT NOT NULL CHECK(docType IN ('word','excel','powerpoint')),
      sourceFormat TEXT CHECK(sourceFormat IN ('doc','docx','xls','xlsx','ppt','pptx')),
      filePath TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      updatedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      FOREIGN KEY (noteId) REFERENCES notes(id) ON DELETE CASCADE,
      FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_office_documents_owner ON office_documents(userId, updatedAt DESC);
    CREATE INDEX IF NOT EXISTS idx_office_documents_workspace ON office_documents(workspaceId, updatedAt DESC);
  `);
}

export const officeDocumentsHubMigration: Migration = {
  version: OFFICE_DOCUMENTS_HUB_SCHEMA_VERSION,
  name: "office-documents-powerpoint-source-format",
  up(db) {
    const existing = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'office_documents'",
    ).get() as { sql: string } | undefined;
    if (!existing) {
      createOfficeDocumentsTable(db);
      return;
    }

    const columns = db.prepare("PRAGMA table_info(office_documents)").all() as Array<{ name: string }>;
    const hasSourceFormat = columns.some((column) => column.name === "sourceFormat");
    const supportsPowerpoint = /'powerpoint'/i.test(existing.sql || "");
    if (hasSourceFormat && supportsPowerpoint) {
      db.prepare(`
        UPDATE office_documents
        SET sourceFormat = CASE docType
          WHEN 'excel' THEN 'xlsx'
          WHEN 'powerpoint' THEN 'pptx'
          ELSE 'docx'
        END
        WHERE sourceFormat IS NULL OR sourceFormat = ''
      `).run();
      return;
    }

    // v148 的 docType CHECK 只允许 word/excel，SQLite 无法直接删除 CHECK，必须重建表。
    db.exec("DROP TABLE IF EXISTS office_documents_v149");
    createOfficeDocumentsTable(db, "office_documents_v149");
    const sourceExpression = hasSourceFormat
      ? "COALESCE(NULLIF(sourceFormat, ''), CASE docType WHEN 'excel' THEN 'xlsx' ELSE 'docx' END)"
      : "CASE docType WHEN 'excel' THEN 'xlsx' ELSE 'docx' END";
    db.exec(`
      INSERT INTO office_documents_v149
        (noteId, userId, workspaceId, docType, sourceFormat, filePath, revision, createdAt, updatedAt)
      SELECT noteId, userId, workspaceId, docType, ${sourceExpression}, filePath, revision, createdAt, updatedAt
      FROM office_documents;
      DROP TABLE office_documents;
      ALTER TABLE office_documents_v149 RENAME TO office_documents;
    `);
    // 索引名在 DROP 旧表时已删除，按正式表名重建。
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_office_documents_owner ON office_documents(userId, updatedAt DESC);
      CREATE INDEX IF NOT EXISTS idx_office_documents_workspace ON office_documents(workspaceId, updatedAt DESC);
    `);
  },
};
