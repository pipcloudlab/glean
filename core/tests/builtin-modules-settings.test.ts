import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { closeDb, getDb } from "../src/db/schema";
import builtinModules from "../src/routes/builtin-modules";

const app = new Hono();
app.route("/api/builtin-modules", builtinModules);

async function read(userId?: string) {
  const headers: Record<string, string> = {};
  if (userId) headers["X-User-Id"] = userId;
  return app.request("/api/builtin-modules", { headers });
}
async function put(body: unknown, userId = "builtin-admin") {
  return app.request("/api/builtin-modules", {
    method: "PUT", headers: { "Content-Type": "application/json", "X-User-Id": userId },
    body: JSON.stringify(body),
  });
}

test.before(() => {
  for (const [id, role] of [["builtin-admin", "admin"], ["builtin-user", "user"]]) {
    getDb().prepare("INSERT INTO users (id, username, passwordHash, role) VALUES (?, ?, ?, ?)").run(id, id, "hash", role);
  }
});
test.beforeEach(() => {
  getDb().prepare("DELETE FROM system_settings WHERE key = 'builtin:disabled'").run();
});
test.after(() => closeDb());

test("默认返回空停用列表，管理员可保存合法模块并去重", async () => {
  const initial = await read("builtin-user");
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { disabled: [] });

  const response = await put({ disabled: ["tasks", "diary", "tasks", "unknown-module", 42, null] });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { disabled: ["tasks", "diary"] });
  assert.deepEqual(await (await read("builtin-user")).json(), { disabled: ["tasks", "diary"] });
});

test("覆盖式保存：空数组重新启用全部模块", async () => {
  await put({ disabled: ["ai-chat", "mindmaps"] });
  assert.deepEqual(await (await put({ disabled: [] })).json(), { disabled: [] });
  assert.deepEqual(await (await read()).json(), { disabled: [] });
});

test("普通用户与访客可读但不能修改", async () => {
  assert.equal((await put({ disabled: ["tasks"] }, "builtin-user")).status, 403);
  assert.equal((await put({ disabled: ["tasks"] }, "")).status, 403);
  assert.deepEqual(await (await read()).json(), { disabled: [] });
});

test("请求体必须包含 disabled 数组", async () => {
  for (const body of [{}, { disabled: "tasks" }, { disabled: null }, null]) {
    assert.equal((await put(body)).status, 400);
  }
  // 数组中的非字符串/未知 id 被忽略，不影响合法项。
  assert.deepEqual(await (await put({ disabled: [1, null, "bogus"] })).json(), { disabled: [] });
  assert.deepEqual(await (await read()).json(), { disabled: [] });
});

test("非法 JSON 返回 400 且不改变已有配置", async () => {
  await put({ disabled: ["tasks"] });
  const response = await app.request("/api/builtin-modules", {
    method: "PUT", headers: { "Content-Type": "application/json", "X-User-Id": "builtin-admin" }, body: "{broken",
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await (await read()).json(), { disabled: ["tasks"] });
});

test("存储中的非法 JSON 按空列表兜底，非法 id 在读取时过滤", async () => {
  getDb().prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('builtin:disabled', 'not-json')").run();
  assert.deepEqual(await (await read()).json(), { disabled: [] });
  getDb().prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('builtin:disabled', ?)")
    .run(JSON.stringify(["tasks", "bogus", 7]));
  assert.deepEqual(await (await read()).json(), { disabled: ["tasks"] });
});
