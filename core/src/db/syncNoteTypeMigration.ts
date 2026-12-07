import type Database from "better-sqlite3";
import type { Migration } from "./migrations.impl.js";
import { installSyncOutboxCaptureTriggers } from "./syncOutboxCaptureMigration.js";

/**
 * v151：让笔记 Outbox payload 携带 noteType。
 * 只重装既有触发器，不重建笔记表；旧设备收到未知字段会忽略，
 * 新设备对缺失字段按“新建 normal、更新保留原值”处理。
 */
export const syncNoteTypeMigration: Migration = {
  version: 151,
  name: "sync-note-type",
  up(db: Database.Database) {
    installSyncOutboxCaptureTriggers(db);
    // 触发器只保证升级后的新事件；v151 前已积压的创建/更新仍需按当前笔记补齐。
    // 仅处理未完成事件，已归档历史保持原样；json_set 只补缺失字段，不覆盖已有值。
    db.exec(`
      UPDATE sync_outbox
      SET payload = json_set(
        payload,
        '$.noteType', COALESCE((
          SELECT n.note_type FROM notes n WHERE n.id = sync_outbox.entityId
        ), 'normal')
      )
      WHERE entityType = 'note'
        AND operation = 'upsert'
        AND status IN ('pending', 'inflight', 'failed')
        AND payload IS NOT NULL
        AND json_valid(payload)
        AND json_extract(payload, '$.noteType') IS NULL;

      UPDATE sync_outbox
      SET payload = json_set(
        payload,
        '$._deletionRecovery.note.noteType', COALESCE((
          SELECT n.note_type FROM notes n WHERE n.id = sync_outbox.entityId
        ), 'normal')
      )
      WHERE entityType = 'note'
        AND operation = 'upsert'
        AND status IN ('pending', 'inflight', 'failed')
        AND payload IS NOT NULL
        AND json_valid(payload)
        AND json_type(payload, '$._deletionRecovery.note') = 'object'
        AND json_extract(payload, '$._deletionRecovery.note.noteType') IS NULL;
    `);
  },
};
