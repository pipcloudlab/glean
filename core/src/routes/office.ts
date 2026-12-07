import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { existsSync, renameSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import jwt from "jsonwebtoken";

import { getDb } from "../db/schema.js";
import {
  capabilitiesToLegacyPermission,
  hasKnowledgeCapability,
  resolveKnowledgeNodeAccess,
} from "../services/knowledgeCapabilities.js";
import { createKnowledgeChild, KnowledgeTreeError } from "../services/knowledgeTree.js";
import { getUserWorkspaceRole, hasRole } from "../middleware/acl.js";
import { noteTagsRepository } from "../repositories/noteTagsRepository.js";
import {
  convertOfficeDocument,
  OfficeConversionError,
  readOfficeResponseBuffer,
} from "../services/officeConversion.js";
import {
  buildBlankOfficeFile,
  applyOfficeCallbackReceipt,
  findOfficeCallbackReceipt,
  latestOfficeCallbackReceiptForKey,
  hashOfficeCallbackUrl,
  getOfficeFeatureEnabled,
  getOnlyOfficeJwtSecret,
  getOnlyOfficePublicUrl,
  getOnlyOfficeServerUrl,
  isOfficeDocType,
  isOfficeFeatureUsable,
  isOfficeSourceFormat,
  OFFICE_IMPORT_MAX_BYTES,
  officeDocTypeFromFormat,
  officeDocTypeFromNoteType,
  officeDocumentTypeOf,
  officeFileName,
  officeMimeTypeOf,
  officeOoxmlFormatOf,
  officeRelativePath,
  insertOfficeDocumentRecord,
  readOfficeDocumentRow,
  readOfficeFile,
  readOfficeSettingsPublic,
  resolveOfficePath,
  signOfficeUrl,
  stageOfficeFile,
  removeOfficeStagingFile,
  validateOfficeOoxml,
  verifyOfficeUrl,
  writeOfficeFile,
  writeOfficeSettings,
  type OfficeDocType,
  type OfficeDocumentRow,
  type OfficeSourceFormat,
} from "../services/officeDocuments.js";

/**
 * Office HTTP API：
 * - 登录接口负责设置、能力、创建后的导入、编辑器配置与认证下载；
 * - file/callback/conversion-source 使用短期 HMAC URL，供 Document Server 访问；
 * - 所有笔记权限均复用知识树 ACL，不另建权限表。
 */
const app = new Hono();

function userIdOf(c: any): string {
  return c.req.header("X-User-Id") || "";
}

function requireAdmin(c: any): boolean {
  const me = getDb().prepare("SELECT role FROM users WHERE id = ?").get(userIdOf(c)) as
    | { role: string }
    | undefined;
  return me?.role === "admin";
}

/** 统一返回功能不可用错误；未配置与管理员关闭保持不同状态码。 */
function requireOfficeUsable(c: any): Response | null {
  if (!getOnlyOfficeServerUrl()) {
    return c.json({ error: "未配置 OnlyOffice 服务地址", code: "ONLYOFFICE_NOT_CONFIGURED" }, 503);
  }
  if (!getOfficeFeatureEnabled()) {
    return c.json({ error: "Office 功能已被管理员关闭", code: "OFFICE_FEATURE_DISABLED" }, 403);
  }
  return null;
}

/** GET /capabilities —— 任意登录用户读取新建/导入入口可用性。 */
app.get("/capabilities", (c) => {
  if (!userIdOf(c)) return c.json({ error: "请先登录", code: "UNAUTHORIZED" }, 401);
  const configured = !!getOnlyOfficeServerUrl();
  const featureEnabled = getOfficeFeatureEnabled();
  return c.json({
    configured,
    featureEnabled,
    enabled: configured && featureEnabled,
  });
});

/** GET /settings —— 管理员读取接入配置（密钥只返回是否配置，不回明文）。 */
app.get("/settings", (c) => {
  if (!requireAdmin(c)) return c.json({ error: "仅管理员可查看 OnlyOffice 配置" }, 403);
  return c.json(readOfficeSettingsPublic());
});

/** PUT /settings —— 管理员写入地址、密钥、回连地址与总开关。 */
app.put("/settings", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "仅管理员可配置 OnlyOffice" }, 403);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  if (body.featureEnabled !== undefined && typeof body.featureEnabled !== "boolean") {
    return c.json({ error: "featureEnabled 必须为布尔值", code: "OFFICE_SETTING_INVALID" }, 400);
  }
  try {
    return c.json(writeOfficeSettings({
      serverUrl: typeof body.serverUrl === "string" ? body.serverUrl : undefined,
      jwtSecret: typeof body.jwtSecret === "string" ? body.jwtSecret : undefined,
      publicUrl: typeof body.publicUrl === "string" ? body.publicUrl : undefined,
      featureEnabled: typeof body.featureEnabled === "boolean" ? body.featureEnabled : undefined,
    }));
  } catch (error) {
    return c.json({ error: (error as Error).message || "配置无效" }, 400);
  }
});

/** Document Server 回连 Glean 的公开地址，优先使用显式配置。 */
function resolvePublicBaseUrl(c: any): string {
  const configured = getOnlyOfficePublicUrl();
  if (configured) return configured;
  const requestUrl = new URL(c.req.url);
  const protocol = c.req.header("x-forwarded-proto") || requestUrl.protocol.replace(":", "");
  const host = c.req.header("x-forwarded-host") || c.req.header("host") || requestUrl.host;
  return `${protocol}://${host}`;
}

interface OfficeNoteRecord {
  title: string;
  userId: string;
  workspaceId: string | null;
  noteType: string;
}

/** 读取未删除的 Office 笔记基础字段。 */
function readOfficeNote(noteId: string): OfficeNoteRecord | null {
  const row = getDb().prepare(
    "SELECT title, userId, workspaceId, note_type AS noteType FROM notes WHERE id = ? AND isTrashed = 0",
  ).get(noteId) as OfficeNoteRecord | undefined;
  return row || null;
}

/** 为历史缺失元数据的记录构造兼容视图，不向数据库写假记录。 */
function fallbackDocumentRow(note: OfficeNoteRecord, docType: OfficeDocType, noteId: string): OfficeDocumentRow {
  return {
    noteId,
    userId: note.userId,
    workspaceId: null,
    docType,
    sourceFormat: officeOoxmlFormatOf(docType),
    filePath: officeRelativePath(noteId, docType),
    revision: 1,
    createdAt: "",
    updatedAt: "",
  };
}

/**
 * 解析本机实际存在文档文件的元数据；文件不在本机（如仅经同步到达的次级设备）时返回 null。
 * 历史记录缺元数据但文件在盘上时补建元数据行，使后续保存有 revision 锚点。
 */
function resolveStoredDocumentRow(note: OfficeNoteRecord, docType: OfficeDocType, noteId: string): OfficeDocumentRow | null {
  const expectedPath = officeRelativePath(noteId, docType);
  const stored = readOfficeDocumentRow(noteId);
  if (stored && (
    stored.docType !== docType
    || stored.filePath !== expectedPath
  )) {
    throw new OfficeMetadataConflictError();
  }
  if (stored && (stored.userId !== note.userId
    || (stored.workspaceId ?? null) !== (note.workspaceId ?? null))) {
    // 兼容 v152 前的历史转交：属主/空间以 notes 为事实源自动修复。
    getDb().prepare("UPDATE office_documents SET userId=?, workspaceId=?, updatedAt=? WHERE noteId=?")
      .run(note.userId, note.workspaceId, new Date().toISOString(), noteId);
    stored.userId = note.userId;
    stored.workspaceId = note.workspaceId;
  }
  const row = stored || fallbackDocumentRow(note, docType, noteId);
  let absolute: string;
  try {
    absolute = resolveOfficePath(row.filePath);
  } catch {
    return null;
  }
  if (!existsSync(absolute)) return null;
  if (!stored) {
    insertOfficeDocumentRecord({ noteId, userId: note.userId, workspaceId: note.workspaceId, docType });
    return readOfficeDocumentRow(noteId);
  }
  return stored;
}

/** 元数据与笔记类型/属主/规范路径不一致时拒绝服务，不能按错误类型读写文件。 */
class OfficeMetadataConflictError extends Error {
  constructor() {
    super("OFFICE_METADATA_CONFLICT");
    this.name = "OfficeMetadataConflictError";
  }
}

/** 将元数据冲突映射为受控 409。 */
function officeMetadataConflictResponse(error: unknown): Response | null {
  if (!(error instanceof OfficeMetadataConflictError)) return null;
  return new Response(JSON.stringify({ error: "文档元数据不一致，请联系管理员", code: "OFFICE_METADATA_CONFLICT" }), { status: 409 });
}

/** 解析本机文档行并把元数据冲突转换为 Hono 响应。 */
function resolveStoredDocumentRowSafe(
  note: OfficeNoteRecord,
  docType: OfficeDocType,
  noteId: string,
): OfficeDocumentRow | null | Response {
  try {
    return resolveStoredDocumentRow(note, docType, noteId);
  } catch (error) {
    const conflict = officeMetadataConflictResponse(error);
    if (conflict) return conflict;
    throw error;
  }
}

/** 校验笔记类型、知识树查看权限并返回元数据；row 为 null 表示文件不在本机。 */
function authorizeOfficeNote(noteId: string, userId: string): {
  note: OfficeNoteRecord;
  docType: OfficeDocType;
  row: OfficeDocumentRow | null;
  access: ReturnType<typeof resolveKnowledgeNodeAccess>;
} | Response {
  const note = readOfficeNote(noteId);
  if (!note) return new Response(JSON.stringify({ error: "文档不存在", code: "OFFICE_NOTE_NOT_FOUND" }), { status: 404 });
  const docType = officeDocTypeFromNoteType(note.noteType);
  if (!docType) return new Response(JSON.stringify({ error: "该笔记不是在线 Office 文档", code: "OFFICE_TYPE_INVALID" }), { status: 400 });
  const access = resolveKnowledgeNodeAccess(`note:${noteId}`, userId, getDb());
  if (!hasKnowledgeCapability(access, "canView")) {
    return new Response(JSON.stringify({ error: "无权访问该文档", code: "FORBIDDEN" }), { status: 403 });
  }
  let row: OfficeDocumentRow | null | Response;
  row = resolveStoredDocumentRowSafe(note, docType, noteId);
  if (row instanceof Response) return row;
  return {
    note,
    docType,
    row,
    access,
  };
}

/** 文件不在本机时统一返回受控 404，不用空白文档冒充原文档。 */
function fileUnavailableResponse(): Response {
  return new Response(JSON.stringify({ error: "文档内容不在当前设备", code: "OFFICE_FILE_NOT_AVAILABLE" }), { status: 404 });
}

/** 判断授权结果是否为错误响应。 */
function isErrorResponse(value: unknown): value is Response {
  return value instanceof Response;
}

/** GET /config/:noteId —— 生成编辑器配置；开关关闭时保留只读视图。 */
app.get("/config/:noteId", (c) => {
  const noteId = c.req.param("noteId");
  const userId = userIdOf(c);
  const serverUrl = getOnlyOfficeServerUrl();
  if (!serverUrl) {
    return c.json({ error: "未配置 OnlyOffice 服务地址", code: "ONLYOFFICE_NOT_CONFIGURED" }, 503);
  }

  const authorized = authorizeOfficeNote(noteId, userId);
  if (isErrorResponse(authorized)) return authorized;
  const { note, docType, row, access } = authorized;
  const featureEnabled = getOfficeFeatureEnabled();
  const fileAvailable = row !== null;
  const canEdit = fileAvailable && featureEnabled && hasKnowledgeCapability(access, "canEdit");
  const canDownload = hasKnowledgeCapability(access, "canDownload");
  if (!row) {
    return c.json({
      error: "文档内容不在当前设备", code: "OFFICE_FILE_NOT_AVAILABLE",
      serverUrl, docType, title: note.title, canEdit: false, canDownload, readOnly: true,
      readOnlyReason: "OFFICE_FILE_NOT_AVAILABLE",
    }, 404);
  }
  const fileType = officeOoxmlFormatOf(docType);
  const documentType = officeDocumentTypeOf(docType);
  const baseUrl = resolvePublicBaseUrl(c);
  const fileSignature = signOfficeUrl(noteId, "file", userId);
  const fileUrl = `${baseUrl}/api/office/file/${noteId}?exp=${fileSignature.exp}&sig=${fileSignature.sig}&uid=${encodeURIComponent(userId)}`;

  const username = (getDb().prepare("SELECT username FROM users WHERE id = ?").get(userId) as
    | { username: string }
    | undefined)?.username || "用户";

  // 开关关闭时禁止 DS 内置“下载为/打印”绕过转换导出；原文件下载走 Glean 自有接口。
  const viewerCanDownload = featureEnabled && canDownload;
  const editorConfig: Record<string, unknown> = {
    lang: "zh-CN",
    mode: canEdit ? "edit" : "view",
    user: { id: userId, name: username },
    customization: {
      autosave: canEdit,
      forcesave: canEdit,
      compactHeader: false,
      hideRightMenu: false,
      uiTheme: "theme-light",
    },
  };
  if (canEdit) {
    const callbackSignature = signOfficeUrl(noteId, "callback", userId);
    editorConfig.callbackUrl = `${baseUrl}/api/office/callback/${noteId}?exp=${callbackSignature.exp}&sig=${callbackSignature.sig}&uid=${encodeURIComponent(userId)}`;
  }

  const config: Record<string, unknown> = {
    document: {
      fileType,
      key: `${noteId}-${row.revision}`,
      title: `${note.title || "未命名文档"}.${fileType}`,
      url: fileUrl,
      permissions: {
        edit: canEdit,
        download: viewerCanDownload,
        print: viewerCanDownload,
        review: false,
        comment: canEdit,
      },
    },
    documentType,
    editorConfig,
  };

  const secret = getOnlyOfficeJwtSecret();
  if (secret) config.token = jwt.sign(config, secret, { algorithm: "HS256", expiresIn: "12h" });

  return c.json({
    serverUrl,
    docType,
    title: note.title,
    canEdit,
    canDownload,
    readOnly: !canEdit,
    readOnlyReason: !featureEnabled ? "OFFICE_FEATURE_DISABLED" : !canEdit ? "FORBIDDEN" : undefined,
    revision: row.revision,
    config,
  });
});

/** 构造带 ASCII 回退和 UTF-8 文件名的下载响应。 */
function officeDownloadResponse(
  buffer: Buffer,
  format: OfficeSourceFormat,
  title: string,
  noteId: string,
  disposition: "attachment" | "inline" = "attachment",
): Response {
  const safeTitle = (title || noteId || "office-document").replace(/[\r\n"]/g, "_");
  const encodedName = encodeURIComponent(`${safeTitle}.${format}`);
  return new Response(buffer as unknown as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": officeMimeTypeOf(format),
      "Content-Length": String(buffer.byteLength),
      "Content-Disposition": `${disposition}; filename="office.${format}"; filename*=UTF-8''${encodedName}`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** GET /file/:noteId?uid&exp&sig —— DS 拉取主文件；查看链接绑定用户并实时复查 ACL。 */
export async function handleOfficeFile(c: any) {
  const noteId = c.req.param("noteId");
  const userId = String(c.req.query("uid") || "");
  const fileValid = userId && verifyOfficeUrl(noteId, "file", c.req.query("exp"), c.req.query("sig"), userId);
  const exportValid = verifyOfficeUrl(noteId, "export-source", c.req.query("exp"), c.req.query("sig"));
  if (!fileValid && !exportValid) {
    return c.json({ error: "链接无效或已过期", code: "OFFICE_URL_INVALID" }, 403);
  }
  const note = readOfficeNote(noteId);
  const docType = note ? officeDocTypeFromNoteType(note.noteType) : null;
  if (!note || !docType) return c.json({ error: "文档不存在", code: "OFFICE_NOTE_NOT_FOUND" }, 404);
  if (fileValid) {
    const access = resolveKnowledgeNodeAccess(`note:${noteId}`, userId, getDb());
    if (!hasKnowledgeCapability(access, "canView")) {
      return c.json({ error: "查看权限已被撤销", code: "FORBIDDEN" }, 403);
    }
  }
  const row = resolveStoredDocumentRowSafe(note, docType, noteId);
  if (row instanceof Response) return row;
  if (!row) return fileUnavailableResponse();
  try {
    const buffer = await readOfficeFile(row);
    return officeDownloadResponse(buffer, officeOoxmlFormatOf(docType), note.title, noteId, "inline");
  } catch (error) {
    if ((error as Error).message === "OFFICE_FILE_PATH_INVALID") {
      return c.json({ error: "文档路径无效", code: "OFFICE_FILE_PATH_INVALID" }, 409);
    }
    if ((error as Error).message === "OFFICE_FILE_NOT_AVAILABLE") return fileUnavailableResponse();
    const conflict = officeMetadataConflictResponse(error);
    if (conflict) return conflict;
    throw error;
  }
}

/** 导入暂存文件只允许随机 UUID 文件名，避免读取 office 目录中的其他文件。 */
function importStagingRelativePath(conversionId: string, format: OfficeSourceFormat): string {
  if (!/^[0-9a-f-]{36}$/i.test(conversionId)) throw new Error("OFFICE_FILE_PATH_INVALID");
  return `office/imports/${conversionId}.${format}`;
}

/** GET /conversion-source/:id —— 转换服务读取已上传的旧版原文件。 */
export async function handleOfficeConversionSource(c: any) {
  const conversionId = c.req.param("conversionId");
  if (!verifyOfficeUrl(conversionId, "conversion", c.req.query("exp"), c.req.query("sig"))) {
    return c.json({ error: "链接无效或已过期", code: "OFFICE_URL_INVALID" }, 403);
  }
  const format = String(c.req.query("format") || "").toLowerCase();
  if (!isOfficeSourceFormat(format)) return c.json({ error: "格式无效", code: "OFFICE_FORMAT_INVALID" }, 400);
  try {
    const relativePath = importStagingRelativePath(conversionId, format);
    const buffer = await readOfficeResponseBuffer(new Response(await fs.readFile(resolveOfficePath(relativePath))), OFFICE_IMPORT_MAX_BYTES);
    return officeDownloadResponse(buffer, format, conversionId, conversionId, "inline");
  } catch {
    return c.json({ error: "临时文件不存在或已过期", code: "OFFICE_IMPORT_SOURCE_NOT_FOUND" }, 404);
  }
}

/** 将回调下载地址强制改写为已配置 DS 的协议/主机，阻断任意主机 SSRF。 */
function rewriteCallbackDownloadUrl(raw: string): string {
  const serverUrl = getOnlyOfficeServerUrl();
  const source = new URL(raw);
  if (!["http:", "https:"].includes(source.protocol) || source.username || source.password) {
    throw new Error("OFFICE_CALLBACK_URL_INVALID");
  }
  if (serverUrl) {
    const base = new URL(serverUrl);
    source.protocol = base.protocol;
    source.host = base.host;
  }
  return source.toString();
}

/** 校验回调 JWT；未配置密钥的存量环境继续依赖 HMAC 签名 URL。 */
function verifyCallbackToken(body: Record<string, unknown>, authorization: string | undefined): boolean {
  const secret = getOnlyOfficeJwtSecret();
  if (!secret) return true;
  const rawToken = typeof body.token === "string"
    ? body.token
    : authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!rawToken) return false;
  try {
    jwt.verify(rawToken, secret, { algorithms: ["HS256"] });
    return true;
  } catch {
    return false;
  }
}

const callbackQueues = new Map<string, Promise<void>>();

/** 同一笔记的回调串行落盘，避免并发读取同一 revision 后互相覆盖。 */
function enqueueOfficeCallback<T>(noteId: string, task: () => Promise<T>): Promise<T> {
  const previous = callbackQueues.get(noteId) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.catch(() => undefined).then(() => current);
  callbackQueues.set(noteId, tail);
  return previous.catch(() => undefined).then(async () => {
    try {
      return await task();
    } finally {
      release();
      if (callbackQueues.get(noteId) === tail) callbackQueues.delete(noteId);
    }
  });
}

/** POST /callback/:noteId —— Document Server 保存回调；关闭后禁止覆盖主文件。 */
export async function handleOfficeCallback(c: any) {
  const noteId = c.req.param("noteId");
  const callbackUserId = String(c.req.query("uid") || "");
  if (!callbackUserId || !verifyOfficeUrl(noteId, "callback", c.req.query("exp"), c.req.query("sig"), callbackUserId)) {
    return c.json({ error: "回调链接无效或已过期", code: "OFFICE_URL_INVALID" }, 403);
  }
  if (!getOnlyOfficeServerUrl()) {
    return c.json({ error: "未配置 OnlyOffice 服务地址", code: "ONLYOFFICE_NOT_CONFIGURED" }, 503);
  }
  if (!getOfficeFeatureEnabled()) {
    return c.json({ error: "Office 功能已被管理员关闭", code: "OFFICE_FEATURE_DISABLED" }, 403);
  }

  const note = readOfficeNote(noteId);
  const docType = note ? officeDocTypeFromNoteType(note.noteType) : null;
  if (!note || !docType) return c.json({ error: "文档不存在", code: "OFFICE_NOTE_NOT_FOUND" }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  if (!verifyCallbackToken(body, c.req.header("authorization"))) {
    return c.json({ error: "回调签名无效", code: "OFFICE_CALLBACK_JWT_INVALID" }, 403);
  }

  const status = Number(body.status);
  if (status === 2 || status === 6) {
    const downloadUrl = typeof body.url === "string" ? body.url : "";
    if (!downloadUrl) return c.json({ error: 0 });
    if (typeof body.key !== "string" || !body.key.startsWith(`${noteId}-`)) {
      return c.json({ error: "文档 key 无效", code: "OFFICE_REVISION_INVALID" }, 409);
    }
    const callbackKey = body.key;
    const downloadUrlHash = hashOfficeCallbackUrl(downloadUrl);

    return enqueueOfficeCallback(noteId, async () => {
      try {
        // 完全匹配的成功回执优先于文件检查：文件事后被移走，重放仍应幂等成功。
        const existingRow = readOfficeDocumentRow(noteId);
        const duplicate = existingRow
          ? findOfficeCallbackReceipt(noteId, callbackKey, status, downloadUrlHash)
          : undefined;
        if (duplicate && duplicate.revisionAfter <= existingRow!.revision) {
          return c.json({ error: 0, duplicate: true });
        }
        const row = resolveStoredDocumentRow(note, docType, noteId);
        if (!row) return fileUnavailableResponse();
        const callbackAccess = resolveKnowledgeNodeAccess(`note:${noteId}`, callbackUserId, getDb());
        if (!hasKnowledgeCapability(callbackAccess, "canEdit")) {
          return c.json({ error: "编辑权限已被撤销", code: "KNOWLEDGE_CAPABILITY_FORBIDDEN", required: "canEdit" }, 403);
        }
        const previousEvent = latestOfficeCallbackReceiptForKey(noteId, callbackKey);
        if (!previousEvent && callbackKey !== `${noteId}-${row.revision}`) {
          return c.json({ error: 0, stale: true });
        }
        if (previousEvent?.status === 2) {
          return c.json({ error: 0, stale: true });
        }
        const expectedRevision = previousEvent ? previousEvent.revisionAfter : row.revision;
        if (expectedRevision !== row.revision) {
          // 新会话或另一保存流程已推进 revision，旧 key 的后续事件不得覆盖。
          return c.json({ error: 0, stale: true });
        }
        const response = await fetch(rewriteCallbackDownloadUrl(downloadUrl), {
          redirect: "manual",
          headers: typeof body.token === "string" ? { Authorization: `Bearer ${body.token}` } : undefined,
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) throw new Error(`download failed: ${response.status}`);
        const buffer = await readOfficeResponseBuffer(response);
        await validateOfficeOoxml(buffer, officeOoxmlFormatOf(docType));
        const temporary = await stageOfficeFile(row.filePath, buffer);
        try {
          // CAS 成功者发布临时文件；其他实例的并发回调会放弃自己的副本。
          const nextRevision = applyOfficeCallbackReceipt({
            noteId,
            callbackKey,
            status,
            downloadUrlHash,
            revisionBefore: expectedRevision,
          }, () => {
            // better-sqlite3 事务为同步；文件 rename 也是同步操作。
            renameSync(temporary, resolveOfficePath(row.filePath));
          });
          if (nextRevision === null) {
            const concurrentDuplicate = findOfficeCallbackReceipt(noteId, callbackKey, status, downloadUrlHash);
            if (concurrentDuplicate) return c.json({ error: 0, duplicate: true });
            // 不同 URL/status 的并发事件没有取得保存权，不能确认成功，否则 DS 不会重试。
            return c.json({ error: 1, code: "OFFICE_CALLBACK_CONFLICT" }, 409);
          }
          console.log("[office] document saved", { noteId, status, revision: nextRevision, bytes: buffer.byteLength });
          return c.json({ error: 0 });
        } finally {
          await removeOfficeStagingFile(temporary);
        }
      } catch (error) {
        const conflict = officeMetadataConflictResponse(error);
        if (conflict) return conflict;
        console.error("[office] save failed", { noteId, status, error });
        return c.json({ error: 1, code: "OFFICE_SAVE_FAILED" }, 502);
      }
    });
  }

  // OnlyOffice 成功回调要求 {"error":0}；其余状态无需落盘。
  return c.json({ error: 0 });
}

/** 从 multipart 表单读取文件；Hono 在 Node 运行时提供 File 对象。 */
async function readUploadedOfficeFile(c: any): Promise<{ file: File; bytes: Buffer } | Response> {
  const declaredLength = Number(c.req.header("content-length") || 0);
  // multipart 边界和其他字段很小，预留 1MB；真实超限请求在解析前拒绝。
  if (Number.isFinite(declaredLength) && declaredLength > OFFICE_IMPORT_MAX_BYTES + 1024 * 1024) {
    return c.json({ error: "Office 文件不能超过 50MB", code: "OFFICE_FILE_TOO_LARGE" }, 413);
  }
  let body: Record<string, unknown>;
  try {
    body = await c.req.parseBody();
  } catch {
    return c.json({ error: "无法解析上传内容", code: "OFFICE_UPLOAD_INVALID" }, 400);
  }
  const file = body.file;
  if (!file || typeof file !== "object" || typeof (file as File).arrayBuffer !== "function") {
    return c.json({ error: "缺少 file 字段", code: "OFFICE_FILE_REQUIRED" }, 400);
  }
  const upload = file as File;
  if (upload.size > OFFICE_IMPORT_MAX_BYTES) {
    return c.json({ error: "Office 文件不能超过 50MB", code: "OFFICE_FILE_TOO_LARGE" }, 413);
  }
  const bytes = Buffer.from(await upload.arrayBuffer());
  if (bytes.length > OFFICE_IMPORT_MAX_BYTES) {
    return c.json({ error: "Office 文件不能超过 50MB", code: "OFFICE_FILE_TOO_LARGE" }, 413);
  }
  (c as any).officeUploadFields = body;
  return { file: upload, bytes };
}

/** 将知识库错误映射为现有路由一致的 JSON 响应。 */
function mapKnowledgeError(c: any, error: unknown): Response {
  if (error instanceof KnowledgeTreeError) {
    return c.json({ error: error.message, code: error.code, ...error.details }, error.status as any);
  }
  console.error("[office] knowledge tree operation failed", error);
  return c.json({ error: "文档创建失败", code: "OFFICE_CREATE_FAILED" }, 500);
}

/** POST /import —— 校验/转换后创建笔记、树节点和主文件。 */
app.post("/import", async (c) => {
  const unavailable = requireOfficeUsable(c);
  if (unavailable) return unavailable;

  const uploaded = await readUploadedOfficeFile(c);
  if (isErrorResponse(uploaded)) return uploaded;
  const { file, bytes } = uploaded;
  const fields = (c as any).officeUploadFields as Record<string, unknown>;
  const rawParentId = typeof fields.parentId === "string" ? fields.parentId.trim() : "";
  const parentId = rawParentId || null;
  const rawWorkspaceId = typeof fields.workspaceId === "string" ? fields.workspaceId.trim() : "";
  const workspaceId = !rawWorkspaceId || rawWorkspaceId === "personal" ? null : rawWorkspaceId;

  const originalName = path.basename(file.name || "");
  const extension = originalName.includes(".")
    ? originalName.split(".").pop()!.toLowerCase()
    : "";
  if (!isOfficeSourceFormat(extension)) {
    return c.json({ error: "仅支持 doc/docx/xls/xlsx/ppt/pptx 文件", code: "OFFICE_FORMAT_UNSUPPORTED" }, 400);
  }
  const docType = officeDocTypeFromFormat(extension);
  if (!docType) return c.json({ error: "Office 文档类型无效", code: "OFFICE_TYPE_INVALID" }, 400);

  // 转换前先验证目标父节点或团队根目录，避免无权限请求消耗 Conversion API。
  if (parentId) {
    const parentAccess = resolveKnowledgeNodeAccess(parentId, userIdOf(c), getDb());
    if (!hasKnowledgeCapability(parentAccess, "canCreate")) {
      return c.json({ error: "没有在此处新建内容的权限", code: "KNOWLEDGE_CAPABILITY_FORBIDDEN" }, 403);
    }
  } else if (workspaceId) {
    const db = getDb();
    const userId = userIdOf(c);
    const owner = db.prepare("SELECT ownerId FROM workspaces WHERE id = ?").get(workspaceId) as { ownerId: string } | undefined;
    const role = owner?.ownerId === userId ? "owner" : getUserWorkspaceRole(workspaceId, userId);
    if (!hasRole(role, "editor")) {
      return c.json({ error: "没有在当前团队空间新建内容的权限", code: "KNOWLEDGE_CAPABILITY_FORBIDDEN" }, 403);
    }
  }

  const title = originalName.replace(/\.[^.]+$/, "").trim() || "未命名文档";
  const ooxmlFormat = officeOoxmlFormatOf(docType);
  const isOoxml = extension === ooxmlFormat;
  const conversionId = randomUUID();
  const stagingPath = importStagingRelativePath(conversionId, extension);
  let finalPath: string | null = null;
  let created = false;
  let noteId = "";

  try {
    let finalBuffer: Buffer;
    if (isOoxml) {
      try {
        await validateOfficeOoxml(bytes, ooxmlFormat);
      } catch (error) {
        return c.json({
          error: "Office 文件已损坏或缺少必要内容",
          code: (error as Error).message || "OFFICE_FILE_INVALID",
        }, 400);
      }
      // 新版文件必须逐字节保留，不能重新压缩或改写。
      finalBuffer = bytes;
    } else {
      await writeOfficeFile(stagingPath, bytes);
      const baseUrl = resolvePublicBaseUrl(c);
      const signature = signOfficeUrl(conversionId, "conversion");
      const sourceUrl = `${baseUrl}/api/office/conversion-source/${conversionId}?format=${extension}&exp=${signature.exp}&sig=${signature.sig}`;
      finalBuffer = await convertOfficeDocument({
        sourceFormat: extension,
        outputFormat: ooxmlFormat,
        sourceUrl,
        title: originalName,
        key: `import-${conversionId}`,
      });
      await validateOfficeOoxml(finalBuffer, ooxmlFormat);
    }

    noteId = randomUUID();
    finalPath = officeRelativePath(noteId, docType);
    await writeOfficeFile(finalPath, finalBuffer);

    let node;
    try {
      node = createKnowledgeChild({
        actorUserId: userIdOf(c),
        workspaceId,
        parentId,
        nodeType: "office",
        title,
        noteId,
        officeDocType: docType,
        officeSourceFormat: extension,
      });
      created = true;
    } catch (error) {
      await fs.rm(resolveOfficePath(finalPath!), { force: true }).catch(() => undefined);
      finalPath = null;
      return mapKnowledgeError(c, error);
    }

    const db = getDb();
    const note = db.prepare(`
      SELECT notes.*, notes.note_type AS noteType,
        CASE WHEN EXISTS(SELECT 1 FROM favorites f WHERE f.noteId = notes.id AND f.userId = ?) THEN 1 ELSE 0 END AS isFavorite
      FROM notes WHERE notes.id = ?
    `).get(userIdOf(c), noteId) as Record<string, unknown>;
    const access = resolveKnowledgeNodeAccess(node.id, userIdOf(c), db);
    return c.json({
      noteId,
      note: {
        ...note,
        tags: noteTagsRepository.listTagsByNoteId(noteId),
        permission: capabilitiesToLegacyPermission(access.capabilities),
        treeNodeId: node.id,
      },
      node,
    }, 201);
  } catch (error) {
    if (finalPath && !created) {
      await fs.rm(resolveOfficePath(finalPath!), { force: true }).catch(() => undefined);
    }
    if (error instanceof OfficeConversionError) {
      return c.json({ error: error.message, code: error.code }, error.status as any);
    }
    console.error("[office] import failed", error);
    return c.json({ error: "Office 导入失败", code: "OFFICE_IMPORT_FAILED" }, 500);
  } finally {
    await fs.rm(resolveOfficePath(stagingPath), { force: true }).catch(() => undefined);
  }
});

/** GET /download/:noteId?format=... —— 原文件免转换；旧版导出强制总开关。 */
app.get("/download/:noteId", async (c) => {
  const noteId = c.req.param("noteId");
  const userId = userIdOf(c);
  if (!userId) return c.json({ error: "请先登录", code: "UNAUTHORIZED" }, 401);
  const authorized = authorizeOfficeNote(noteId, userId);
  if (isErrorResponse(authorized)) return authorized;
  const { note, docType, row, access } = authorized;
  if (!hasKnowledgeCapability(access, "canDownload")) {
    return c.json({ error: "没有下载或导出该文档的权限", code: "KNOWLEDGE_CAPABILITY_FORBIDDEN", required: "canDownload" }, 403);
  }
  const requested = (c.req.query("format") || officeOoxmlFormatOf(docType)).toLowerCase();
  if (!isOfficeSourceFormat(requested)) {
    return c.json({ error: "不支持的导出格式", code: "OFFICE_FORMAT_UNSUPPORTED" }, 400);
  }
  const currentFormat = officeOoxmlFormatOf(docType);
  // 用户 2026-12-06 批准缩减范围：OnlyOffice 10 不支持 DOCX→DOC、PPTX→PPT，
  // Word/PowerPoint 仅保留新格式；旧格式仍可导入，Excel 保留 XLS 导出。
  const allowedFormats: OfficeSourceFormat[] = [currentFormat];
  if (currentFormat === "xlsx") allowedFormats.push("xls");
  if (!allowedFormats.includes(requested)) {
    return c.json({ error: "目标格式与文档类型不匹配", code: "OFFICE_FORMAT_NOT_ALLOWED" }, 400);
  }

  if (!row) return fileUnavailableResponse();
  try {
    if (requested === currentFormat) {
      const buffer = await readOfficeFile(row);
      return officeDownloadResponse(buffer, currentFormat, note.title, noteId);
    }

    const unavailable = requireOfficeUsable(c);
    if (unavailable) return unavailable;
    const baseUrl = resolvePublicBaseUrl(c);
    const signature = signOfficeUrl(noteId, "export-source");
    const sourceUrl = `${baseUrl}/api/office/file/${noteId}?exp=${signature.exp}&sig=${signature.sig}`;
    const buffer = await convertOfficeDocument({
      sourceFormat: currentFormat,
      outputFormat: requested,
      sourceUrl,
      title: `${note.title || noteId}.${currentFormat}`,
      key: `export-${noteId}-${Date.now()}-${randomUUID()}`,
    });
    if (!buffer.length) {
      return c.json({ error: "转换结果为空", code: "OFFICE_CONVERSION_RESULT_INVALID" }, 502);
    }
    // 导出只返回临时结果，绝不覆盖当前 OOXML 主文件。
    return officeDownloadResponse(buffer, requested, note.title, noteId);
  } catch (error) {
    if (error instanceof OfficeConversionError) {
      return c.json({ error: error.message, code: error.code }, error.status as any);
    }
    if ((error as Error).message === "OFFICE_FILE_PATH_INVALID") {
      return c.json({ error: "文档路径无效", code: "OFFICE_FILE_PATH_INVALID" }, 409);
    }
    if ((error as Error).message === "OFFICE_FILE_NOT_AVAILABLE") return fileUnavailableResponse();
    const conflict = officeMetadataConflictResponse(error);
    if (conflict) return conflict;
    console.error("[office] download failed", { noteId, format: requested, error });
    return c.json({ error: "Office 下载失败", code: "OFFICE_DOWNLOAD_FAILED" }, 500);
  }
});

export default app;
