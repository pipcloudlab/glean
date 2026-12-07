import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchWithAuthRefresh: vi.fn(),
  getAccessToken: vi.fn(() => "token"),
  saveAs: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  getBaseUrl: () => "/api",
  getCurrentWorkspace: () => "personal",
}));
vi.mock("@/lib/authSession", () => ({
  fetchWithAuthRefresh: mocks.fetchWithAuthRefresh,
  getAccessToken: mocks.getAccessToken,
}));
vi.mock("file-saver", () => ({ saveAs: mocks.saveAs }));

import {
  downloadOfficeDocument,
  importOfficeFile,
  isOfficeNoteType,
  officeDocTypeForCreateKind,
  officeDocTypeFromNoteType,
  officeExportFormats,
  officeFormatForDocType,
} from "../officeApi";

describe("Office 格式映射", () => {
  it("支持 Word、Excel、PowerPoint 双向映射", () => {
    expect(officeDocTypeFromNoteType("office-word")).toBe("word");
    expect(officeDocTypeFromNoteType("office-excel")).toBe("excel");
    expect(officeDocTypeFromNoteType("office-powerpoint")).toBe("powerpoint");
    expect(officeDocTypeFromNoteType("normal")).toBeNull();
    expect(isOfficeNoteType("office-powerpoint")).toBe(true);
    expect(officeDocTypeForCreateKind("office-powerpoint")).toBe("powerpoint");
    expect(officeFormatForDocType("powerpoint")).toBe("pptx");
  });

  it("导出目标按已批准范围限制：Word/PPT 仅新格式，Excel 保留 XLS", () => {
    expect(officeExportFormats("word")).toEqual(["docx"]);
    expect(officeExportFormats("excel")).toEqual(["xlsx", "xls"]);
    expect(officeExportFormats("powerpoint")).toEqual(["pptx"]);
  });
});

describe("Office 文件请求", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it.each(["doc", "docx", "xls", "xlsx", "ppt", "pptx"])("导入 .%s 时提交到 Office 导入端点", async (extension) => {
    mocks.fetchWithAuthRefresh.mockResolvedValue({
      ok: true,
      json: async () => ({ noteId: "note-1", note: { id: "note-1" }, node: { id: "node-1" } }),
    });
    const file = new File(["office"], `示例.${extension}`, { type: "application/octet-stream" });
    await importOfficeFile({ file, parentId: "parent-1", workspaceId: "team-1" });

    const [url, init] = mocks.fetchWithAuthRefresh.mock.calls[0];
    expect(url).toBe("/api/office/import");
    expect(init.method).toBe("POST");
    const body = init.body as FormData;
    expect(body.get("file")).toBe(file);
    expect(body.get("parentId")).toBe("parent-1");
    expect(body.get("workspaceId")).toBe("team-1");
  });

  it("拒绝不支持的扩展名和超过 50MB 的文件", async () => {
    await expect(importOfficeFile({ file: new File(["x"], "notes.txt"), parentId: null })).rejects.toThrow("仅支持");
    const oversized = new File([new Uint8Array(50 * 1024 * 1024 + 1)], "big.docx");
    await expect(importOfficeFile({ file: oversized, parentId: null })).rejects.toThrow("Office 文件不能超过 50MB");
    expect(mocks.fetchWithAuthRefresh).not.toHaveBeenCalled();
  });

  it("按目标格式下载并清理文件名中的非法字符", async () => {
    const blob = new Blob(["converted"]);
    mocks.fetchWithAuthRefresh.mockResolvedValue({ ok: true, blob: async () => blob });
    await downloadOfficeDocument("note/1", '季度/汇报:*', "ppt");

    expect(mocks.fetchWithAuthRefresh.mock.calls[0][0]).toBe("/api/office/download/note%2F1?format=ppt");
    expect(mocks.saveAs).toHaveBeenCalledWith(blob, "季度_汇报_.ppt");
  });

  it("保留后端错误码供界面区分关闭与未配置", async () => {
    mocks.fetchWithAuthRefresh.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: "Office 功能已关闭", code: "OFFICE_FEATURE_DISABLED" }),
    });
    await expect(downloadOfficeDocument("n1", "文档", "doc")).rejects.toMatchObject({
      message: "Office 功能已关闭",
      code: "OFFICE_FEATURE_DISABLED",
      status: 403,
    });
  });
});
