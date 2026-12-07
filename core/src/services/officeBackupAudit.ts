import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";

/**
 * 校验备份数据库中的 Office 元数据行都在暂存目录中有对应主文件。
 * 旧备份完全没有 office/ 布局时由调用方跳过；新布局缺任一文件必须中止恢复。
 */
export function verifyOfficeStagedFiles(db: Database.Database, stagedOfficeDir: string): number {
  let rows: Array<{ filePath: string }>;
  try {
    rows = db.prepare("SELECT filePath FROM office_documents").all() as Array<{ filePath: string }>;
  } catch (error) {
    // 旧 schema 没有 office_documents 表，且没有 office 布局时不会调用本函数。
    if ((error as Error).message.includes("no such table")) return 0;
    throw error;
  }
  for (const row of rows) {
    const normalized = String(row.filePath || "").replaceAll("\\", "/");
    const segments = normalized.split("/");
    if (path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)
      || segments.some((segment) => segment === ".." || !segment || segment === ".")) {
      throw new Error(`Office 备份元数据路径不安全: ${row.filePath}`);
    }
    const prefix = "office/";
    if (!normalized.startsWith(prefix)) throw new Error(`Office 备份元数据路径不在 office/: ${row.filePath}`);
    const relative = normalized.slice(prefix.length);
    const absolute = path.resolve(stagedOfficeDir, ...relative.split("/"));
    const root = path.resolve(stagedOfficeDir);
    if (!absolute.startsWith(root + path.sep) || !fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
      throw new Error(`Office 备份缺少主文件: ${row.filePath}`);
    }
  }
  return rows.length;
}
