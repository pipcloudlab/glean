import { describe, expect, it } from "vitest";
import { SHEET_TABLE_LIMITS, sheetToTiptapTableHtml } from "@/lib/sheetToTiptapTable";
import type { SheetDataModel } from "@/lib/sheetModel";

function model(cells: Record<string, string>, rows = 2, columns = 2): SheetDataModel {
  return {
    version: 1,
    rows: Array.from({ length: rows }, (_, index) => ({ id: `r${index + 1}`, height: 32 })),
    columns: Array.from({ length: columns }, (_, index) => ({
      id: `c${index + 1}`,
      title: `列${index + 1}`,
      width: 120,
      type: "text",
      align: "left",
    })),
    cells,
  };
}

describe("sheetToTiptapTableHtml", () => {
  it("首行为表头、其余为数据行，并带 colwidth 与 align", () => {
    const result = sheetToTiptapTableHtml(
      model({ "r1:c1": "名称", "r1:c2": "金额", "r2:c1": "房租", "r2:c2": "3000" }),
    );
    expect(result.html.startsWith("<table><tr><th")).toBe(true);
    expect(result.html).toContain('colwidth="120"');
    expect(result.html).toContain(">房租<");
    expect(result.html).not.toContain("thead");
    expect(result.html).not.toContain("tbody");
    expect(result.truncated).toBe(false);
  });

  it("转义 HTML 并保留换行", () => {
    const result = sheetToTiptapTableHtml(model({ "r1:c1": "<script>", "r2:c1": "a\nb" }));
    expect(result.html).toContain("&lt;script&gt;");
    expect(result.html).not.toContain("<script>");
    expect(result.html).toContain("a<br>b");
  });

  it("超过上限时截断并标记 truncated", () => {
    const result = sheetToTiptapTableHtml(
      model({}, SHEET_TABLE_LIMITS.rows + 5, SHEET_TABLE_LIMITS.columns + 5),
    );
    expect(result.truncated).toBe(true);
    expect(result.cols).toBe(SHEET_TABLE_LIMITS.columns);
    // cells 上限先于 rows 上限触发
    expect(result.rows).toBe(Math.floor(SHEET_TABLE_LIMITS.cells / SHEET_TABLE_LIMITS.columns));
  });

  it("无列时返回空 html", () => {
    expect(sheetToTiptapTableHtml(model({}, 1, 0)).html).toBe("");
  });
});
