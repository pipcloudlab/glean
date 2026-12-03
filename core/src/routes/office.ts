import { Hono } from "hono";
import jwt from "jsonwebtoken";

import { getDb } from "../db/schema.js";
import { hasKnowledgeCapability, resolveKnowledgeNodeAccess } from "../services/knowledgeCapabilities.js";
import {
  bumpOfficeRevision,
  getOnlyOfficeJwtSecret,
  getOnlyOfficePublicUrl,
  getOnlyOfficeServerUrl,
  officeDocTypeFromNoteType,
  officeRelativePath,
  readOfficeDocumentRow,
  readOfficeFile,
  readOfficeSettingsPublic,
  signOfficeUrl,
  verifyOfficeUrl,
  writeOfficeFile,
  writeOfficeSettings,
  type OfficeDocType,
} from "../services/officeDocuments.js";

/**
 * OnlyOffice 接入的三个接口：
 *   GET  /api/office/config/:noteId           需要 Glean JWT，返回编辑器配置
 *   GET  /api/office/file/:noteId?exp&sig     免 JWT，Document Server 拉取文档
 *   POST /api/office/callback/:noteId?exp&sig 免 JWT，Document Server 保存回调
 *
 * 免 JWT 的两个接口用 HMAC 签名 URL（noteId + 过期时间）授权：
 * Document Server 不会携带 Glean 的 JWT，且回调可能发生在数小时后。
 */
const app = new Hono();

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function userIdOf(c: any): string {
  return c.req.header("X-User-Id") || "";
}

function requireAdmin(c: any): boolean {
  const me = getDb().prepare("SELECT role FROM users WHERE id = ?").get(userIdOf(c)) as
    | { role: string }
    | undefined;
  return me?.role === "admin";
}

/** GET /settings —— 管理员读取接入配置（密钥只返回是否配置，不回明文）。 */
app.get("/settings", (c) => {
  if (!requireAdmin(c)) return c.json({ error: "仅管理员可查看 OnlyOffice 配置" }, 403);
  return c.json(readOfficeSettingsPublic());
});

/** PUT /settings —— 管理员写入接入配置；界面配置优先，环境变量兜底。 */
app.put("/settings", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "仅管理员可配置 OnlyOffice" }, 403);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  try {
    return c.json(writeOfficeSettings({
      serverUrl: typeof body.serverUrl === "string" ? body.serverUrl : undefined,
      jwtSecret: typeof body.jwtSecret === "string" ? body.jwtSecret : undefined,
      publicUrl: typeof body.publicUrl === "string" ? body.publicUrl : undefined,
    }));
  } catch (error) {
    return c.json({ error: (error as Error).message || "配置无效" }, 400);
  }
});

/** Document Server 运行在容器内，必须拿到浏览器可达、且 DS 也能回连的 Glean 地址。 */
function resolvePublicBaseUrl(c: any): string {
  const configured = getOnlyOfficePublicUrl();
  if (configured) return configured;
  const requestUrl = new URL(c.req.url);
  const protocol = c.req.header("x-forwarded-proto") || requestUrl.protocol.replace(":", "");
  const host = c.req.header("x-forwarded-host") || c.req.header("host") || requestUrl.host;
  return `${protocol}://${host}`;
}

function readOfficeNote(noteId: string): { title: string; userId: string; noteType: string } | null {
  const row = getDb().prepare(
    "SELECT title, userId, note_type AS noteType FROM notes WHERE id = ? AND isTrashed = 0",
  ).get(noteId) as { title: string; userId: string; noteType: string } | undefined;
  return row || null;
}

/** GET /config/:noteId —— 生成 OnlyOffice DocEditor 配置（含 JWT 签名）。 */
app.get("/config/:noteId", (c) => {
  const noteId = c.req.param("noteId");
  const userId = userIdOf(c);
  const serverUrl = getOnlyOfficeServerUrl();
  if (!serverUrl) {
    return c.json({
      error: "未配置 OnlyOffice 服务地址（ONLYOFFICE_URL）",
      code: "ONLYOFFICE_NOT_CONFIGURED",
    }, 503);
  }

  const note = readOfficeNote(noteId);
  if (!note) return c.json({ error: "文档不存在", code: "OFFICE_NOTE_NOT_FOUND" }, 404);
  const docType: OfficeDocType | null = officeDocTypeFromNoteType(note.noteType);
  if (!docType) return c.json({ error: "该笔记不是在线 Office 文档", code: "OFFICE_TYPE_INVALID" }, 400);

  const access = resolveKnowledgeNodeAccess(`note:${noteId}`, userId, getDb());
  if (!hasKnowledgeCapability(access, "canView")) {
    return c.json({ error: "无权访问该文档", code: "FORBIDDEN" }, 403);
  }
  const canEdit = hasKnowledgeCapability(access, "canEdit");

  const documentRow = readOfficeDocumentRow(noteId);
  if (!documentRow) {
    return c.json({ error: "文档数据缺失，请重新创建", code: "OFFICE_DOCUMENT_MISSING" }, 409);
  }

  const fileType = docType === "excel" ? "xlsx" : "docx";
  const documentType = docType === "excel" ? "cell" : "word";
  const baseUrl = resolvePublicBaseUrl(c);
  const fileSignature = signOfficeUrl(noteId, "file");
  const callbackSignature = signOfficeUrl(noteId, "callback");
  const fileUrl = `${baseUrl}/api/office/file/${noteId}?exp=${fileSignature.exp}&sig=${fileSignature.sig}`;
  const callbackUrl = `${baseUrl}/api/office/callback/${noteId}?exp=${callbackSignature.exp}&sig=${callbackSignature.sig}`;

  const username = (getDb().prepare("SELECT username FROM users WHERE id = ?").get(userId) as
    | { username: string }
    | undefined)?.username || "用户";

  const config: Record<string, unknown> = {
    document: {
      fileType,
      key: `${noteId}-${documentRow.revision}`,
      title: `${note.title || "未命名文档"}.${fileType}`,
      url: fileUrl,
      permissions: {
        edit: canEdit,
        download: true,
        print: true,
        review: false,
        comment: canEdit,
      },
    },
    documentType,
    editorConfig: {
      callbackUrl,
      lang: "zh-CN",
      mode: canEdit ? "edit" : "view",
      user: { id: userId, name: username },
      customization: {
        autosave: true,
        forcesave: true,
        compactHeader: false,
        hideRightMenu: false,
        uiTheme: "theme-light",
      },
    },
  };

  const secret = getOnlyOfficeJwtSecret();
  if (secret) {
    config.token = jwt.sign(config, secret, { algorithm: "HS256", expiresIn: "12h" });
  }

  return c.json({
    serverUrl,
    docType,
    title: note.title,
    canEdit,
    revision: documentRow.revision,
    config,
  });
});

/** GET /file/:noteId —— 免 JWT 的文档下载（HMAC 签名）。 */
export async function handleOfficeFile(c: any) {
  const noteId = c.req.param("noteId");
  if (!verifyOfficeUrl(noteId, "file", c.req.query("exp"), c.req.query("sig"))) {
    return c.json({ error: "链接无效或已过期", code: "OFFICE_URL_INVALID" }, 403);
  }
  const note = readOfficeNote(noteId);
  const docType = note ? officeDocTypeFromNoteType(note.noteType) : null;
  if (!note || !docType) return c.json({ error: "文档不存在", code: "OFFICE_NOTE_NOT_FOUND" }, 404);
  const row = readOfficeDocumentRow(noteId) || {
    noteId,
    userId: note.userId,
    workspaceId: null,
    docType,
    filePath: officeRelativePath(noteId, docType),
    revision: 1,
    createdAt: "",
    updatedAt: "",
  };
  const buffer = await readOfficeFile(row);
  return new Response(buffer as unknown as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": docType === "excel" ? XLSX_MIME : DOCX_MIME,
      "Content-Length": String(buffer.byteLength),
      "Content-Disposition": `inline; filename="${encodeURIComponent(note.title || noteId)}.${docType === "excel" ? "xlsx" : "docx"}"`,
      "Cache-Control": "no-store",
    },
  });
}

/** 将 Document Server 回调里的缓存地址改写到浏览器可达的 DS 地址。 */
function rewriteDownloadUrl(raw: string): string {
  const serverUrl = getOnlyOfficeServerUrl();
  const source = new URL(raw);
  if (!serverUrl) return source.toString();
  const base = new URL(serverUrl);
  source.protocol = base.protocol;
  source.host = base.host;
  return source.toString();
}

/** POST /callback/:noteId —— 免 JWT 的保存回调（HMAC 签名）。 */
export async function handleOfficeCallback(c: any) {
  const noteId = c.req.param("noteId");
  if (!verifyOfficeUrl(noteId, "callback", c.req.query("exp"), c.req.query("sig"))) {
    return c.json({ error: "回调链接无效或已过期", code: "OFFICE_URL_INVALID" }, 403);
  }

  const note = readOfficeNote(noteId);
  const docType = note ? officeDocTypeFromNoteType(note.noteType) : null;
  if (!note || !docType) return c.json({ error: "文档不存在", code: "OFFICE_NOTE_NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const status = Number(body.status);

  // 2 = 编辑结束可保存；6 = 强制保存（forcesave）。其余状态无需落盘。
  if (status === 2 || status === 6) {
    const downloadUrl = typeof body.url === "string" ? body.url : "";
    if (!downloadUrl) {
      console.warn("[office] callback missing url", { noteId, status });
      return c.json({ error: 0 });
    }
    try {
      const response = await fetch(rewriteDownloadUrl(downloadUrl), {
        headers: typeof body.token === "string" ? { Authorization: `Bearer ${body.token}` } : undefined,
      });
      if (!response.ok) throw new Error(`download failed: ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      const row = readOfficeDocumentRow(noteId);
      const relativePath = row?.filePath || officeRelativePath(noteId, docType);
      await writeOfficeFile(relativePath, buffer);
      bumpOfficeRevision(noteId);
      console.log("[office] document saved", { noteId, status, bytes: buffer.byteLength });
    } catch (error) {
      console.error("[office] save failed", { noteId, status, error });
    }
  }

  // OnlyOffice 要求回调始终返回 {"error":0}，否则会反复重试。
  return c.json({ error: 0 });
}

export default app;
