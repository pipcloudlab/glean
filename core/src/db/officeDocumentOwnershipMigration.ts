import type Database from "better-sqlite3";
import type { Migration } from "./migrations.impl.js";

/**
 * v152：笔记属主或空间转移时同步 office_documents。
 * 目录转交、用户合并和工作区解散只更新 notes；触发器保证后续迁移不会留下失配。
 * filePath/docType 不在此自动修改，它们由 Office 路由按规范路径单独校验。
 */
export const officeDocumentOwnershipMigration: Migration = {
  version: 152,
  name: "office-document-ownership-sync",
  up(db: Database.Database) {
    db.exec(`
      UPDATE office_documents
         SET userId = (SELECT n.userId FROM notes n WHERE n.id = office_documents.noteId),
             workspaceId = (SELECT n.workspaceId FROM notes n WHERE n.id = office_documents.noteId)
       WHERE EXISTS (
         SELECT 1 FROM notes n
          WHERE n.id = office_documents.noteId
            AND (office_documents.userId IS NOT n.userId
                 OR office_documents.workspaceId IS NOT n.workspaceId)
       );

      DROP TRIGGER IF EXISTS office_documents_sync_owner_update;
      CREATE TRIGGER office_documents_sync_owner_update
      AFTER UPDATE OF userId, workspaceId ON notes
      FOR EACH ROW
      BEGIN
        UPDATE office_documents
           SET userId = NEW.userId, workspaceId = NEW.workspaceId
         WHERE noteId = NEW.id;
      END;
    `);
  },
};
