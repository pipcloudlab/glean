import type Database from "better-sqlite3";
import type { Migration } from "./migrations.impl.js";

/**
 * v150：OnlyOffice 回调幂等回执。
 * key 是编辑会话标识，不等于文件 revision；同一 key 的强制保存与最终保存
 * 可能使用不同 status/url，因此回执唯一键包含 status 与保存地址。
 */
export const officeCallbackReceiptsMigration: Migration = {
  version: 150,
  name: "office-callback-receipts",
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS office_callback_receipts (
        noteId TEXT NOT NULL,
        callbackKey TEXT NOT NULL,
        status INTEGER NOT NULL,
        downloadUrlHash TEXT NOT NULL,
        revisionBefore INTEGER NOT NULL,
        revisionAfter INTEGER NOT NULL,
        createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
        PRIMARY KEY (noteId, callbackKey, status, downloadUrlHash)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_office_callback_receipts_created
        ON office_callback_receipts(createdAt);
    `);
  },
};
