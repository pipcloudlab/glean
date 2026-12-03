import crypto from "crypto";
import fs from "fs";
import path from "path";
import JSZip from "jszip";

import { getDb } from "../db/schema.js";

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

export type OfficeDocType = "word" | "excel";
export type OfficeNoteType = "office-word" | "office-excel";

const DATA_DIR = process.env.ELECTRON_USER_DATA || path.join(process.cwd(), "data");
const OFFICE_DIR = path.join(DATA_DIR, "office");

const FILE_URL_TTL_SECONDS = 12 * 60 * 60;
const CALLBACK_URL_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface OfficeDocumentRow {
  noteId: string;
  userId: string;
  workspaceId: string | null;
  docType: OfficeDocType;
  filePath: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export function officeNoteTypeOf(docType: OfficeDocType): OfficeNoteType {
  return docType === "excel" ? "office-excel" : "office-word";
}

export function officeDocTypeFromNoteType(noteType: string | null | undefined): OfficeDocType | null {
  if (noteType === "office-excel") return "excel";
  if (noteType === "office-word") return "word";
  return null;
}

export function isOfficeNoteType(noteType: string | null | undefined): boolean {
  return officeDocTypeFromNoteType(noteType) !== null;
}

/** 浏览器访问 Document Server 的地址（写入前端 api.js 与 iframe）。 */
export function getOnlyOfficeServerUrl(): string {
  return (process.env.ONLYOFFICE_URL || "").trim().replace(/\/+$/, "");
}

/** Document Server 的 JWT 密钥；为空表示 DS 未启用 JWT。 */
export function getOnlyOfficeJwtSecret(): string {
  return (process.env.ONLYOFFICE_JWT_SECRET || "").trim();
}

/** 用于 Glean 自身的文件下载 / 回调 URL 签名。 */
function getOfficeUrlSecret(): string {
  return (process.env.ONLYOFFICE_JWT_SECRET || process.env.JWT_SECRET || "glean-default-secret").trim();
}

export function getOfficeDir(): string {
  if (!fs.existsSync(OFFICE_DIR)) fs.mkdirSync(OFFICE_DIR, { recursive: true });
  return OFFICE_DIR;
}

export function officeFileName(noteId: string, docType: OfficeDocType): string {
  return `${noteId}.${docType === "excel" ? "xlsx" : "docx"}`;
}

/** 相对 DATA_DIR 的存储路径，落库用；避免把部署机器的绝对路径写进数据库。 */
export function officeRelativePath(noteId: string, docType: OfficeDocType): string {
  return path.posix.join("office", officeFileName(noteId, docType));
}

function resolveOfficePath(relativePath: string): string {
  const normalized = relativePath.replace(/^\/+/, "");
  const absolute = path.resolve(DATA_DIR, normalized);
  const root = path.resolve(DATA_DIR);
  if (absolute !== root && !absolute.startsWith(root + path.sep)) {
    throw new Error("OFFICE_FILE_PATH_INVALID");
  }
  return absolute;
}

export function readOfficeDocumentRow(noteId: string): OfficeDocumentRow | null {
  return (getDb().prepare(`
    SELECT noteId, userId, workspaceId, docType, filePath, revision, createdAt, updatedAt
    FROM office_documents WHERE noteId = ?
  `).get(noteId) as OfficeDocumentRow | undefined) || null;
}

export function insertOfficeDocumentRecord(input: {
  noteId: string;
  userId: string;
  workspaceId: string | null;
  docType: OfficeDocType;
}): void {
  getDb().prepare(`
    INSERT OR IGNORE INTO office_documents (noteId, userId, workspaceId, docType, filePath, revision)
    VALUES (?, ?, ?, ?, ?, 1)
  `).run(
    input.noteId,
    input.userId,
    input.workspaceId,
    input.docType,
    officeRelativePath(input.noteId, input.docType),
  );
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

/**
 * 读取文档二进制；文件缺失时按 docType 生成一份空白文档并落盘，
 * 兼容"先建笔记、文件尚未生成"以及手工清理 data 目录后的自愈。
 */
export async function readOfficeFile(row: OfficeDocumentRow): Promise<Buffer> {
  const absolute = resolveOfficePath(row.filePath);
  if (fs.existsSync(absolute)) return fs.promises.readFile(absolute);
  const blank = row.docType === "excel" ? await buildBlankXlsx() : await buildBlankDocx();
  await writeOfficeFile(row.filePath, blank);
  return blank;
}

export async function writeOfficeFile(relativePath: string, buffer: Buffer): Promise<void> {
  const absolute = resolveOfficePath(relativePath);
  await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
  const temporary = `${absolute}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, buffer);
    await fs.promises.rename(temporary, absolute);
  } finally {
    await fs.promises.rm(temporary, { force: true });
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

function signPayload(noteId: string, purpose: string, exp: number): string {
  return crypto
    .createHmac("sha256", getOfficeUrlSecret())
    .update(`${purpose}:${noteId}:${exp}`)
    .digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function signOfficeUrl(noteId: string, purpose: "file" | "callback"): SignedOfficeUrl {
  const ttl = purpose === "callback" ? CALLBACK_URL_TTL_SECONDS : FILE_URL_TTL_SECONDS;
  const exp = Math.floor(Date.now() / 1000) + ttl;
  return { exp, sig: signPayload(noteId, purpose, exp) };
}

export function verifyOfficeUrl(
  noteId: string,
  purpose: "file" | "callback",
  expRaw: string | undefined,
  sig: string | undefined,
): boolean {
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || !sig) return false;
  if (exp < Math.floor(Date.now() / 1000)) return false;
  return safeEqual(signPayload(noteId, purpose, exp), sig);
}
