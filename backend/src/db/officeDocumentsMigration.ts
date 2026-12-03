import type { Migration } from "./migrations.impl.js";

/**
 * 在线 Office 文档（OnlyOffice）元数据表。
 * 笔记正文仍保存在 notes 表（title / notebookId / note_type=office-word|office-excel），
 * 二进制文件放在 DATA_DIR/office/<noteId>.<docx|xlsx>，这里只记录类型、路径与版本号。
 * revision 用于 OnlyOffice document.key：每次回调保存后自增，避免编辑器命中旧缓存。
 */
export const officeDocumentsMigration: Migration = {
  version: 148,
  name: "office-documents",
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS office_documents (
        noteId TEXT PRIMARY KEY,
        userId TEXT NOT NULL,
        workspaceId TEXT,
        docType TEXT NOT NULL CHECK(docType IN ('word','excel')),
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
  },
};
