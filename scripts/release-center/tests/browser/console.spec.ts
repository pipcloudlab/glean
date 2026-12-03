import { test, expect } from "@playwright/test";

test("overview, navigation, dark mode and the remote build form stay usable", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "每一次发布，都有据可查。" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "切换暗色模式" }).click();
  await expect(page.locator("html")).toHaveClass("dark");
  await page
    .getByRole("navigation", { name: "移动导航" })
    .getByRole("button", { name: "新建发布" })
    .click();
  await expect(page.getByLabel("源码分支")).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.reload();
  await expect(page.locator("html")).toHaveClass("dark");
  expect(errors).toEqual([]);
});

test("legacy publication routes remain unavailable", async ({ page }) => {
  await page.goto("/");
  for (const endpoint of ["/api/publish", "/api/drafts", "/api/tasks", "/api/plans"]) {
    const response = await page.request.post(endpoint, {
      headers: { "X-Release-Center": "1" },
      data: {},
    });
    expect(response.status()).toBe(404);
  }
});
