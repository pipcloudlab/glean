import { saveAs } from "file-saver";

import { getBaseUrl, getCurrentWorkspace } from "@/lib/api";
import type { Note } from "@/types";
import { fetchWithAuthRefresh, getAccessToken } from "@/lib/authSession";

export type OfficeDocType = "word" | "excel" | "powerpoint";
export type OfficeNoteType = "office-word" | "office-excel" | "office-powerpoint";
export type OfficeFormat = "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx";

export interface OfficeEditorConfigResponse {
  serverUrl: string;
  docType: OfficeDocType;
  title: string;
  canEdit: boolean;
  canDownload?: boolean;
  revision: number;
  readOnly?: boolean;
  config: Record<string, unknown>;
}

export interface OfficeCapabilities {
  /** 总开关开启且已配置 Document Server。 */
  enabled: boolean;
  configured: boolean;
  featureEnabled: boolean;
}

export interface ImportedOfficeDocument {
  noteId: string;
  note: Note;
  node: { id: string; resourceId: string; [key: string]: unknown };
}

const NOTE_TYPE_TO_DOC_TYPE: Record<string, OfficeDocType> = {
  "office-word": "word",
  "office-excel": "excel",
  "office-powerpoint": "powerpoint",
};

const DOC_TYPE_TO_NOTE_TYPE: Record<OfficeDocType, OfficeNoteType> = {
  word: "office-word",
  excel: "office-excel",
  powerpoint: "office-powerpoint",
};

const DOC_TYPE_TO_FORMAT: Record<OfficeDocType, "docx" | "xlsx" | "pptx"> = {
  word: "docx",
  excel: "xlsx",
  powerpoint: "pptx",
};

const OFFICE_FORMATS: OfficeFormat[] = ["doc", "docx", "xls", "xlsx", "ppt", "pptx"];
export const OFFICE_IMPORT_ACCEPT = ".doc,.docx,.xls,.xlsx,.ppt,.pptx";
export const OFFICE_IMPORT_MAX_BYTES = 50 * 1024 * 1024;

/** 从笔记类型识别在线 Office 文档；普通 Word 笔记不在此列。 */
export function officeDocTypeFromNoteType(noteType: string | null | undefined): OfficeDocType | null {
  return noteType ? NOTE_TYPE_TO_DOC_TYPE[noteType] || null : null;
}

export function isOfficeNoteType(noteType: string | null | undefined): boolean {
  return officeDocTypeFromNoteType(noteType) !== null;
}

export function officeNoteTypeForDocType(docType: OfficeDocType): OfficeNoteType {
  return DOC_TYPE_TO_NOTE_TYPE[docType];
}

/** 当前主文件的 OOXML 扩展名。 */
export function officeFormatForDocType(docType: OfficeDocType): "docx" | "xlsx" | "pptx" {
  return DOC_TYPE_TO_FORMAT[docType];
}

/** 新建菜单 kind 与后端 docType 的集中映射。 */
export function officeDocTypeForCreateKind(kind: string): OfficeDocType | undefined {
  if (kind === "office-word") return "word";
  if (kind === "office-excel") return "excel";
  if (kind === "office-powerpoint") return "powerpoint";
  return undefined;
}

/** 返回某类文档允许导出的格式；旧格式仅 Excel 保留导出，Word/PPT 仍可导入旧格式。 */
export function officeExportFormats(docType: OfficeDocType): OfficeFormat[] {
  if (docType === "word") return ["docx"];
  if (docType === "excel") return ["xlsx", "xls"];
  return ["pptx"];
}

export function isOfficeFormat(value: string): value is OfficeFormat {
  return (OFFICE_FORMATS as string[]).includes(value.toLowerCase());
}

function errorFromPayload(payload: unknown, status: number): Error & { code?: string; status?: number } {
  const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  const error = new Error(
    typeof record.error === "string" ? record.error : `请求失败 (${status})`,
  ) as Error & { code?: string; status?: number };
  if (typeof record.code === "string") error.code = record.code;
  error.status = status;
  return error;
}

async function readJsonResponse<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw errorFromPayload(payload, response.status);
  return payload as T;
}

function authHeaders(): Headers {
  const headers = new Headers();
  const token = getAccessToken() || localStorage.getItem("glean-token") || "";
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

export async function getOfficeEditorConfig(noteId: string): Promise<OfficeEditorConfigResponse> {
  const response = await fetchWithAuthRefresh(
    `${getBaseUrl()}/office/config/${encodeURIComponent(noteId)}`,
    { headers: authHeaders(), cache: "no-store" },
    getBaseUrl(),
  );
  return readJsonResponse<OfficeEditorConfigResponse>(response);
}

/** 登录用户读取 Office 可用性；不包含 JWT 或服务器密钥。 */
export async function getOfficeCapabilities(): Promise<OfficeCapabilities> {
  const response = await fetchWithAuthRefresh(
    `${getBaseUrl()}/office/capabilities`,
    { headers: authHeaders(), cache: "no-store" },
    getBaseUrl(),
  );
  return readJsonResponse<OfficeCapabilities>(response);
}

/** 将六种 Office 文件导入指定知识树父节点；旧版格式由后端转换。 */
export async function importOfficeFile(input: {
  file: File;
  parentId: string | null;
  workspaceId?: string | null;
}): Promise<ImportedOfficeDocument> {
  const extension = input.file.name.split(".").pop()?.toLowerCase() || "";
  if (!isOfficeFormat(extension)) throw new Error("仅支持 .doc/.docx/.xls/.xlsx/.ppt/.pptx 文件");
  if (input.file.size > OFFICE_IMPORT_MAX_BYTES) throw new Error("Office 文件不能超过 50MB");

  const form = new FormData();
  form.append("file", input.file);
  form.append("parentId", input.parentId || "");
  form.append("workspaceId", input.workspaceId || getCurrentWorkspace() || "personal");

  const response = await fetchWithAuthRefresh(
    `${getBaseUrl()}/office/import`,
    { method: "POST", headers: authHeaders(), body: form },
    getBaseUrl(),
  );
  return readJsonResponse<ImportedOfficeDocument>(response);
}

function safeFileTitle(title: string): string {
  return (title || "未命名文档").replace(/[\\/:*?"<>|\r\n]+/g, "_").trim() || "未命名文档";
}

/** 下载当前 OOXML 主文件，或经 OnlyOffice 转换后下载旧版格式。 */
export async function downloadOfficeDocument(
  noteId: string,
  title?: string,
  format?: OfficeFormat,
): Promise<void> {
  const query = format ? `?format=${encodeURIComponent(format)}` : "";
  const response = await fetchWithAuthRefresh(
    `${getBaseUrl()}/office/download/${encodeURIComponent(noteId)}${query}`,
    { headers: authHeaders(), cache: "no-store" },
    getBaseUrl(),
  );
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw errorFromPayload(payload, response.status);
  }
  const blob = await response.blob();
  const disposition = response.headers?.get?.("Content-Disposition") || "";
  const serverName = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  const extension = format || /\.([a-z0-9]+)"?$/i.exec(serverName || "")?.[1]?.toLowerCase() || "docx";
  const fileName = title
    ? `${safeFileTitle(title)}.${extension}`
    : serverName ? decodeURIComponent(serverName.replace(/^"|"$/g, "")) : `office-document.${extension}`;
  saveAs(blob, fileName);
}
