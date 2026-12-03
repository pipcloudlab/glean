import type { SheetDataModel } from "./sheetModel";

/**
 * 工作表转换为笔记正文表格的限制。
 * prosemirror-tables 每次事务都会重建 TableMap，超大表格会让编辑卡顿，
 * 因此这里按「行 × 列 × 单元格总数」三重上限截断。
 */
export const SHEET_TABLE_LIMITS = {
  rows: 200,
  columns: 30,
  cells: 3000,
} as const;

export interface SheetTableLimits {
  rows: number;
  columns: number;
  cells: number;
}

export interface SheetTableResult {
  /** Tiptap 可直接解析的 <table> HTML；无有效列时为空字符串 */
  html: string;
  /** 是否因上限被截断 */
  truncated: boolean;
  /** 实际生成的数据行数（不含表头） */
  rows: number;
  /** 实际生成的数据列数 */
  cols: number;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 单元格文本：转义 HTML，保留换行（转 <br>）。 */
function escapeCellText(value: string): string {
  return escapeHtml(value).replace(/\r?\n/g, "<br>");
}

/** 列宽限制在 64–480px，避免极端值把表格撑爆或压扁。 */
function clampColumnWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 160;
  return Math.max(64, Math.min(480, Math.round(width)));
}

/**
 * 把一张工作表数据转成 Tiptap 可解析的表格 HTML。
 *
 * 关键约束：Tiptap 的 table schema 要求 table 的直接子节点是 tr，
 * 因此这里输出扁平结构（不包 thead/tbody）。首行作为表头（th），
 * 其余行作为数据行（td）。列宽写 colwidth 属性（Tiptap 3 的解析入口），
 * 对齐写 style 的 text-align（TableFidelityExtension 会读取）。
 */
export function sheetToTiptapTableHtml(
  data: SheetDataModel,
  limits: SheetTableLimits = SHEET_TABLE_LIMITS,
): SheetTableResult {
  const columns = data.columns.slice(0, Math.max(0, limits.columns));
  if (columns.length === 0) {
    return { html: "", truncated: false, rows: 0, cols: 0 };
  }

  let truncated = data.columns.length > columns.length;
  const widths = columns.map((column) => clampColumnWidth(column.width));

  const keptRows: SheetDataModel["rows"] = [];
  let cellCount = 0;
  for (const row of data.rows) {
    if (keptRows.length >= limits.rows) {
      truncated = true;
      break;
    }
    if (cellCount + columns.length > limits.cells) {
      truncated = true;
      break;
    }
    keptRows.push(row);
    cellCount += columns.length;
  }

  const headerHtml = columns
    .map((column, index) =>
      `<th colwidth="${widths[index]}" style="text-align: ${column.align}">${escapeCellText(column.title)}</th>`,
    )
    .join("");

  const bodyHtml = keptRows
    .map((row) => {
      const cells = columns
        .map((column, index) => {
          const text = escapeCellText(data.cells[`${row.id}:${column.id}`] || "");
          return `<td colwidth="${widths[index]}" style="text-align: ${column.align}">${text}</td>`;
        })
        .join("");
      return `<tr>${cells}</tr>`;
    })
    .join("");

  return {
    html: `<table><tr>${headerHtml}</tr>${bodyHtml}</table>`,
    truncated,
    rows: keptRows.length,
    cols: columns.length,
  };
}
