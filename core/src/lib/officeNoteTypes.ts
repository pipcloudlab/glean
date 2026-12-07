/** 同步、知识树与 Office 服务共用的轻量笔记类型，避免核心同步加载 ZIP/XML 依赖。 */
export const OFFICE_NOTE_TYPES = ["office-word", "office-excel", "office-powerpoint"] as const;

export type OfficeNoteType = (typeof OFFICE_NOTE_TYPES)[number];

/** 判断未知输入是否为受支持的 Office 笔记类型。 */
export function isOfficeNoteType(value: unknown): value is OfficeNoteType {
  return typeof value === "string" && (OFFICE_NOTE_TYPES as readonly string[]).includes(value);
}
