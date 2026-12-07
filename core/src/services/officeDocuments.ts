import crypto from "crypto";
import fs from "fs";
import path from "path";
import { inflateRawSync } from "zlib";
import JSZip from "jszip";
import { DOMParser } from "@xmldom/xmldom";

import { getDb } from "../db/schema.js";
import { OFFICIAL_EMPTY_PPTX_BASE64 } from "./officePptxTemplate.js";
import { isOfficeNoteType } from "../lib/officeNoteTypes.js";

/**
 * 在线 Office 文档（OnlyOffice Document Server 接入）。
 *
 * 存储策略：
 *   - 标题、目录、权限等仍复用 notes / knowledge_tree_nodes；
 *   - 文档二进制保存在 DATA_DIR/office/<noteId>.<docx|xlsx>（仅本地磁盘）；
 *   - office_documents 记录 docType、路径与 revision（OnlyOffice document.key）。
 *
 * 本模块只负责存储、空白文档生成与签名，HTTP 层见 routes/office.ts。
 */

export type OfficeDocType = "word" | "excel" | "powerpoint";
export type OfficeNoteType = "office-word" | "office-excel" | "office-powerpoint";
export type OfficeSourceFormat = "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx";
export type OfficeOoxmlFormat = "docx" | "xlsx" | "pptx";
export type OfficeLegacyFormat = "doc" | "xls" | "ppt";
export type OfficeExportFormat = OfficeSourceFormat;

const OFFICE_DOC_TYPES: readonly OfficeDocType[] = ["word", "excel", "powerpoint"];
const OFFICE_SOURCE_FORMATS: readonly OfficeSourceFormat[] = ["doc", "docx", "xls", "xlsx", "ppt", "pptx"];
const OFFICE_OOXML_FORMATS: readonly OfficeOoxmlFormat[] = ["docx", "xlsx", "pptx"];

const DOC_TYPE_TO_OOXML: Record<OfficeDocType, OfficeOoxmlFormat> = {
  word: "docx",
  excel: "xlsx",
  powerpoint: "pptx",
};
const DOC_TYPE_TO_LEGACY: Record<OfficeDocType, OfficeLegacyFormat> = {
  word: "doc",
  excel: "xls",
  powerpoint: "ppt",
};
const NOTE_TYPE_TO_DOC_TYPE: Record<OfficeNoteType, OfficeDocType> = {
  "office-word": "word",
  "office-excel": "excel",
  "office-powerpoint": "powerpoint",
};
const DOC_TYPE_TO_DOCUMENT_TYPE: Record<OfficeDocType, "word" | "cell" | "slide"> = {
  word: "word",
  excel: "cell",
  powerpoint: "slide",
};
const FORMAT_TO_DOC_TYPE: Record<OfficeSourceFormat, OfficeDocType> = {
  doc: "word", docx: "word", xls: "excel", xlsx: "excel", ppt: "powerpoint", pptx: "powerpoint",
};

export const OFFICE_MIME_BY_FORMAT: Record<OfficeExportFormat, string> = {
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
export const OFFICE_IMPORT_MAX_BYTES = 50 * 1024 * 1024;

/** 判断字符串是否为受支持的 Office 文档大类。 */
export function isOfficeDocType(value: unknown): value is OfficeDocType {
  return typeof value === "string" && OFFICE_DOC_TYPES.includes(value as OfficeDocType);
}

/** 判断字符串是否为六种受支持的导入/导出扩展名。 */
export function isOfficeSourceFormat(value: unknown): value is OfficeSourceFormat {
  return typeof value === "string" && OFFICE_SOURCE_FORMATS.includes(value as OfficeSourceFormat);
}

/** 判断扩展名是否为当前保存的 OOXML 格式。 */
export function isOfficeOoxmlFormat(value: string): value is OfficeOoxmlFormat {
  return OFFICE_OOXML_FORMATS.includes(value as OfficeOoxmlFormat);
}

/** 将 OnlyOffice 文档大类映射为当前 OOXML 扩展名。 */
export function officeOoxmlFormatOf(docType: OfficeDocType): OfficeOoxmlFormat {
  return DOC_TYPE_TO_OOXML[docType];
}

/** 将 OnlyOffice 文档大类映射为对应的旧版二进制扩展名。 */
export function officeLegacyFormatOf(docType: OfficeDocType): OfficeLegacyFormat {
  return DOC_TYPE_TO_LEGACY[docType];
}

/** 将导入扩展名映射为 Word/Excel/PowerPoint 大类。 */
export function officeDocTypeFromFormat(format: string): OfficeDocType | null {
  return isOfficeSourceFormat(format.toLowerCase()) ? FORMAT_TO_DOC_TYPE[format.toLowerCase() as OfficeSourceFormat] : null;
}

/** 返回 OnlyOffice 编辑器要求的 documentType。 */
export function officeDocumentTypeOf(docType: OfficeDocType): "word" | "cell" | "slide" {
  return DOC_TYPE_TO_DOCUMENT_TYPE[docType];
}

/** 返回指定 Office 扩展名的 MIME 类型。 */
export function officeMimeTypeOf(format: OfficeExportFormat): string {
  return OFFICE_MIME_BY_FORMAT[format];
}

const DATA_DIR = process.env.ELECTRON_USER_DATA || path.join(process.cwd(), "data");
const OFFICE_DIR = path.join(DATA_DIR, "office");

const FILE_URL_TTL_SECONDS = 12 * 60 * 60;
const CALLBACK_URL_TTL_SECONDS = 12 * 60 * 60;
const CONVERSION_URL_TTL_SECONDS = 30 * 60;
const OOXML_MAX_ENTRIES = 2000;
const OOXML_MAX_TOTAL_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const OOXML_MAX_XML_PART_BYTES = 8 * 1024 * 1024;

export interface OfficeDocumentRow {
  noteId: string;
  userId: string;
  workspaceId: string | null;
  docType: OfficeDocType;
  sourceFormat: OfficeSourceFormat | null;
  filePath: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** 将 OnlyOffice 文档大类映射为知识树笔记类型。 */
export function officeNoteTypeOf(docType: OfficeDocType): OfficeNoteType {
  return `office-${docType}` as OfficeNoteType;
}

/** 将知识树笔记类型映射为 OnlyOffice 文档大类。 */
export function officeDocTypeFromNoteType(noteType: string | null | undefined): OfficeDocType | null {
  return noteType && noteType in NOTE_TYPE_TO_DOC_TYPE
    ? NOTE_TYPE_TO_DOC_TYPE[noteType as OfficeNoteType]
    : null;
}

// ============================================================================
// 接入配置持久化 —— system_settings['office:config']
// 界面配置优先，环境变量 ONLYOFFICE_URL / ONLYOFFICE_JWT_SECRET / GLEAN_PUBLIC_URL 兜底。
// JWT 密钥沿用 SMTP 密码的约定：AES-256-GCM 加密后落库，GET 永不回明文。
// ============================================================================

const OFFICE_SETTINGS_KEY = "office:config";

interface StoredOfficeConfig {
  serverUrl?: string;
  jwtSecretEnc?: string;
  publicUrl?: string;
  /** 旧配置没有该字段，读取时按“已配置即开启”兼容。 */
  featureEnabled?: boolean;
}

function readStoredOfficeConfig(): StoredOfficeConfig {
  const row = getDb()
    .prepare("SELECT value FROM system_settings WHERE key = ?")
    .get(OFFICE_SETTINGS_KEY) as { value: string } | undefined;
  if (!row) return {};
  try {
    return JSON.parse(row.value) as StoredOfficeConfig;
  } catch {
    return {};
  }
}

function deriveOfficeCipherKey(): Buffer {
  const secret = process.env.JWT_SECRET || "glean-default-secret";
  return crypto.scryptSync(secret, "glean-office-v1", 32);
}

function encryptOfficeSecret(plain: string): string {
  if (!plain) return "";
  const key = deriveOfficeCipherKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

function decryptOfficeSecret(encoded: string): string {
  if (!encoded || !encoded.startsWith("v1:")) return "";
  try {
    const [, ivB64, tagB64, dataB64] = encoded.split(":");
    const decipher = crypto.createDecipheriv("aes-256-gcm", deriveOfficeCipherKey(), Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
  } catch (e) {
    console.warn("[office] decrypt jwt secret failed:", e);
    return "";
  }
}

/** 校验并归一化 http/https 地址；空串返回空串，非法地址抛错（路由层转 400）。 */
function normalizeOfficeUrl(raw: string): string {
  const trimmed = (raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const url = new URL(trimmed);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("地址必须为 http/https 协议");
  }
  return trimmed;
}

function trimTrailingSlash(raw: string): string {
  return (raw || "").trim().replace(/\/+$/, "");
}

/** 浏览器访问 Document Server 的地址（写入前端 api.js 与 iframe）。 */
export function getOnlyOfficeServerUrl(): string {
  return trimTrailingSlash(readStoredOfficeConfig().serverUrl || "") || trimTrailingSlash(process.env.ONLYOFFICE_URL || "");
}

/** Document Server 的 JWT 密钥；为空表示 DS 未启用 JWT。 */
export function getOnlyOfficeJwtSecret(): string {
  return decryptOfficeSecret(readStoredOfficeConfig().jwtSecretEnc || "") || (process.env.ONLYOFFICE_JWT_SECRET || "").trim();
}

/** DS 回连 Glean 的公开地址；为空时路由层按请求头推断。 */
export function getOnlyOfficePublicUrl(): string {
  return trimTrailingSlash(readStoredOfficeConfig().publicUrl || "") || trimTrailingSlash(process.env.GLEAN_PUBLIC_URL || "");
}

/** 用于 Glean 自身的文件下载 / 回调 URL 签名。 */
function getOfficeUrlSecret(): string {
  return getOnlyOfficeJwtSecret() || (process.env.JWT_SECRET || "glean-default-secret").trim();
}

export type OfficeSettingSource = "settings" | "environment" | "none";

export interface OfficeSettingsPublic {
  /** 是否已配置 Document Server。 */
  configured: boolean;
  /** 管理员总开关；存量已配置环境缺省为 true，从未配置环境为 false。 */
  featureEnabled: boolean;
  /** configured && featureEnabled，兼容旧客户端。 */
  enabled: boolean;
  serverUrl: string;
  serverUrlSource: OfficeSettingSource;
  jwtSecretSet: boolean;
  jwtSecretSource: OfficeSettingSource;
  publicUrl: string;
  publicUrlSource: OfficeSettingSource;
}

/** 总开关的持久化值；从未保存过开关的存量配置默认开启。 */
export function getOfficeFeatureEnabled(): boolean {
  const stored = readStoredOfficeConfig();
  if (stored.featureEnabled !== undefined) return stored.featureEnabled;
  // 存量环境没有开关字段：已有地址默认开启，从未配置的新环境默认关闭。
  return !!(stored.serverUrl || (process.env.ONLYOFFICE_URL || "").trim());
}

/** 已配置且总开关开启时，OnlyOffice 写操作才可用。 */
export function isOfficeFeatureUsable(): boolean {
  return !!getOnlyOfficeServerUrl() && getOfficeFeatureEnabled();
}

/** 管理员面板读取：只暴露地址与「密钥是否配置」，永不回密钥明文。 */
export function readOfficeSettingsPublic(): OfficeSettingsPublic {
  const stored = readStoredOfficeConfig();
  const storedUrl = trimTrailingSlash(stored.serverUrl || "");
  const envUrl = trimTrailingSlash(process.env.ONLYOFFICE_URL || "");
  const storedSecret = decryptOfficeSecret(stored.jwtSecretEnc || "");
  const envSecret = (process.env.ONLYOFFICE_JWT_SECRET || "").trim();
  const storedPublic = trimTrailingSlash(stored.publicUrl || "");
  const envPublic = trimTrailingSlash(process.env.GLEAN_PUBLIC_URL || "");
  const serverUrl = storedUrl || envUrl;
  // 与后端实际写操作保持同一默认值：存量已配置环境默认开启，全新未配置环境默认关闭。
  const featureEnabled = getOfficeFeatureEnabled();
  return {
    configured: !!serverUrl,
    featureEnabled,
    enabled: !!serverUrl && featureEnabled,
    serverUrl,
    serverUrlSource: storedUrl ? "settings" : envUrl ? "environment" : "none",
    jwtSecretSet: !!(storedSecret || envSecret),
    jwtSecretSource: storedSecret ? "settings" : envSecret ? "environment" : "none",
    publicUrl: storedPublic || envPublic,
    publicUrlSource: storedPublic ? "settings" : envPublic ? "environment" : "none",
  };
}

export interface WriteOfficeSettingsInput {
  serverUrl?: string;
  /** undefined 表示不动旧密钥；空字符串表示清空；非空字符串覆盖。 */
  jwtSecret?: string;
  publicUrl?: string;
  featureEnabled?: boolean;
}

/** 持久化管理员配置；布尔开关未传时保留原值。 */
export function writeOfficeSettings(input: WriteOfficeSettingsInput): OfficeSettingsPublic {
  const next: StoredOfficeConfig = { ...readStoredOfficeConfig() };
  if (input.serverUrl !== undefined) next.serverUrl = normalizeOfficeUrl(input.serverUrl);
  if (input.publicUrl !== undefined) next.publicUrl = normalizeOfficeUrl(input.publicUrl);
  if (input.featureEnabled !== undefined) next.featureEnabled = input.featureEnabled;
  if (input.jwtSecret !== undefined) next.jwtSecretEnc = input.jwtSecret ? encryptOfficeSecret(input.jwtSecret) : "";
  getDb().prepare(
    `INSERT INTO system_settings (key, value, updatedAt)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = datetime('now')`,
  ).run(OFFICE_SETTINGS_KEY, JSON.stringify(next));
  return readOfficeSettingsPublic();
}

export function getOfficeDir(): string {
  if (!fs.existsSync(OFFICE_DIR)) fs.mkdirSync(OFFICE_DIR, { recursive: true });
  return OFFICE_DIR;
}

export function officeFileName(noteId: string, docType: OfficeDocType): string {
  return `${noteId}.${officeOoxmlFormatOf(docType)}`;
}

/** 相对 DATA_DIR 的存储路径，落库用；避免把部署机器的绝对路径写进数据库。 */
export function officeRelativePath(noteId: string, docType: OfficeDocType): string {
  if (!/^[a-z0-9_-]{1,128}$/i.test(noteId)) throw new Error("OFFICE_FILE_PATH_INVALID");
  return path.posix.join("office", officeFileName(noteId, docType));
}

/** 校验数据库中的相对路径始终位于 DATA_DIR/office 内，拒绝绝对路径与穿越。 */
export function resolveOfficePath(relativePath: string): string {
  if (typeof relativePath !== "string" || !relativePath || relativePath.includes("\0")) {
    throw new Error("OFFICE_FILE_PATH_INVALID");
  }
  if (path.isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath)) {
    throw new Error("OFFICE_FILE_PATH_INVALID");
  }
  const normalized = relativePath.replace(/\\/g, "/");
  const absolute = path.resolve(DATA_DIR, normalized);
  const root = path.resolve(DATA_DIR, "office");
  if (absolute !== root && !absolute.startsWith(root + path.sep)) {
    throw new Error("OFFICE_FILE_PATH_INVALID");
  }
  return absolute;
}

export function readOfficeDocumentRow(noteId: string): OfficeDocumentRow | null {
  const row = getDb().prepare(`
    SELECT noteId, userId, workspaceId, docType, sourceFormat, filePath, revision, createdAt, updatedAt
    FROM office_documents WHERE noteId = ?
  `).get(noteId) as (Omit<OfficeDocumentRow, "docType"> & { docType: string }) | undefined;
  if (!row || !isOfficeDocType(row.docType)) return null;
  return { ...row, docType: row.docType, sourceFormat: isOfficeSourceFormat(row.sourceFormat) ? row.sourceFormat : null };
}

export function insertOfficeDocumentRecord(input: {
  noteId: string;
  userId: string;
  workspaceId: string | null;
  docType: OfficeDocType;
  sourceFormat?: OfficeSourceFormat | null;
}): void {
  const sourceFormat = input.sourceFormat || officeOoxmlFormatOf(input.docType);
  getDb().prepare(`
    INSERT OR IGNORE INTO office_documents
      (noteId, userId, workspaceId, docType, sourceFormat, filePath, revision)
    VALUES (?, ?, ?, ?, ?, ?, 1)
  `).run(
    input.noteId,
    input.userId,
    input.workspaceId,
    input.docType,
    sourceFormat,
    officeRelativePath(input.noteId, input.docType),
  );
}

/** 更新导入文件的原始扩展名；转换后的主文件始终使用 OOXML 路径。 */
export function updateOfficeSourceFormat(noteId: string, sourceFormat: OfficeSourceFormat): void {
  getDb().prepare("UPDATE office_documents SET sourceFormat = ? WHERE noteId = ?").run(sourceFormat, noteId);
}

const DOCX_CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

const DOCX_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const DOCX_DOCUMENT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

const DOCX_STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/><w:rFonts w:ascii="Calibri" w:eastAsia="宋体" w:hAnsi="Calibri"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
</w:styles>`;

const DOCX_DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body><w:p/><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body>
</w:document>`;

const XLSX_CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

const XLSX_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

const XLSX_WORKBOOK = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;

const XLSX_WORKBOOK_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

const XLSX_STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="1"><fill><patternFill patternType="none"/></fill></fills>
<borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf/></cellStyleXfs>
<cellXfs count="1"><xf xfId="0"/></cellXfs>
</styleSheet>`;

const XLSX_SHEET = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>`;

async function buildBlankDocx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", DOCX_CONTENT_TYPES);
  zip.file("_rels/.rels", DOCX_RELS);
  zip.file("word/document.xml", DOCX_DOCUMENT);
  zip.file("word/_rels/document.xml.rels", DOCX_DOCUMENT_RELS);
  zip.file("word/styles.xml", DOCX_STYLES);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function buildBlankXlsx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", XLSX_CONTENT_TYPES);
  zip.file("_rels/.rels", XLSX_RELS);
  zip.file("xl/workbook.xml", XLSX_WORKBOOK);
  zip.file("xl/_rels/workbook.xml.rels", XLSX_WORKBOOK_RELS);
  zip.file("xl/styles.xml", XLSX_STYLES);
  zip.file("xl/worksheets/sheet1.xml", XLSX_SHEET);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/** 返回 OnlyOffice 官方标准空白 PPTX 的内嵌字节，确保 DS 可打开和转换。 */
export async function buildBlankPptx(): Promise<Buffer> {
  const buffer = Buffer.from(OFFICIAL_EMPTY_PPTX_BASE64.replace(/\s+/g, ""), "base64");
  if (buffer.length < 30_000) throw new Error("OFFICE_PPTX_TEMPLATE_INVALID");
  await validateOfficeOoxml(buffer, "pptx");
  return Buffer.from(buffer);
}

const OOXML_REQUIRED_PARTS: Record<OfficeOoxmlFormat, string[]> = {
  docx: ["[Content_Types].xml", "_rels/.rels", "word/document.xml"],
  xlsx: ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml"],
  pptx: ["[Content_Types].xml", "_rels/.rels", "ppt/presentation.xml"],
};

const OOXML_XML_ROOTS: Record<string, string> = {
  "[Content_Types].xml": "Types",
  "_rels/.rels": "Relationships",
  "word/document.xml": "document",
  "xl/workbook.xml": "workbook",
  "ppt/presentation.xml": "presentation",
};

/** 读取完整 ZIP 中央目录；条目数、磁盘号、ZIP64 和偏移不一致均拒绝。 */
function zipUncompressedSizes(buffer: Buffer): {
  sizes: Map<string, number>;
  entries: Array<{ name: string; method: number; compressed: number; uncompressed: number; localOffset: number; flags: number }>;
} | null {
  let eocd = -1;
  const minimum = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0 || eocd + 22 + buffer.readUInt16LE(eocd + 20) !== buffer.length) return null;
  const disk = buffer.readUInt16LE(eocd + 4);
  const centralDisk = buffer.readUInt16LE(eocd + 6);
  const count = buffer.readUInt16LE(eocd + 8);
  const totalCount = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  let offset = buffer.readUInt32LE(eocd + 16);
  if (disk !== 0 || centralDisk !== 0 || count !== totalCount
    || count === 0xffff || offset === 0xffffffff || centralSize === 0xffffffff
    || offset + centralSize !== eocd) return null;
  const sizes = new Map<string, number>();
  const entries: Array<{ name: string; method: number; compressed: number; uncompressed: number; localOffset: number; flags: number }> = [];
  try {
    for (let index = 0; index < count; index += 1) {
      if (offset + 46 > eocd || buffer.readUInt32LE(offset) !== 0x02014b50) return null;
      const flags = buffer.readUInt16LE(offset + 8);
      const method = buffer.readUInt16LE(offset + 10);
      const compressed = buffer.readUInt32LE(offset + 20);
      const uncompressed = buffer.readUInt32LE(offset + 24);
      const nameLength = buffer.readUInt16LE(offset + 28);
      const extraLength = buffer.readUInt16LE(offset + 30);
      const commentLength = buffer.readUInt16LE(offset + 32);
      const diskStart = buffer.readUInt16LE(offset + 34);
      const localOffset = buffer.readUInt32LE(offset + 42);
      const nameEnd = offset + 46 + nameLength;
      const extraEnd = nameEnd + extraLength;
      const next = extraEnd + commentLength;
      if (next > eocd || diskStart !== 0 || (flags & 1) !== 0
        || uncompressed === 0xffffffff || compressed === 0xffffffff || localOffset === 0xffffffff) return null;
      // 导入上限远小于 ZIP64 的实用场景；存在 ZIP64 extra 时拒绝，避免声明/实际双口径。
      let extraOffset = nameEnd;
      while (extraOffset + 4 <= extraEnd) {
        const extraId = buffer.readUInt16LE(extraOffset);
        const dataSize = buffer.readUInt16LE(extraOffset + 2);
        if (extraOffset + 4 + dataSize > extraEnd) return null;
        if (extraId === 0x0001) return null;
        extraOffset += 4 + dataSize;
      }
      const name = buffer.subarray(offset + 46, nameEnd).toString("utf8");
      if (!name || method > 99 || sizes.has(name)) throw new Error("ZIP_ENTRY_INVALID");
      sizes.set(name, uncompressed);
      entries.push({ name, method, compressed, uncompressed, localOffset, flags });
      offset = next;
    }
    // 不能只遍历 EOCD 声明的 count：伪造较少数时，剩余 central entry 必须暴露。
    if (offset !== eocd) return null;
    return { sizes, entries };
  } catch (error) {
    if (error instanceof Error && error.message === "ZIP_ENTRY_INVALID") throw error;
    return null;
  }
}

/** JSZip 完整 CRC 校验前的硬上限预检；maxOutputLength 会在超限时终止 zlib。 */
function inflateZipEntriesWithLimits(buffer: Buffer, entries: NonNullable<ReturnType<typeof zipUncompressedSizes>>["entries"]): void {
  let total = 0;
  for (const entry of entries) {
    const name = entry.name;
    const isXml = /(?:^|\/)(?:[^/]+\.xml|[^/]+\.rels)$/i.test(name);
    const perEntryLimit = isXml ? OOXML_MAX_XML_PART_BYTES : OOXML_MAX_TOTAL_UNCOMPRESSED_BYTES;
    const remaining = OOXML_MAX_TOTAL_UNCOMPRESSED_BYTES - total;
    const limit = Math.min(perEntryLimit, remaining);
    if (limit < 0) throw new Error("OFFICE_FILE_UNCOMPRESSED_TOO_LARGE");
    const isDirectory = name.endsWith("/");
    if (isDirectory && entry.compressed === 0 && entry.uncompressed === 0) continue;
    // 某些打包器会给空目录写入 2 字节 DEFLATE 空流；允许它，但输出必须为 0。
    if (isDirectory && entry.uncompressed !== 0) throw new Error(`OFFICE_FILE_ENTRY_INVALID:${name}`);
    const outputLimit = isDirectory ? 0 : limit;
    if (entry.method !== 0 && entry.method !== 8) throw new Error("OFFICE_FILE_INVALID_ZIP");
    const local = entry.localOffset;
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) {
      throw new Error(`OFFICE_FILE_SIZE_MISMATCH:${name}`);
    }
    const localNameLength = buffer.readUInt16LE(local + 26);
    const localExtraLength = buffer.readUInt16LE(local + 28);
    const dataStart = local + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + entry.compressed;
    if (dataStart > buffer.length || dataEnd > buffer.length) throw new Error(`OFFICE_FILE_SIZE_MISMATCH:${name}`);
    const compressed = buffer.subarray(dataStart, dataEnd);
    let outputSize: number;
    if (entry.method === 0) {
      outputSize = compressed.length;
      if (outputSize > outputLimit) throw new Error(`OFFICE_FILE_ENTRY_INVALID:${name}`);
    } else {
      try {
        const output = inflateRawSync(compressed, { maxOutputLength: outputLimit + 1 });
        outputSize = output.length;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
          || /output buffer too small|maxOutputLength|buffer exceeded|buffer larger than/i.test(message)) {
          throw new Error(isDirectory ? `OFFICE_FILE_ENTRY_INVALID:${name}` : `OFFICE_FILE_PART_TOO_LARGE:${name}`);
        }
        throw new Error(`OFFICE_FILE_INVALID_ZIP:${name}`);
      }
    }
    total += outputSize;
    if (isDirectory && outputSize !== 0) throw new Error(`OFFICE_FILE_ENTRY_INVALID:${name}`);
    if (outputSize > outputLimit || total > OOXML_MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error("OFFICE_FILE_UNCOMPRESSED_TOO_LARGE");
    }
  }
}

/** 流式解压每个条目，核对真实字节数，防止中央目录大小或额外条目绕过总预算。 */
async function verifyAllZipEntryBytes(zip: JSZip, declared: Map<string, number>): Promise<Map<string, number>> {
  const entries = Object.values(zip.files);
  if (entries.length !== declared.size) throw new Error("OFFICE_FILE_INVALID_ZIP");
  const actual = new Map<string, number>();
  let total = 0;
  for (const entry of entries) {
    if (!declared.has(entry.name)) throw new Error("OFFICE_FILE_INVALID_ZIP");
    let size = 0;
    if (entry.dir) {
      if ((declared.get(entry.name) || 0) !== 0) throw new Error("OFFICE_FILE_SIZE_MISMATCH");
      actual.set(entry.name, 0);
      continue;
    }
    try {
      const bytes = await entry.async("uint8array");
      size = bytes.byteLength;
      total += size;
      if (total > OOXML_MAX_TOTAL_UNCOMPRESSED_BYTES) throw new Error("OFFICE_FILE_UNCOMPRESSED_TOO_LARGE");
    } catch (error) {
      if (error instanceof Error && (error.message === "OFFICE_FILE_UNCOMPRESSED_TOO_LARGE"
        || error.message.startsWith("OFFICE_FILE_"))) throw error;
      throw new Error(`OFFICE_FILE_ENTRY_READ_FAILED:${entry.name}:${error instanceof Error ? error.message : "unknown"}`);
    }
    if (size !== declared.get(entry.name)) throw new Error(`OFFICE_FILE_SIZE_MISMATCH:${entry.name}`);
    actual.set(entry.name, size);
  }
  return actual;
}

/** 校验 OOXML ZIP、条目预算及必需 XML 主部件，拒绝伪装扩展名和损坏包。 */
export async function validateOfficeOoxml(buffer: Buffer, format: OfficeOoxmlFormat): Promise<void> {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new Error("OFFICE_FILE_INVALID_ZIP");
  }
  const parsedZip = zipUncompressedSizes(buffer);
  if (!parsedZip) throw new Error("OFFICE_FILE_INVALID_ZIP");
  const { sizes: declaredSizes, entries: zipEntries } = parsedZip;
  if (declaredSizes.size > OOXML_MAX_ENTRIES) throw new Error("OFFICE_FILE_TOO_MANY_PARTS");
  inflateZipEntriesWithLimits(buffer, zipEntries);
  let total = 0;
  for (const size of declaredSizes.values()) {
    total += size;
    if (total > OOXML_MAX_TOTAL_UNCOMPRESSED_BYTES) throw new Error("OFFICE_FILE_UNCOMPRESSED_TOO_LARGE");
  }
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  } catch {
    throw new Error("OFFICE_FILE_INVALID_ZIP");
  }
  const actualSizes = await verifyAllZipEntryBytes(zip, declaredSizes);
  for (const part of OOXML_REQUIRED_PARTS[format]) {
    const entry = zip.file(part);
    const declaredSize = actualSizes.get(part);
    if (!entry || declaredSize === undefined) throw new Error(`OFFICE_FILE_MISSING_PART:${part}`);
    if (declaredSize > OOXML_MAX_XML_PART_BYTES) throw new Error(`OFFICE_FILE_PART_TOO_LARGE:${part}`);
    const content = await entry.async("string");
    if (!content.trim()) throw new Error(`OFFICE_FILE_EMPTY_PART:${part}`);
    // OOXML 不需要 DTD/实体声明；直接拒绝可避免解析器展开外部或内部实体。
    if (/<!DOCTYPE|<!ENTITY/i.test(content)) throw new Error(`OFFICE_FILE_INVALID_XML:${part}`);
    let document: Document;
    try {
      document = new DOMParser({
        errorHandler(level: string, message: string) {
          if (level === "warning") return;
          throw new Error(`XML_${level}:${message}`);
        },
      }).parseFromString(content, "application/xml");
    } catch {
      throw new Error(`OFFICE_FILE_INVALID_XML:${part}`);
    }
    const root = document.documentElement;
    if (!root || root.localName === "parsererror") throw new Error(`OFFICE_FILE_INVALID_XML:${part}`);
    if (root.localName !== OOXML_XML_ROOTS[part]) {
      throw new Error(`OFFICE_FILE_WRONG_XML_PART:${part}`);
    }
  }
  if (format === "pptx") await validatePowerPointSlideRelationships(zip, actualSizes);
}

/** 按 presentation 关系定位真实幻灯片，不能假设文件名从 slide1 连续编号。 */
async function validatePowerPointSlideRelationships(zip: JSZip, sizes: Map<string, number>): Promise<void> {
  const relationshipPart = "ppt/_rels/presentation.xml.rels";
  const entry = zip.file(relationshipPart);
  if (!entry || !sizes.has(relationshipPart)) throw new Error("OFFICE_FILE_MISSING_PART:ppt/_rels/presentation.xml.rels");
  if ((sizes.get(relationshipPart) || 0) > OOXML_MAX_XML_PART_BYTES) {
    throw new Error(`OFFICE_FILE_PART_TOO_LARGE:${relationshipPart}`);
  }
  const xml = await entry.async("string");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error(`OFFICE_FILE_INVALID_XML:${relationshipPart}`);
  let document: Document;
  try {
    document = new DOMParser({
      errorHandler(level: string, message: string) {
        if (level !== "warning") throw new Error(message);
      },
    }).parseFromString(xml, "application/xml");
  } catch {
    throw new Error(`OFFICE_FILE_INVALID_XML:${relationshipPart}`);
  }
  if (document.documentElement?.localName !== "Relationships") {
    throw new Error(`OFFICE_FILE_WRONG_XML_PART:${relationshipPart}`);
  }
  const relationships = Array.from(document.getElementsByTagName("Relationship"));
  for (const relationship of relationships) {
    const type = relationship.getAttribute("Type") || "";
    if (!/\/relationships\/slide$/.test(type)) continue;
    if ((relationship.getAttribute("TargetMode") || "").toLowerCase() === "external") {
      throw new Error("OFFICE_FILE_INVALID_SLIDE_TARGET");
    }
    const target = relationship.getAttribute("Target") || "";
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) {
      throw new Error("OFFICE_FILE_INVALID_SLIDE_TARGET");
    }
    let targetPath: string;
    try {
      targetPath = decodeURIComponent(target.split(/[?#]/, 1)[0]);
    } catch {
      throw new Error("OFFICE_FILE_INVALID_SLIDE_TARGET");
    }
    if (targetPath.includes("\0")) throw new Error("OFFICE_FILE_INVALID_SLIDE_TARGET");
    const normalized = targetPath.startsWith("/")
      ? path.posix.normalize(targetPath.slice(1))
      : path.posix.normalize(path.posix.join("ppt", targetPath));
    if (!normalized.startsWith("ppt/slides/") || normalized.includes("../") || !sizes.has(normalized)) {
      throw new Error(`OFFICE_FILE_MISSING_SLIDE_PART:${normalized}`);
    }
    const slideEntry = zip.file(normalized);
    if (!slideEntry) throw new Error(`OFFICE_FILE_MISSING_SLIDE_PART:${normalized}`);
    if ((sizes.get(normalized) || 0) > OOXML_MAX_XML_PART_BYTES) {
      throw new Error(`OFFICE_FILE_PART_TOO_LARGE:${normalized}`);
    }
    const slideXml = await slideEntry.async("string");
    if (/<!DOCTYPE|<!ENTITY/i.test(slideXml)) throw new Error(`OFFICE_FILE_INVALID_XML:${normalized}`);
    let slideDocument: Document;
    try {
      slideDocument = new DOMParser({
        errorHandler(level: string, message: string) {
          if (level !== "warning") throw new Error(message);
        },
      }).parseFromString(slideXml, "application/xml");
    } catch {
      throw new Error(`OFFICE_FILE_INVALID_XML:${normalized}`);
    }
    if (slideDocument.documentElement?.localName !== "sld") {
      throw new Error(`OFFICE_FILE_WRONG_XML_PART:${normalized}`);
    }
  }
}

/** 按文档大类生成对应的空白 OOXML 文件。 */
export async function buildBlankOfficeFile(docType: OfficeDocType): Promise<Buffer> {
  if (docType === "excel") return buildBlankXlsx();
  if (docType === "powerpoint") return buildBlankPptx();
  return buildBlankDocx();
}

/** 读取已存在的文档二进制；缺失时抛错，绝不用空白文档覆盖真实丢失状态。 */
export async function readOfficeFile(row: OfficeDocumentRow): Promise<Buffer> {
  const absolute = resolveOfficePath(row.filePath);
  try {
    return await fs.promises.readFile(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("OFFICE_FILE_NOT_AVAILABLE");
    }
    throw error;
  }
}

/** 将完整内容写入同目录临时文件，随后由 CAS 成功者原子发布。 */
export async function stageOfficeFile(relativePath: string, buffer: Buffer): Promise<string> {
  const absolute = resolveOfficePath(relativePath);
  await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
  const temporary = `${absolute}.${crypto.randomUUID()}.tmp`;
  await fs.promises.writeFile(temporary, buffer);
  return temporary;
}

/** 发布已暂存文件；调用方必须先取得当前 revision 的保存权。 */
export async function commitOfficeFile(temporary: string, relativePath: string): Promise<void> {
  const absolute = resolveOfficePath(relativePath);
  await fs.promises.rename(temporary, absolute);
}

export async function removeOfficeStagingFile(temporary: string): Promise<void> {
  await fs.promises.rm(temporary, { force: true });
}

export async function writeOfficeFile(relativePath: string, buffer: Buffer): Promise<void> {
  const temporary = await stageOfficeFile(relativePath, buffer);
  try {
    await commitOfficeFile(temporary, relativePath);
  } finally {
    await removeOfficeStagingFile(temporary);
  }
}

/** 保存成功后将 revision 自增，使 OnlyOffice 的 document.key 失效并重新拉取。 */
export function bumpOfficeRevision(noteId: string): number {
  const db = getDb();
  db.prepare(`
    UPDATE office_documents
    SET revision = revision + 1, updatedAt = strftime('%Y-%m-%d %H:%M:%f', 'now')
    WHERE noteId = ?
  `).run(noteId);
  db.prepare(`
    UPDATE notes
    SET updatedAt = datetime('now'), version = version + 1
    WHERE id = ?
  `).run(noteId);
  const row = db.prepare("SELECT revision FROM office_documents WHERE noteId = ?").get(noteId) as
    | { revision: number }
    | undefined;
  return row?.revision ?? 1;
}

export interface SignedOfficeUrl {
  exp: number;
  sig: string;
}

function signPayload(noteId: string, purpose: string, exp: number, userId?: string): string {
  return crypto
    .createHmac("sha256", getOfficeUrlSecret())
    .update(`${purpose}:${noteId}:${exp}:${userId || ""}`)
    .digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export type OfficeUrlPurpose = "file" | "callback" | "conversion" | "export-source";

export function signOfficeUrl(noteId: string, purpose: OfficeUrlPurpose, userId?: string): SignedOfficeUrl {
  const ttl = purpose === "callback"
    ? CALLBACK_URL_TTL_SECONDS
    : purpose === "conversion" || purpose === "export-source"
      ? CONVERSION_URL_TTL_SECONDS
      : FILE_URL_TTL_SECONDS;
  const exp = Math.floor(Date.now() / 1000) + ttl;
  return { exp, sig: signPayload(noteId, purpose, exp, userId) };
}

export function verifyOfficeUrl(
  noteId: string,
  purpose: OfficeUrlPurpose,
  expRaw: string | undefined,
  sig: string | undefined,
  userId?: string,
): boolean {
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || !sig) return false;
  if (exp < Math.floor(Date.now() / 1000)) return false;
  return safeEqual(signPayload(noteId, purpose, exp, userId), sig);
}

export interface OfficeCallbackReceipt {
  noteId: string;
  callbackKey: string;
  status: number;
  downloadUrlHash: string;
  revisionBefore: number;
  revisionAfter: number;
}

export function hashOfficeCallbackUrl(url: string): string {
  return crypto.createHash("sha256").update(url).digest("hex");
}

export function findOfficeCallbackReceipt(
  noteId: string,
  callbackKey: string,
  status: number,
  downloadUrlHash: string,
): OfficeCallbackReceipt | undefined {
  return getDb().prepare(`
    SELECT noteId, callbackKey, status, downloadUrlHash, revisionBefore, revisionAfter
    FROM office_callback_receipts
    WHERE noteId = ? AND callbackKey = ? AND status = ? AND downloadUrlHash = ?
  `).get(noteId, callbackKey, status, downloadUrlHash) as OfficeCallbackReceipt | undefined;
}

export function latestOfficeCallbackReceiptForKey(
  noteId: string,
  callbackKey: string,
): OfficeCallbackReceipt | undefined {
  return getDb().prepare(`
    SELECT noteId, callbackKey, status, downloadUrlHash, revisionBefore, revisionAfter
    FROM office_callback_receipts
    WHERE noteId = ? AND callbackKey = ?
    ORDER BY revisionAfter DESC
    LIMIT 1
  `).get(noteId, callbackKey) as OfficeCallbackReceipt | undefined;
}

/** 原子完成 revision CAS 与回调回执；冲突时事务回滚，不更新笔记。 */
export function applyOfficeCallbackReceipt(
  receipt: Omit<OfficeCallbackReceipt, "revisionAfter">,
  publishFile?: () => void,
): number | null {
  const db = getDb();
  const nextRevision = receipt.revisionBefore + 1;
  const apply = db.transaction(() => {
    const result = db.prepare(`
      UPDATE office_documents
      SET revision = revision + 1, updatedAt = strftime('%Y-%m-%d %H:%M:%f', 'now')
      WHERE noteId = ? AND revision = ?
    `).run(receipt.noteId, receipt.revisionBefore);
    if (result.changes !== 1) return null;
    db.prepare(`
      INSERT INTO office_callback_receipts
        (noteId, callbackKey, status, downloadUrlHash, revisionBefore, revisionAfter)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      receipt.noteId,
      receipt.callbackKey,
      receipt.status,
      receipt.downloadUrlHash,
      receipt.revisionBefore,
      nextRevision,
    );
    db.prepare(`
      UPDATE notes
      SET updatedAt = datetime('now'), version = version + 1
      WHERE id = ?
    `).run(receipt.noteId);
    // 文件发布也在事务内：rename 失败会回滚 revision 与回执，允许 DS 使用同一 key 重试。
    publishFile?.();
    return nextRevision;
  });
  return apply.immediate() as number | null;
}
