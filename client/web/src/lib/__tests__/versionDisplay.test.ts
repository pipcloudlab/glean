import { describe, expect, it } from "vitest";
import { formatDisplayVersion } from "@/lib/versionDisplay";

describe("formatDisplayVersion", () => {
  it("把每段数字零填充到两位，与 Release tag 一致", () => {
    expect(formatDisplayVersion("1.0.1")).toBe("01.00.01");
    expect(formatDisplayVersion("1.0.3")).toBe("01.00.03");
    expect(formatDisplayVersion("1.10.100")).toBe("01.10.100");
  });

  it("对已零填充的版本幂等", () => {
    expect(formatDisplayVersion("01.00.03")).toBe("01.00.03");
  });

  it("非版本串原样返回", () => {
    expect(formatDisplayVersion("")).toBe("");
    expect(formatDisplayVersion("?")).toBe("?");
    expect(formatDisplayVersion("test")).toBe("test");
    expect(formatDisplayVersion("1.0.1-beta.1")).toBe("01.00.01-beta.01");
  });
});
