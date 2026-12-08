import assert from "node:assert/strict";
import test from "node:test";

/**
 * 更新通道（stable/dev）与前端 buildId 缓存重置的单元测试。
 * getLatestReleasePayload 用 mock fetch 验证通道选择，不触网。
 */

const realFetch = globalThis.fetch;

function mockFetchOnce(responses: Array<{ url: RegExp; body: unknown; status?: number }>) {
  globalThis.fetch = ((input: any, init?: any) => {
    const url = typeof input === "string" ? input : input?.url || "";
    const hit = responses.find((item) => item.url.test(url));
    if (!hit) throw new Error(`mock fetch 未覆盖 URL: ${url}`);
    return Promise.resolve({
      ok: hit.status === undefined || hit.status < 400,
      status: hit.status ?? 200,
      statusText: "OK",
      headers: { get: () => null },
      json: () => Promise.resolve(hit.body),
      text: () => Promise.resolve(JSON.stringify(hit.body)),
      body: null,
    } as any);
  }) as typeof fetch;
}

test("resolveUpdateChannel 默认 stable，仅 dev 走开发版通道", () => {
  delete process.env.GLEAN_UPDATE_CHANNEL;
  const { resolveUpdateChannel } = require("../src/routes/releases") as typeof import("../src/routes/releases");
  assert.equal(resolveUpdateChannel(), "stable");

  process.env.GLEAN_UPDATE_CHANNEL = "dev";
  assert.equal(resolveUpdateChannel(), "dev");

  process.env.GLEAN_UPDATE_CHANNEL = "DEV";
  assert.equal(resolveUpdateChannel(), "dev");

  process.env.GLEAN_UPDATE_CHANNEL = "nightly";
  assert.equal(resolveUpdateChannel(), "stable");
  process.env.GLEAN_UPDATE_CHANNEL = "";
});

test("dev 通道优先返回最新 prerelease，无 prerelease 时回退最新稳定版", async () => {
  const { getLatestReleasePayload } = require("../src/routes/releases") as typeof import("../src/routes/releases");

  const prereleaseAsset = {
    name: "glean-linux-app.tar.gz",
    size: 123,
    content_type: "application/gzip",
    browser_download_url: "https://example.com/pre.zip",
  };
  mockFetchOnce([
    {
      url: /\/releases\?per_page=10$/,
      body: [
        { tag_name: "v1.0.9-rc.1", name: "RC", html_url: "", published_at: "2026-12-08T00:00:00Z", prerelease: true, draft: false, body: "", assets: [prereleaseAsset] },
        { tag_name: "v1.0.8", name: "stable", html_url: "", published_at: "2026-12-01T00:00:00Z", prerelease: false, draft: false, body: "", assets: [] },
      ],
    },
  ]);
  const dev = await getLatestReleasePayload("dev");
  assert.equal(dev.available, true);
  assert.equal(dev.version, "1.0.9-rc.1");
  assert.equal(dev.prerelease, true);

  mockFetchOnce([
    {
      url: /\/releases\/latest$/,
      body: { tag_name: "v1.0.8", name: "stable", html_url: "", published_at: "2026-12-01T00:00:00Z", prerelease: false, draft: false, body: "", assets: [] },
    },
  ]);
  const stable = await getLatestReleasePayload("stable");
  assert.equal(stable.version, "1.0.8");
  assert.equal(stable.prerelease, false);

  globalThis.fetch = realFetch;
});

test("resetFrontendBuildIdCache 后重新解析当前 dist 的 bundle 标识", () => {
  const { resetFrontendBuildIdCache, resolveFrontendBuildId } = require("../src/routes/version") as typeof import("../src/routes/version");
  const previous = process.env.GLEAN_FRONTEND_BUILD_ID;
  delete process.env.GLEAN_FRONTEND_BUILD_ID;

  const first = resolveFrontendBuildId();
  resetFrontendBuildIdCache();
  const second = resolveFrontendBuildId();
  // 两次读取同一份 dist，结果一致；缓存重置不产生副作用
  assert.equal(first, second);

  process.env.GLEAN_FRONTEND_BUILD_ID = "env-build-id";
  resetFrontendBuildIdCache();
  assert.equal(resolveFrontendBuildId(), "env-build-id");

  if (previous === undefined) delete process.env.GLEAN_FRONTEND_BUILD_ID;
  else process.env.GLEAN_FRONTEND_BUILD_ID = previous;
});