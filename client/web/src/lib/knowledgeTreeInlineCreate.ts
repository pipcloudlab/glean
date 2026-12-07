import { officeDocTypeForCreateKind, type OfficeDocType } from "@/lib/officeApi";

export type KnowledgeTreeInlineCreateKind =
  | "folder"
  | "note"
  | "markdown"
  | "plaintext"
  | "mindmap"
  | "sheet"
  | "office-word"
  | "office-excel"
  | "office-powerpoint";

export type KnowledgeTreeCreateNodeType =
  | "folder"
  | "note"
  | "markdown"
  | "word"
  | "mindmap"
  | "sheet"
  | "office";

export interface KnowledgeTreeInlineDraft {
  parentId: string | null;
  kind: KnowledgeTreeInlineCreateKind;
  title: string;
  saving: boolean;
  error: string | null;
}

type OfficeCreateKind = "office-word" | "office-excel" | "office-powerpoint";

export function isOfficeCreateKind(kind: KnowledgeTreeInlineCreateKind): kind is OfficeCreateKind {
  return officeDocTypeForCreateKind(kind) !== undefined;
}

/** 新建菜单 kind → 后端 nodeType（三类 Office 共用 nodeType，另带 docType）。 */
export function knowledgeNodeTypeForKind(kind: KnowledgeTreeInlineCreateKind): KnowledgeTreeCreateNodeType {
  if (kind === "plaintext") return "note";
  if (isOfficeCreateKind(kind)) return "office";
  return kind;
}

export function officeDocTypeForKind(kind: KnowledgeTreeInlineCreateKind): OfficeDocType | undefined {
  return officeDocTypeForCreateKind(kind);
}

export function defaultInlineCreateTitle(kind: KnowledgeTreeInlineCreateKind): string {
  if (kind === "folder") return "未命名文件夹";
  if (kind === "markdown") return "未命名 Markdown";
  if (kind === "plaintext") return "未命名 TXT";
  if (kind === "mindmap") return "无标题导图";
  if (kind === "sheet") return "无标题表格";
  if (kind === "office-word") return "未命名 Word 文档";
  if (kind === "office-excel") return "未命名 Excel 表格";
  if (kind === "office-powerpoint") return "未命名 PowerPoint 演示文稿";
  return "未命名文档";
}

export function normalizeInlineCreateTitle(value: string): string | null {
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}
