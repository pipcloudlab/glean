export type KnowledgeTreeInlineCreateKind =
  | "folder"
  | "note"
  | "markdown"
  | "plaintext"
  | "mindmap"
  | "sheet"
  | "office-word"
  | "office-excel";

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

export function isOfficeCreateKind(kind: KnowledgeTreeInlineCreateKind): boolean {
  return kind === "office-word" || kind === "office-excel";
}

/** 新建菜单 kind → 后端 nodeType（Office 两种类型共用一个 nodeType，另带 docType）。 */
export function knowledgeNodeTypeForKind(kind: KnowledgeTreeInlineCreateKind): KnowledgeTreeCreateNodeType {
  if (kind === "plaintext") return "note";
  if (kind === "office-word" || kind === "office-excel") return "office";
  return kind;
}

export function officeDocTypeForKind(kind: KnowledgeTreeInlineCreateKind): "word" | "excel" | undefined {
  if (kind === "office-word") return "word";
  if (kind === "office-excel") return "excel";
  return undefined;
}

export function defaultInlineCreateTitle(kind: KnowledgeTreeInlineCreateKind): string {
  if (kind === "folder") return "未命名文件夹";
  if (kind === "markdown") return "未命名 Markdown";
  if (kind === "plaintext") return "未命名 TXT";
  if (kind === "mindmap") return "无标题导图";
  if (kind === "sheet") return "无标题表格";
  if (kind === "office-word") return "未命名 Word 文档";
  if (kind === "office-excel") return "未命名 Excel 表格";
  return "未命名文档";
}

export function normalizeInlineCreateTitle(value: string): string | null {
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}
