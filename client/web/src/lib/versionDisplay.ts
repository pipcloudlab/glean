/**
 * 版本号展示格式化：把每段前导数字零填充到 2 位，与 Release tag（v01.00.01）一致。
 *
 * 例：1.0.1 → 01.00.01；已两位的段（01.00.03）保持不变（幂等）；
 * 非版本串（"?"、"test"）原样返回。
 *
 * 仅用于界面展示，禁止用于版本比较——比较一律用原始 semver
 * （等值比较可对两侧同时调用本函数归一化）。
 *
 * @param version 原始版本串（可为空）
 * @returns 零填充后的展示串
 */
export function formatDisplayVersion(version: string): string {
  if (!version) return version;
  return version
    .split(".")
    .map((segment) => segment.replace(/^(\d+)/, (digits) => digits.padStart(2, "0")))
    .join(".");
}
