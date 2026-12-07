import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import test, { after, before, beforeEach } from "node:test";
import { Hono } from "hono";

import { closeDb, getDb } from "../src/db/schema.js";
import knowledgeTreeRouter from "../src/routes/knowledge-tree.js";
import officeRouter, {
  handleOfficeCallback,
  handleOfficeFile,
} from "../src/routes/office.js";
import {
  buildBlankOfficeFile,
  applyOfficeCallbackReceipt,
  getOfficeFeatureEnabled,
  officeDocTypeFromNoteType,
  officeDocumentTypeOf,
  officeMimeTypeOf,
  officeNoteTypeOf,
  officeOoxmlFormatOf,
  OFFICE_IMPORT_MAX_BYTES,
  readOfficeDocumentRow,
  resolveOfficePath,
  signOfficeUrl,
  validateOfficeOoxml,
  writeOfficeSettings,
  type OfficeDocType,
  type OfficeSourceFormat,
} from "../src/services/officeDocuments.js";
import { createKnowledgeChild } from "../src/services/knowledgeTreeCore.js";
import { KnowledgeTreeError } from "../src/services/knowledgeTree.js";
import { setKnowledgeNodeRole } from "../src/services/knowledgeCapabilities.js";
import Database from "better-sqlite3";
import { officeDocumentsMigration } from "../src/db/officeDocumentsMigration.js";
import { officeDocumentsHubMigration } from "../src/db/officeDocumentsHubMigration.js";
import { officeDocumentOwnershipMigration } from "../src/db/officeDocumentOwnershipMigration.js";

const app = new Hono();
app.route("/api/office", officeRouter);
app.route("/api/knowledge-tree", knowledgeTreeRouter);
app.get("/api/office/file/:noteId", handleOfficeFile);
app.post("/api/office/callback/:noteId", handleOfficeCallback);

const OWNER = "office-hub-owner";
const OUTSIDER = "office-hub-outsider";
const WORKSPACE = "office-hub-workspace";
const DS_URL = "http://onlyoffice.test";
const BASE_URL = "http://glean.test";

let folderId = "";
let originalFetch: typeof fetch;
let conversionCalls: Array<Record<string, unknown>> = [];
let callbackDownloads = 0;
let conversionResponder: ((body: Record<string, unknown>) => Promise<Response>) | null = null;

/** 发送带用户身份和 JSON 请求体的应用请求。 */
function jsonRequest(method: string, path: string, userId = OWNER, body?: unknown): Promise<Response> {
  return app.request(path, {
    method,
    headers: { "X-User-Id": userId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** 构造 multipart 导入请求；parentId 为空字符串表示根级。 */
function importRequest(
  bytes: Buffer | Blob,
  filename: string,
  parent: string | null = folderId,
  userId = OWNER,
  workspaceId = "",
): Promise<Response> {
  const form = new FormData();
  const file = bytes instanceof Blob ? bytes : new File([bytes as unknown as BlobPart], filename);
  form.append("file", file, filename);
  form.append("parentId", parent || "");
  form.append("workspaceId", workspaceId);
  return app.request("/api/office/import", {
    method: "POST",
    headers: { "X-User-Id": userId },
    body: form,
  });
}

/** 读取 JSON 并断言 HTTP 状态。 */
async function readJson<T = Record<string, unknown>>(response: Response, expected = 200): Promise<T> {
  assert.equal(response.status, expected, await response.clone().text());
  return await response.json() as T;
}

/** 通过真实知识树路由创建 Office 节点，返回笔记与节点 ID。 */
async function createOffice(docType: OfficeDocType, parent = folderId, userId = OWNER): Promise<{ noteId: string; nodeId: string; node: any }> {
  const response = await jsonRequest("POST", "/api/knowledge-tree/nodes", userId, {
    parentId: parent,
    nodeType: "office",
    docType,
    title: `测试-${docType}`,
  });
  const node = await readJson<any>(response, 201);
  assert.equal(node.noteType, officeNoteTypeOf(docType));
  return { noteId: node.resourceId, nodeId: node.id, node };
}

/** 为回调生成短期 HMAC 签名 URL。 */
function callbackPath(noteId: string, revision: number, userId = OWNER): string {
  const signature = signOfficeUrl(noteId, "callback", userId);
  return `/api/office/callback/${noteId}?exp=${signature.exp}&sig=${signature.sig}&uid=${encodeURIComponent(userId)}`;
}

/** 统计当前用户可见的 Office 笔记记录数。 */
function officeRowCount(): number {
  return (getDb().prepare("SELECT COUNT(*) AS count FROM office_documents").get() as { count: number }).count;
}

before(() => {
  process.env.JWT_SECRET = "office-hub-test-secret";
  delete process.env.ONLYOFFICE_URL;
  delete process.env.ONLYOFFICE_JWT_SECRET;
  delete process.env.GLEAN_PUBLIC_URL;
  process.env.OFFICE_CONVERSION_TIMEOUT_MS = "80";
  process.env.OFFICE_CONVERSION_POLL_MS = "2";
  const db = getDb();
  for (const id of [OWNER, OUTSIDER]) {
    db.prepare("INSERT OR IGNORE INTO users(id,username,passwordHash,role) VALUES (?,?,?,?)").run(id, id, "unused", "user");
  }
  db.prepare("INSERT OR IGNORE INTO workspaces(id,name,ownerId) VALUES (?,?,?)").run(WORKSPACE, "Office 测试团队", OWNER);
  db.prepare("INSERT OR IGNORE INTO workspace_members(workspaceId,userId,role) VALUES (?,?,?)").run(WORKSPACE, OWNER, "owner");
  const folder = createKnowledgeChild({
    actorUserId: OWNER,
    workspaceId: null,
    parentId: null,
    nodeType: "folder",
    title: "Office 测试文件夹",
  });
  folderId = folder.id;
  originalFetch = globalThis.fetch;
});

beforeEach(() => {
  writeOfficeSettings({
    serverUrl: DS_URL,
    jwtSecret: "",
    publicUrl: BASE_URL,
    featureEnabled: true,
  });
  conversionCalls = [];
  callbackDownloads = 0;
  conversionResponder = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${DS_URL}/converter` || url === `${DS_URL}/ConvertService.ashx`) {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      conversionCalls.push(body);
      if (conversionResponder) return conversionResponder(body);
      return Response.json({ endConvert: true, fileUrl: `${DS_URL}/result/${body.key}` });
    }
    if (url.startsWith(`${DS_URL}/result/`)) {
      const output = String(conversionCalls.at(-1)?.outputtype || "docx");
      const docType: OfficeDocType = output === "xlsx" ? "excel" : output === "pptx" ? "powerpoint" : "word";
      return new Response(await buildBlankOfficeFile(docType));
    }
    if (url.startsWith(`${DS_URL}/callback-file/`)) {
      callbackDownloads += 1;
      const noteId = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || "");
      const noteType = getDb().prepare("SELECT note_type AS noteType FROM notes WHERE id = ?").get(noteId) as { noteType: string } | undefined;
      const docType = officeDocTypeFromNoteType(noteType?.noteType);
      return new Response(docType ? await buildBlankOfficeFile(docType) : Buffer.from("missing"));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = originalFetch;
  closeDb();
});

test("PPTX 内嵌模板与 OnlyOffice 官方文件字节一致，避免手写包兼容性回归", async () => {
  const bytes = await buildBlankOfficeFile("powerpoint");
  const templatePath = path.resolve(process.cwd(), "templates/empty.pptx");
  assert.ok(fs.existsSync(templatePath), "core/templates/empty.pptx 必须存在");
  const official = fs.readFileSync(templatePath);
  assert.ok(official.length >= 30_000, "官方 PPTX 模板大小异常，禁止退回手写最小包");
  assert.deepEqual(bytes, official, "内嵌 PPTX 必须与已通过真实 DS 验收的模板一致");
  assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), "be9dd4646fec5017dedf7cc0a9821cf478caaec6d3c9b390a5e436229fae3abc");
  const zip = await (await import("jszip")).default.loadAsync(bytes);
  assert.ok(zip.file("ppt/presentation.xml"));
  assert.ok(Object.keys(zip.files).length >= 20, "标准 PPTX 应包含主题、母版、版式等完整部件");
});

test("类型映射、MIME、PPTX ZIP 和路径校验符合契约", async () => {
  const cases: Array<[OfficeDocType, string, string, string]> = [
    ["word", "docx", "word", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["excel", "xlsx", "cell", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["powerpoint", "pptx", "slide", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ];
  for (const [docType, format, documentType, mime] of cases) {
    assert.equal(officeNoteTypeOf(docType), `office-${docType}`);
    assert.equal(officeDocTypeFromNoteType(`office-${docType}`), docType);
    assert.equal(officeOoxmlFormatOf(docType), format);
    assert.equal(officeDocumentTypeOf(docType), documentType);
    assert.equal(officeMimeTypeOf(format as OfficeSourceFormat), mime);
    const bytes = await buildBlankOfficeFile(docType);
    await validateOfficeOoxml(bytes, format as "docx" | "xlsx" | "pptx");
  }
  assert.throws(() => resolveOfficePath("../outside.docx"), /OFFICE_FILE_PATH_INVALID/);
  assert.throws(() => resolveOfficePath("/etc/passwd"), /OFFICE_FILE_PATH_INVALID/);
  assert.throws(() => resolveOfficePath("office/../outside.docx"), /OFFICE_FILE_PATH_INVALID/);
});

test("三类文档创建、配置、回调写入、revision 与认证原文件下载闭环", async () => {
  for (const docType of ["word", "excel", "powerpoint"] as OfficeDocType[]) {
    const { noteId } = await createOffice(docType);
    let config = await readJson<any>(await jsonRequest("GET", `/api/office/config/${noteId}`));
    const format = officeOoxmlFormatOf(docType);
    assert.equal(config.docType, docType);
    assert.equal(config.canEdit, true);
    assert.equal(config.canDownload, true);
    assert.equal(config.config.document.fileType, format);
    assert.equal(config.config.documentType, officeDocumentTypeOf(docType));
    assert.equal(config.config.editorConfig.mode, "edit");
    assert.ok(config.config.editorConfig.callbackUrl);

    const beforeRevision = config.revision;
    const callback = await jsonRequest("POST", callbackPath(noteId, beforeRevision), undefined, {
      status: 2,
      url: `${DS_URL}/callback-file/${noteId}`,
      key: `${noteId}-${beforeRevision}`,
    });
    assert.equal(callback.status, 200);
    assert.deepEqual(await callback.json(), { error: 0 });
    const row = readOfficeDocumentRow(noteId)!;
    assert.equal(row.revision, beforeRevision + 1);
    const stored = await (await import("node:fs/promises")).readFile(resolveOfficePath(row.filePath));
    assert.deepEqual(stored, await buildBlankOfficeFile(docType));

    const download = await jsonRequest("GET", `/api/office/download/${noteId}?format=${format}`);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get("content-type"), officeMimeTypeOf(format));
    assert.match(download.headers.get("content-disposition") || "", new RegExp(`filename\\*=UTF-8''.*\\.${format}`));
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), stored);
    config = await readJson<any>(await jsonRequest("GET", `/api/office/config/${noteId}`));
    assert.equal(config.revision, beforeRevision + 1);
  }
});

test("新版 DOCX/XLSX/PPTX 导入保持字节一致并返回完整 note/node", async () => {
  for (const docType of ["word", "excel", "powerpoint"] as OfficeDocType[]) {
    const bytes = await buildBlankOfficeFile(docType);
    const extension = officeOoxmlFormatOf(docType);
    const response = await importRequest(bytes, `原样-${docType}.${extension}`);
    const result = await readJson<any>(response, 201);
    assert.equal(result.noteId, result.note.id);
    assert.equal(result.note.noteType, `office-${docType}`);
    assert.equal(result.note.contentFormat, "office");
    assert.ok(Array.isArray(result.note.tags));
    assert.equal(result.node.resourceId, result.noteId);
    assert.equal(result.node.noteType, `office-${docType}`);
    const row = readOfficeDocumentRow(result.noteId)!;
    assert.equal(row.sourceFormat, extension);
    const stored = await (await import("node:fs/promises")).readFile(resolveOfficePath(row.filePath));
    assert.deepEqual(stored, bytes, "新版导入不得重新压缩或改写");
  }
});

test("伪装、缺少主部件、超限和越权导入均不产生记录或残留主文件", async () => {
  const before = officeRowCount();
  const fake = await importRequest(Buffer.from("not a zip"), "fake.docx");
  assert.equal(fake.status, 400);
  assert.match((await fake.json() as any).code, /OFFICE_FILE_INVALID_ZIP/);

  const JSZip = (await import("jszip")).default;
  const incomplete = await new JSZip().file("[Content_Types].xml", "<Types/>").generateAsync({ type: "nodebuffer" });
  const missing = await importRequest(incomplete, "missing.docx");
  assert.equal(missing.status, 400);
  assert.match((await missing.json() as any).code, /MISSING_PART/);

  // 使用真实超过 50MB 的 multipart 文件，验证 Hono 解析后的字节数限制，而非伪造请求头。
  const oversized = Buffer.alloc(OFFICE_IMPORT_MAX_BYTES + 1, 0x61);
  const tooLarge = await importRequest(oversized, "big.docx");
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json() as any).code, "OFFICE_FILE_TOO_LARGE");

  const valid = await buildBlankOfficeFile("word");
  const forbidden = await importRequest(valid, "forbidden.docx", folderId, OUTSIDER);
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json() as any).code, "KNOWLEDGE_CAPABILITY_FORBIDDEN");
  assert.equal(officeRowCount(), before);
});

test("根级新建和导入通过根文档包装层形成可见节点", async () => {
  const created = await createOffice("word", null);
  assert.ok(created.nodeId);
  assert.equal(created.node.parentId, null);

  const bytes = await buildBlankOfficeFile("word");
  const before = officeRowCount();
  const response = await importRequest(bytes, "root.docx", "");
  const result = await readJson<any>(response, 201);
  assert.equal(result.node.parentId, null);
  assert.equal(result.node.noteType, "office-word");
  assert.equal(officeRowCount(), before + 1);
  const tree = await readJson<any>(await jsonRequest("GET", "/api/knowledge-tree"));
  const nodes = tree.nodes || tree;
  assert.ok(nodes.some((node: any) => node.id === result.node.id && node.parentId === null));

  const childOfRootDocument = await readJson<any>(await importRequest(bytes, "under-root.docx", created.nodeId), 201);
  assert.equal(childOfRootDocument.node.parentId, created.nodeId);

  const teamCreated = await readJson<any>(await jsonRequest("POST", "/api/knowledge-tree/nodes?workspaceId=" + WORKSPACE, OWNER, {
    parentId: null, nodeType: "office", docType: "excel", title: "团队根级表格",
  }), 201);
  assert.equal(teamCreated.parentId, null);
  const teamImported = await readJson<any>(await importRequest(bytes, "team-root.docx", "", OWNER, WORKSPACE), 201);
  assert.equal(teamImported.node.parentId, null);
  assert.equal(teamImported.node.workspaceId, WORKSPACE);
  const teamTree = await readJson<any>(await jsonRequest("GET", `/api/knowledge-tree?workspaceId=${WORKSPACE}`));
  const teamNodes = teamTree.nodes || teamTree;
  assert.ok(teamNodes.some((node: any) => node.id === teamCreated.id && node.parentId === null));
  assert.ok(teamNodes.some((node: any) => node.id === teamImported.node.id && node.parentId === null));

  conversionCalls = [];
  const forbiddenLegacy = await importRequest(Buffer.from("legacy"), "no-team.doc", "", OUTSIDER, WORKSPACE);
  assert.equal(forbiddenLegacy.status, 403);
  assert.equal(conversionCalls.length, 0, "团队根目录越权旧版导入必须在 Conversion API 之前拒绝");
});

test("旧版 DOC/XLS/PPT 经模拟异步转换后记录 sourceFormat 且主文件为 OOXML", async () => {
  const legacyCases: Array<[OfficeSourceFormat, OfficeDocType]> = [
    ["doc", "word"], ["xls", "excel"], ["ppt", "powerpoint"],
  ];
  for (const [sourceFormat, docType] of legacyCases) {
    const converted = await buildBlankOfficeFile(docType);
    let pollCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${DS_URL}/converter`) {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        conversionCalls.push(body);
        pollCount += 1;
        if (pollCount === 1) return Response.json({ endConvert: false, percent: 10 });
        return Response.json({ endConvert: true, fileUrl: `${DS_URL}/result/converted` });
      }
      if (url === `${DS_URL}/result/converted`) return new Response(converted);
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const response = await importRequest(Buffer.from(`legacy-${sourceFormat}`), `旧版.${sourceFormat}`);
    const result = await readJson<any>(response, 201);
    const row = readOfficeDocumentRow(result.noteId)!;
    assert.equal(row.sourceFormat, sourceFormat);
    assert.equal(row.docType, docType);
    assert.deepEqual(await (await import("node:fs/promises")).readFile(resolveOfficePath(row.filePath)), converted);
    const requestBody = conversionCalls.at(-1)!;
    assert.equal(requestBody.filetype, sourceFormat);
    assert.equal(requestBody.outputtype, officeOoxmlFormatOf(docType));
    assert.equal(requestBody.async, true);
    assert.match(String(requestBody.key), /^import-/);
    assert.match(String(requestBody.url), /\/api\/office\/conversion-source\/[0-9a-f-]+/);
  }
});

test("转换失败与超时不留下笔记或主文件", async () => {
  const beforeCount = officeRowCount();
  conversionResponder = async () => Response.json({ error: -3 });
  const failed = await importRequest(Buffer.from("legacy"), "bad.doc");
  assert.equal(failed.status, 502);
  assert.equal((await failed.json() as any).code, "OFFICE_CONVERSION_FAILED");
  assert.equal(officeRowCount(), beforeCount);

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/converter")) return Response.json({ endConvert: false, percent: 1 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const timeout = await importRequest(Buffer.from("legacy"), "slow.doc");
  assert.equal(timeout.status, 504);
  assert.equal((await timeout.json() as any).code, "OFFICE_CONVERSION_TIMEOUT");
  assert.equal(officeRowCount(), beforeCount);
});

test("开关关闭时只读配置、原文件下载可用，但创建/导入/回调/旧版导出被拒绝", async () => {
  const { noteId } = await createOffice("powerpoint");
  const originalRow = readOfficeDocumentRow(noteId)!;
  const originalBytes = await (await import("node:fs/promises")).readFile(resolveOfficePath(originalRow.filePath));
  writeOfficeSettings({ featureEnabled: false });
  assert.equal(getOfficeFeatureEnabled(), false);

  const capabilities = await readJson<any>(await jsonRequest("GET", "/api/office/capabilities"));
  assert.deepEqual(capabilities, { configured: true, featureEnabled: false, enabled: false });

  const config = await readJson<any>(await jsonRequest("GET", `/api/office/config/${noteId}`));
  assert.equal(config.canEdit, false);
  assert.equal(config.readOnly, true);
  assert.equal(config.config.editorConfig.mode, "view");
  assert.equal(config.config.document.permissions.edit, false);
  assert.equal(config.config.document.permissions.download, false, "关闭后 DS 内置下载为/打印不得绕过转换导出");
  assert.equal(config.config.document.permissions.print, false);
  assert.equal(config.config.editorConfig.callbackUrl, undefined);

  const original = await jsonRequest("GET", `/api/office/download/${noteId}?format=pptx`);
  assert.equal(original.status, 200);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), originalBytes);

  const legacy = await jsonRequest("GET", `/api/office/download/${noteId}?format=ppt`);
  assert.equal(legacy.status, 400, "PPT 旧格式导出已获用户批准缩减；开关检查前先拒绝不支持的目标");
  assert.equal((await legacy.json() as any).code, "OFFICE_FORMAT_NOT_ALLOWED");

  const created = await jsonRequest("POST", "/api/knowledge-tree/nodes", OWNER, {
    parentId: folderId, nodeType: "office", docType: "word",
  });
  assert.equal(created.status, 403);
  assert.equal((await created.json() as any).code, "OFFICE_FEATURE_DISABLED");
  const imported = await importRequest(await buildBlankOfficeFile("word"), "closed.docx");
  assert.equal(imported.status, 403);

  const callback = await jsonRequest("POST", callbackPath(noteId, 1), undefined, {
    status: 2, url: `${DS_URL}/callback-file/${noteId}`, key: `${noteId}-1`,
  });
  assert.equal(callback.status, 403);
  assert.equal((await callback.json() as any).code, "OFFICE_FEATURE_DISABLED");
  const afterRow = readOfficeDocumentRow(noteId)!;
  assert.equal(afterRow.revision, originalRow.revision);
  assert.deepEqual(await (await import("node:fs/promises")).readFile(resolveOfficePath(afterRow.filePath)), originalBytes);
});

test("未配置 DS 时创建/导入/编辑/旧版导出为 503，原文件下载不受影响", async () => {
  const { noteId } = await createOffice("word");
  writeOfficeSettings({ serverUrl: "", featureEnabled: true });
  const capabilities = await readJson<any>(await jsonRequest("GET", "/api/office/capabilities"));
  assert.deepEqual(capabilities, { configured: false, featureEnabled: true, enabled: false });

  const config = await jsonRequest("GET", `/api/office/config/${noteId}`);
  assert.equal(config.status, 503);
  assert.equal((await config.json() as any).code, "ONLYOFFICE_NOT_CONFIGURED");
  const create = await jsonRequest("POST", "/api/knowledge-tree/nodes", OWNER, {
    parentId: folderId, nodeType: "office", docType: "excel",
  });
  assert.equal(create.status, 503);
  const imported = await importRequest(await buildBlankOfficeFile("word"), "unconfigured.docx");
  assert.equal(imported.status, 503);
  const legacy = await jsonRequest("GET", `/api/office/download/${noteId}?format=doc`);
  assert.equal(legacy.status, 400, "DOC 导出已缩减，不进入 OnlyOffice 可用性检查");
  assert.equal((await legacy.json() as any).code, "OFFICE_FORMAT_NOT_ALLOWED");
  const original = await jsonRequest("GET", `/api/office/download/${noteId}`);
  assert.equal(original.status, 200);
});

test("下载权限按知识树 ACL 执行，格式不匹配被拒绝", async () => {
  const { noteId } = await createOffice("word");
  for (const format of ["docx", "doc"] as const) {
    const denied = await jsonRequest("GET", `/api/office/download/${noteId}?format=${format}`, OUTSIDER);
    assert.equal(denied.status, 403, "无权限先于格式判断，避免向 outsider 暴露格式支持细节");
  }
  const mismatch = await jsonRequest("GET", `/api/office/download/${noteId}?format=xlsx`);
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json() as any).code, "OFFICE_FORMAT_NOT_ALLOWED");

  // 有查看权但被单独取消下载权时，原文件和转换导出都必须在读取文件前拒绝。
  const { noteId: excelNoteId, nodeId } = await createOffice("excel");
  setKnowledgeNodeRole({
    nodeId,
    targetUserId: OUTSIDER,
    rolePreset: "readonly",
    actorUserId: OWNER,
  });
  getDb().prepare("UPDATE knowledge_tree_acl SET canDownload = 0 WHERE nodeId = ? AND userId = ?").run(nodeId, OUTSIDER);
  const readOnlyConfig = await jsonRequest("GET", `/api/office/config/${excelNoteId}`, OUTSIDER);
  assert.equal(readOnlyConfig.status, 200, "只读成员应能打开查看配置");
  const readOnlyBody = await readJson<any>(readOnlyConfig);
  assert.equal(readOnlyBody.canEdit, false);
  assert.equal(readOnlyBody.canDownload, false);
  const signedViewUrl = new URL(readOnlyBody.config.document.url, "http://localhost");
  const signedViewResponse = await app.request(signedViewUrl.pathname + signedViewUrl.search);
  assert.equal(signedViewResponse.status, 200, "只读查看所需的 DS 源文件仍可读取");
  for (const format of ["xlsx", "xls"] as const) {
    const deniedDownload = await jsonRequest("GET", `/api/office/download/${excelNoteId}?format=${format}`, OUTSIDER);
    assert.equal(deniedDownload.status, 403);
    assert.equal((await deniedDownload.json() as any).required, "canDownload");
  }
  getDb().prepare("DELETE FROM knowledge_tree_acl WHERE nodeId = ? AND userId = ?").run(nodeId, OUTSIDER);
  const revokedView = await app.request(signedViewUrl.pathname + signedViewUrl.search);
  assert.equal(revokedView.status, 403, "撤销查看权限后，已签发的 DS URL 必须立即失效");
});

test("仅 Excel 保留 XLS 转换导出，DOC/PPT 旧格式导出被拒绝且不调用转换服务", async () => {
  const keys = new Set<string>();
  for (const docType of ["word", "excel", "powerpoint"] as OfficeDocType[]) {
    const { noteId } = await createOffice(docType);
    const rowBefore = readOfficeDocumentRow(noteId)!;
    const bytesBefore = await (await import("node:fs/promises")).readFile(resolveOfficePath(rowBefore.filePath));
    const output = docType === "excel" ? "xls" : docType === "word" ? "doc" : "ppt";
    conversionResponder = async () => Response.json({ endConvert: true, fileUrl: `${DS_URL}/result/export-${output}` });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${DS_URL}/converter`) {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        conversionCalls.push(body);
        return Response.json({ endConvert: true, fileUrl: `${DS_URL}/result/export-${output}` });
      }
      if (url === `${DS_URL}/result/export-${output}`) return new Response(Buffer.from(`converted-${output}`));
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const response = await jsonRequest("GET", `/api/office/download/${noteId}?format=${output}`);
    if (docType !== "excel") {
      assert.equal(response.status, 400);
      assert.equal((await response.json() as any).code, "OFFICE_FORMAT_NOT_ALLOWED");
      const rowAfter = readOfficeDocumentRow(noteId)!;
      assert.deepEqual(await (await import("node:fs/promises")).readFile(resolveOfficePath(rowAfter.filePath)), bytesBefore);
      continue;
    }
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), officeMimeTypeOf(output as OfficeSourceFormat));
    assert.equal(await response.text(), `converted-${output}`);
    const call = conversionCalls.at(-1)!;
    assert.equal(call.outputtype, output);
    assert.equal(call.filetype, officeOoxmlFormatOf(docType));
    assert.match(String(call.url), /\/api\/office\/file\/[0-9a-f-]+\?/);
    keys.add(String(call.key));
    const rowAfter = readOfficeDocumentRow(noteId)!;
    assert.equal(rowAfter.revision, rowBefore.revision);
    assert.deepEqual(await (await import("node:fs/promises")).readFile(resolveOfficePath(rowAfter.filePath)), bytesBefore);
  }
  assert.equal(keys.size, 1);
});

test("旧回调重放和并发回调不会覆盖新内容或重复增加 revision", async () => {
  const { noteId } = await createOffice("word");
  const first = await jsonRequest("POST", callbackPath(noteId, 1), undefined, {
    status: 2, url: `${DS_URL}/callback-file/${noteId}`, key: `${noteId}-1`,
  });
  assert.equal(first.status, 200);
  assert.equal(readOfficeDocumentRow(noteId)!.revision, 2);

  const replay = await jsonRequest("POST", callbackPath(noteId, 1), undefined, {
    status: 2, url: `${DS_URL}/callback-file/${noteId}`, key: `${noteId}-1`,
  });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json() as any).duplicate, true);
  assert.equal(readOfficeDocumentRow(noteId)!.revision, 2);

  let releaseFetch!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  let fetchCount = 0;
  const valid = await buildBlankOfficeFile("word");
  globalThis.fetch = (async () => {
    fetchCount += 1;
    if (fetchCount === 1) await gate;
    return new Response(valid);
  }) as typeof fetch;
  const firstConcurrent = jsonRequest("POST", callbackPath(noteId, 2), undefined, {
    status: 6, url: `${DS_URL}/callback-file/concurrent`, key: `${noteId}-2`,
  });
  const secondConcurrent = jsonRequest("POST", callbackPath(noteId, 2), undefined, {
    status: 6, url: `${DS_URL}/callback-file/concurrent`, key: `${noteId}-2`,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseFetch();
  const responses = await Promise.all([firstConcurrent, secondConcurrent]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  const bodies = await Promise.all(responses.map((response) => response.json() as Promise<any>));
  assert.equal(bodies.filter((body) => body.duplicate).length, 1);
  assert.equal(readOfficeDocumentRow(noteId)!.revision, 3);
  const staleCas = applyOfficeCallbackReceipt({
    noteId,
    callbackKey: `${noteId}-stale`,
    status: 6,
    downloadUrlHash: "stale",
    revisionBefore: 1,
  });
  assert.equal(staleCas, null, "其他实例已推进 revision 时，CAS 必须拒绝而非确认保存");
  assert.equal(readOfficeDocumentRow(noteId)!.revision, 3);
  const leftovers = await (await import("node:fs/promises")).readdir(resolveOfficePath("office"));
  assert.equal(leftovers.filter((name) => name.endsWith(".tmp")).length, 0);
});

test("回调在下载前实时复查编辑权限，降权后旧签名不能写入", async () => {
  const { noteId, nodeId } = await createOffice("word");
  setKnowledgeNodeRole({ nodeId, targetUserId: OUTSIDER, rolePreset: "editor", actorUserId: OWNER });
  const signed = signOfficeUrl(noteId, "callback", OUTSIDER);
  const path = `/api/office/callback/${noteId}?exp=${signed.exp}&sig=${signed.sig}&uid=${encodeURIComponent(OUTSIDER)}`;
  setKnowledgeNodeRole({ nodeId, targetUserId: OUTSIDER, rolePreset: "readonly", actorUserId: OWNER });
  const before = readOfficeDocumentRow(noteId)!;
  const response = await app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: 2, url: `${DS_URL}/callback-file/denied`, key: `${noteId}-${before.revision}` }),
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json() as any).code, "KNOWLEDGE_CAPABILITY_FORBIDDEN");
  assert.equal(readOfficeDocumentRow(noteId)!.revision, before.revision);
  assert.equal(callbackDownloads, 0);
});

test("文件不在本机的 Office 笔记只读且不会被空白内容冒充，文件恢复后补建元数据", async () => {
  const { noteId } = await createOffice("powerpoint");
  const original = readOfficeDocumentRow(noteId)!;
  const absolute = resolveOfficePath(original.filePath);
  const bytes = await fs.promises.readFile(absolute);
  // 模拟仅经同步到达的次级设备：有笔记类型，但没有元数据行和文件。
  await fs.promises.rm(absolute);
  getDb().prepare("DELETE FROM office_documents WHERE noteId = ?").run(noteId);
  callbackDownloads = 0;

  const config = await jsonRequest("GET", `/api/office/config/${noteId}`);
  assert.equal(config.status, 404);
  const configBody = await config.json() as any;
  assert.equal(configBody.code, "OFFICE_FILE_NOT_AVAILABLE");
  assert.equal(configBody.canEdit, false);
  assert.equal(configBody.config, undefined, "未签发回调地址，避免保存必然失败的编辑会话");

  const callback = await jsonRequest("POST", callbackPath(noteId, 1), undefined, {
    status: 2, url: `${DS_URL}/callback-file/synced`, key: `${noteId}-1`,
  });
  assert.equal(callback.status, 404);
  assert.equal(callbackDownloads, 0);
  assert.equal(fs.existsSync(absolute), false, "回调不得用空白文档占位");

  const download = await jsonRequest("GET", `/api/office/download/${noteId}`);
  assert.equal(download.status, 404, "备份下载不能用空白文件冒充原文档");
  assert.equal(readOfficeDocumentRow(noteId), null);

  // 文件回到本机但缺元数据行：补建行后恢复编辑，保存有 revision 锚点。
  await fs.promises.writeFile(absolute, bytes);
  const restored = await readJson<any>(await jsonRequest("GET", `/api/office/config/${noteId}`));
  assert.equal(restored.canEdit, true);
  assert.equal(readOfficeDocumentRow(noteId)?.revision, 1);
});

test("元数据类型、属主或路径冲突时拒绝读写；历史 workspace 空值自动校正", async () => {
  const { noteId } = await createOffice("word");
  const original = readOfficeDocumentRow(noteId)!;
  const expectedPath = original.filePath;
  const mutations: Array<{ break: () => void; restore: () => void }> = [
    {
      break: () => getDb().prepare("UPDATE office_documents SET docType='excel' WHERE noteId=?").run(noteId),
      restore: () => getDb().prepare("UPDATE office_documents SET docType=? WHERE noteId=?").run(original.docType, noteId),
    },
    {
      break: () => getDb().prepare("UPDATE office_documents SET filePath='office/other.docx' WHERE noteId=?").run(noteId),
      restore: () => getDb().prepare("UPDATE office_documents SET filePath=? WHERE noteId=?").run(expectedPath, noteId),
    },
  ];
  for (const mutation of mutations) {
    mutation.break();
    const config = await jsonRequest("GET", `/api/office/config/${noteId}`);
    assert.equal(config.status, 409);
    assert.equal((await config.json() as any).code, "OFFICE_METADATA_CONFLICT");
    const download = await jsonRequest("GET", `/api/office/download/${noteId}`);
    assert.equal(download.status, 409);
    const signature = signOfficeUrl(noteId, "file", OWNER);
    const file = await jsonRequest("GET", `/api/office/file/${noteId}?uid=${encodeURIComponent(OWNER)}&exp=${signature.exp}&sig=${signature.sig}`);
    assert.equal(file.status, 409, `签名源文件冲突应返回409: ${await file.clone().text()}`);
    mutation.restore();
    assert.equal((await jsonRequest("GET", `/api/office/config/${noteId}`)).status, 200);
  }
  const shared = await jsonRequest("GET", `/api/office/config/${noteId}`, OUTSIDER);
  assert.equal(shared.status, 403, "权限检查先于元数据，不向无权限用户暴露冲突细节");

  getDb().prepare("UPDATE office_documents SET workspaceId='stale-workspace' WHERE noteId=?").run(noteId);
  assert.equal((await jsonRequest("GET", `/api/office/config/${noteId}`)).status, 200);
  assert.equal(readOfficeDocumentRow(noteId)?.workspaceId, null, "workspace 仅作元数据，应按笔记归属校正而不是拒绝访问");

  getDb().prepare("UPDATE office_documents SET userId=? WHERE noteId=?").run(OUTSIDER, noteId);
  assert.equal((await jsonRequest("GET", `/api/office/config/${noteId}`)).status, 200);
  assert.equal(readOfficeDocumentRow(noteId)?.userId, OWNER, "v152 前的历史属主失配应自动修复");
});

test("v152 属主触发器在 notes 转交/空间变化时同步 Office 元数据", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE notes (id TEXT PRIMARY KEY, userId TEXT, workspaceId TEXT);
      CREATE TABLE office_documents (noteId TEXT PRIMARY KEY, userId TEXT, workspaceId TEXT);
      INSERT INTO notes VALUES ('n1','old',NULL), ('n2','old','team-a');
      INSERT INTO office_documents VALUES ('n1','stale',NULL), ('n2','old','stale-team');
    `);
    officeDocumentOwnershipMigration.up(db);
    assert.deepEqual(db.prepare("SELECT userId,workspaceId FROM office_documents WHERE noteId='n1'").get(), { userId: "old", workspaceId: null });
    db.prepare("UPDATE notes SET userId='new', workspaceId=NULL WHERE id='n2'").run();
    assert.deepEqual(db.prepare("SELECT userId,workspaceId FROM office_documents WHERE noteId='n2'").get(), { userId: "new", workspaceId: null });
  } finally {
    db.close();
  }
});

test("文件消失后完全匹配的回调重放仍幂等成功，新事件返回 404 且不重建空白文件", async () => {
  const { noteId } = await createOffice("word");
  const event = { status: 2, url: `${DS_URL}/callback-file/replay-after-loss`, key: `${noteId}-1` };
  const valid = await buildBlankOfficeFile("word");
  globalThis.fetch = (async () => new Response(valid)) as typeof fetch;
  const first = await jsonRequest("POST", callbackPath(noteId, 1), undefined, event);
  assert.equal(first.status, 200);
  const row = readOfficeDocumentRow(noteId)!;
  const absolute = resolveOfficePath(row.filePath);
  await fs.promises.rm(absolute);
  callbackDownloads = 0;

  const replay = await jsonRequest("POST", callbackPath(noteId, 1), undefined, event);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json() as any).duplicate, true);
  assert.equal(callbackDownloads, 0);

  const fresh = await jsonRequest("POST", callbackPath(noteId, 2), undefined, {
    status: 2, url: `${DS_URL}/callback-file/new-after-loss`, key: `${noteId}-2`,
  });
  assert.equal(fresh.status, 404);
  assert.equal(callbackDownloads, 0);
  assert.equal(fs.existsSync(absolute), false);
});

test("跨连接 CAS 竞争返回可重试冲突，同事件重试在新 revision 上保存", async () => {
  const { noteId } = await createOffice("word");
  const dbPath = (getDb() as any).name as string;
  assert.ok(dbPath && dbPath !== ":memory:", "隔离测试必须使用真实数据库文件以模拟第二实例");
  const otherConnection = new Database(dbPath);
  let raced = false;
  globalThis.fetch = (async () => {
    if (!raced) {
      raced = true;
      const before = readOfficeDocumentRow(noteId)!.revision;
      const update = otherConnection.prepare("UPDATE office_documents SET revision = revision + 1 WHERE noteId = ? AND revision = ?").run(noteId, before);
      assert.equal(update.changes, 1);
      otherConnection.prepare(`
        INSERT INTO office_callback_receipts
          (noteId, callbackKey, status, downloadUrlHash, revisionBefore, revisionAfter)
        VALUES (?, ?, 6, ?, ?, ?)
      `).run(noteId, `${noteId}-1`, "other-url-hash", before, before + 1);
    }
    return new Response(await buildBlankOfficeFile("word"));
  }) as typeof fetch;
  const event = { status: 6, url: `${DS_URL}/callback-file/race`, key: `${noteId}-1` };
  const conflict = await jsonRequest("POST", callbackPath(noteId, 1), undefined, event);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json() as any).code, "OFFICE_CALLBACK_CONFLICT");
  assert.equal(readOfficeDocumentRow(noteId)!.revision, 2);

  const retry = await jsonRequest("POST", callbackPath(noteId, 1), undefined, event);
  assert.equal(retry.status, 200, "DS 收到非零错误后会重试，同一 key 的新 URL 应可基于新 revision 保存");
  assert.equal(readOfficeDocumentRow(noteId)!.revision, 3);
  otherConnection.close();
});

test("同一编辑会话的强制保存与最终保存可依次落盘，重复通知保持幂等", async () => {
  const { noteId } = await createOffice("word");
  const key = `${noteId}-1`;
  const forceUrl = `${DS_URL}/callback-file/${noteId}?stage=force`;
  const finalUrl = `${DS_URL}/callback-file/${noteId}?stage=final`;
  for (const [status, url] of [[6, forceUrl], [2, finalUrl]] as const) {
    const response = await jsonRequest("POST", callbackPath(noteId, 1), undefined, { status, url, key });
    assert.equal(response.status, 200);
  }
  assert.equal(readOfficeDocumentRow(noteId)!.revision, 3);
  const finalReplay = await jsonRequest("POST", callbackPath(noteId, 1), undefined, {
    status: 2, url: finalUrl, key,
  });
  assert.equal(finalReplay.status, 200);
  assert.equal((await finalReplay.json() as any).duplicate, true);
  assert.equal(readOfficeDocumentRow(noteId)!.revision, 3);
  const staleNewUrl = await jsonRequest("POST", callbackPath(noteId, 1), undefined, {
    status: 6, url: `${DS_URL}/callback-file/${noteId}?stage=after-final`, key,
  });
  assert.equal(staleNewUrl.status, 200);
  assert.equal((await staleNewUrl.json() as any).stale, true);
  assert.equal(readOfficeDocumentRow(noteId)!.revision, 3);
});

test("伪装 XML、错误根节点和超限解压部件被 OOXML 校验拒绝", async () => {
  const JSZip = (await import("jszip")).default;
  const textAsXml = await new JSZip()
    .file("[Content_Types].xml", "not xml")
    .file("_rels/.rels", "<Relationships/>")
    .file("word/document.xml", "<document/>")
    .generateAsync({ type: "nodebuffer" });
  await assert.rejects(() => validateOfficeOoxml(textAsXml, "docx"), /INVALID_XML/);

  const wrongRoot = await new JSZip()
    .file("[Content_Types].xml", "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"/>")
    .file("_rels/.rels", "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"/>")
    .file("word/document.xml", "<not-document/>")
    .generateAsync({ type: "nodebuffer" });
  await assert.rejects(() => validateOfficeOoxml(wrongRoot, "docx"), /WRONG_XML_PART/);

  const huge = "x".repeat(9 * 1024 * 1024);
  const hugePart = await new JSZip()
    .file("[Content_Types].xml", "<Types/>")
    .file("_rels/.rels", "<Relationships/>")
    .file("word/document.xml", `<document>${huge}</document>`, { compression: "DEFLATE" })
    .generateAsync({ type: "nodebuffer" });
  await assert.rejects(() => validateOfficeOoxml(hugePart, "docx"), /PART_TOO_LARGE/);

  // 目录名不是免解压通行证：保留相同名称长度，把普通 deflate 条目改名为目录，
  // 并把中央未压缩大小伪造成 0；预检必须在 JSZip 完整 CRC/解压前拒绝。
  const directoryPayload = Buffer.alloc(9 * 1024 * 1024, 120);
  const disguisedDirectory = await new JSZip()
    .file("aaaaa", directoryPayload, { compression: "DEFLATE" })
    .generateAsync({ type: "nodebuffer" });
  const central = disguisedDirectory.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(central >= 0);
  const local = disguisedDirectory.readUInt32LE(central + 42);
  const centralNameLength = disguisedDirectory.readUInt16LE(central + 28);
  const localNameLength = disguisedDirectory.readUInt16LE(local + 26);
  assert.equal(centralNameLength, 5);
  assert.equal(localNameLength, 5);
  disguisedDirectory[central + 46 + 4] = 0x2f;
  disguisedDirectory[local + 30 + 4] = 0x2f;
  disguisedDirectory.writeUInt32LE(0, central + 24);
  await assert.rejects(() => validateOfficeOoxml(disguisedDirectory, "docx"), /ENTRY_INVALID/);

  const blankWithDirectory = await JSZip.loadAsync(await buildBlankOfficeFile("word"));
  blankWithDirectory.folder("empty-dir/");
  const withEmptyDirectory = await blankWithDirectory.generateAsync({ type: "nodebuffer" });
  await validateOfficeOoxml(withEmptyDirectory, "docx");

  // 手工构造合法 DEFLATE 空流目录（compressed=2, uncompressed=0）。
  const deflateDirectory = await new JSZip()
    .file("aaaaa", Buffer.alloc(32, 120), { compression: "DEFLATE", compressionOptions: { level: 6 } })
    .generateAsync({ type: "nodebuffer" });
  const directoryCentral = deflateDirectory.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  const directoryLocal = deflateDirectory.readUInt32LE(directoryCentral + 42);
  const directoryData = directoryLocal + 30 + deflateDirectory.readUInt16LE(directoryLocal + 26) + deflateDirectory.readUInt16LE(directoryLocal + 28);
  // JSZip 会把空内容优化成 STORE；直接改写 method 和两字节空 deflate 流。
  deflateDirectory.writeUInt16LE(8, directoryCentral + 10);
  deflateDirectory.writeUInt16LE(8, directoryLocal + 8);
  deflateDirectory[directoryCentral + 46 + 4] = 0x2f;
  deflateDirectory[directoryLocal + 30 + 4] = 0x2f;
  deflateDirectory.writeUInt32LE(0, directoryCentral + 16);
  deflateDirectory.writeUInt32LE(0, directoryLocal + 14);
  deflateDirectory.writeUInt32LE(0, directoryCentral + 24);
  deflateDirectory.writeUInt32LE(0, directoryLocal + 22);
  deflateDirectory.writeUInt32LE(2, directoryCentral + 20);
  deflateDirectory.writeUInt32LE(2, directoryLocal + 18);
  deflateDirectory[directoryData] = 0x03;
  deflateDirectory[directoryData + 1] = 0x00;
  await assert.doesNotReject(() => validateOfficeOoxml(deflateDirectory, "docx").catch((error) => {
    // 该样本没有 OOXML 主部件；只允许走到缺失部件，不得在目录预检失败。
    if (String(error.message).startsWith("OFFICE_FILE_MISSING_PART:")) return;
    throw error;
  }));
});

test("PPTX 校验按关系接受非连续幻灯片名称和零幻灯片包", async () => {
  const JSZip = (await import("jszip")).default;
  const source = await JSZip.loadAsync(await buildBlankOfficeFile("powerpoint"));
  const relsPath = "ppt/_rels/presentation.xml.rels";
  const relsText = await source.file(relsPath)!.async("string");
  const presentationPath = "ppt/presentation.xml";
  const presentationText = await source.file(presentationPath)!.async("string");
  const slideRelMatch = /<Relationship[^>]*Type="[^"]*\/slide"[^>]*\/>/i.exec(relsText);
  assert.ok(slideRelMatch, "官方模板至少有一个 slide 关系");
  const idMatch = /Id="([^"]+)"/.exec(slideRelMatch[0]);
  const targetMatch = /Target="([^"]+)"/.exec(slideRelMatch[0]);
  assert.ok(idMatch && targetMatch);
  const oldTarget = targetMatch[1].replace(/^\//, "");
  const oldPath = oldTarget.startsWith("ppt/") ? oldTarget : `ppt/${oldTarget.replace(/^\.\//, "")}`;
  const newPath = "ppt/slides/slide-42.xml";
  source.file(newPath, await source.file(oldPath)!.async("uint8array"));
  source.remove(oldPath);
  const updatedRelationship = slideRelMatch[0].replace(targetMatch[1], "slides/slide-42.xml");
  source.file(relsPath, relsText.replace(slideRelMatch[0], updatedRelationship));
  const updatedPresentation = presentationText.replace(new RegExp(`r:id="${idMatch[1]}"`), `r:id="${idMatch[1]}"`);
  source.file(presentationPath, updatedPresentation);
  const renamed = await source.generateAsync({ type: "nodebuffer" });
  await validateOfficeOoxml(renamed, "pptx");

  const zeroSlides = await JSZip.loadAsync(renamed);
  zeroSlides.file(relsPath, relsText.replace(slideRelMatch[0], ""));
  zeroSlides.file(presentationPath, presentationText.replace(/<p:sldId[\s\S]*?<\/p:sldId>/g, ""));
  const empty = await zeroSlides.generateAsync({ type: "nodebuffer" });
  await validateOfficeOoxml(empty, "pptx");

  const missingTarget = await JSZip.loadAsync(renamed);
  missingTarget.file(relsPath, relsText.replace(targetMatch[1], "slides/does-not-exist.xml"));
  const missing = await missingTarget.generateAsync({ type: "nodebuffer" });
  await assert.rejects(() => validateOfficeOoxml(missing, "pptx"), /MISSING_SLIDE_PART/);

  const escapingTarget = await JSZip.loadAsync(renamed);
  escapingTarget.file(relsPath, relsText.replace(targetMatch[1], "../../outside.xml"));
  const escaping = await escapingTarget.generateAsync({ type: "nodebuffer" });
  await assert.rejects(() => validateOfficeOoxml(escaping, "pptx"), /MISSING_SLIDE_PART|INVALID_SLIDE_TARGET/);

  const externalTarget = await JSZip.loadAsync(renamed);
  externalTarget.file(relsPath, relsText.replace(slideRelMatch[0], slideRelMatch[0].replace("/>", ' TargetMode="External"/>')));
  const external = await externalTarget.generateAsync({ type: "nodebuffer" });
  await assert.rejects(() => validateOfficeOoxml(external, "pptx"), /INVALID_SLIDE_TARGET/);

  const malformedUri = await JSZip.loadAsync(renamed);
  malformedUri.file(relsPath, relsText.replace(targetMatch[1], "slides/%E0%A4%A.xml"));
  const malformed = await malformedUri.generateAsync({ type: "nodebuffer" });
  await assert.rejects(() => validateOfficeOoxml(malformed, "pptx"), /INVALID_SLIDE_TARGET/);
});

test("ZIP 伪造 EOCD 条目数或追加未登记条目不能绕过实际条目复核", async () => {
  const valid = await buildBlankOfficeFile("word");
  const eocdSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const eocdOffset = valid.lastIndexOf(eocdSignature);
  assert.ok(eocdOffset >= 0);
  const declaredCount = valid.readUInt16LE(eocdOffset + 10);
  const forged = Buffer.from(valid);
  forged.writeUInt16LE(Math.max(1, declaredCount - 1), eocdOffset + 8);
  forged.writeUInt16LE(Math.max(1, declaredCount - 1), eocdOffset + 10);
  await assert.rejects(() => validateOfficeOoxml(forged, "docx"), /INVALID_ZIP|MISSING_PART/);

  const zip = await (await import("jszip")).default.loadAsync(valid);
  for (let index = 0; index < 2001; index += 1) zip.file(`unused/${index}.txt`, "x");
  const many = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  await assert.rejects(() => validateOfficeOoxml(many, "docx"), /INVALID_ZIP|TOO_MANY_ENTRIES|TOO_MANY_PARTS/);
});

test("创建服务直接拒绝未知 Office 类型，避免静默落成 Word", () => {
  assert.throws(() => createKnowledgeChild({
    actorUserId: OWNER,
    workspaceId: null,
    parentId: folderId,
    nodeType: "office",
    title: "非法类型",
    officeDocType: "pdf" as OfficeDocType,
  }), (error: unknown) => error instanceof KnowledgeTreeError && error.code === "INVALID_PAYLOAD");
});

test("v148 旧 Word/Excel 表升级到 v149 后保留数据并允许 PowerPoint", () => {
  const db = new Database(":memory:");
  try {
    db.pragma("foreign_keys = OFF");
    officeDocumentsMigration.up(db as any);
    db.prepare(`
      INSERT INTO office_documents
        (noteId, userId, workspaceId, docType, filePath, revision, createdAt, updatedAt)
      VALUES (?, ?, NULL, ?, ?, ?, '2026-12-01 00:00:00', '2026-12-01 00:00:00')
    `).run("legacy-word", "legacy-user", "word", "office/legacy-word.docx", 7);
    db.prepare(`
      INSERT INTO office_documents
        (noteId, userId, workspaceId, docType, filePath, revision, createdAt, updatedAt)
      VALUES (?, ?, 'workspace-1', ?, ?, ?, '2026-12-02 00:00:00', '2026-12-02 00:00:00')
    `).run("legacy-excel", "legacy-user", "excel", "office/legacy-excel.xlsx", 9);

    officeDocumentsHubMigration.up(db as any);
    officeDocumentsHubMigration.up(db as any);

    const rows = db.prepare("SELECT * FROM office_documents ORDER BY noteId").all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => [row.noteId, row.docType, row.sourceFormat, row.filePath, row.revision]), [
      ["legacy-excel", "excel", "xlsx", "office/legacy-excel.xlsx", 9],
      ["legacy-word", "word", "docx", "office/legacy-word.docx", 7],
    ]);
    assert.equal(rows[0].workspaceId, "workspace-1");
    assert.equal(rows[1].createdAt, "2026-12-01 00:00:00");
    db.prepare(`
      INSERT INTO office_documents (noteId, userId, docType, sourceFormat, filePath)
      VALUES ('new-ppt', 'legacy-user', 'powerpoint', 'pptx', 'office/new-ppt.pptx')
    `).run();
    assert.equal((db.prepare("SELECT sourceFormat FROM office_documents WHERE noteId = 'new-ppt'").get() as any).sourceFormat, "pptx");
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_office_documents_%' ORDER BY name").all() as Array<{ name: string }>;
    assert.deepEqual(indexes.map((index) => index.name), ["idx_office_documents_owner", "idx_office_documents_workspace"]);
  } finally {
    db.close();
  }
});
