/**
 * Builtin 模块停用开关（扩展中心 UI 统一优化）。
 *
 * 职责：读写 system_settings["builtin:disabled"]（JSON 数组），供扩展中心隐藏
 * 被用户停用的内置功能；跨设备同步。停用仅隐藏入口，不删除任何数据，
 * 服务端白名单校验防止写入任意 id。
 */
import { Hono } from "hono";
import { requireAdmin } from "../middleware/acl";
import { systemSettingsRepository } from "../repositories";

/** 与前端 extensionCatalog.BUILTIN_NAV_ITEM_IDS 保持一致的单一事实源。 */
export const BUILTIN_NAV_ITEM_IDS = ["tasks", "diary", "mindmaps", "ai-chat"] as const;
export type BuiltinNavItemId = (typeof BUILTIN_NAV_ITEM_IDS)[number];

const KEY = "builtin:disabled";

function readDisabled(): string[] {
  const raw = systemSettingsRepository.get(KEY)?.value;
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const allowed = new Set<string>(BUILTIN_NAV_ITEM_IDS);
    return Array.from(new Set(parsed.filter((id): id is string => typeof id === "string" && allowed.has(id))));
  } catch {
    return [];
  }
}

const router = new Hono();

/** GET /api/builtin-modules — 返回当前停用的内置模块 id 列表。 */
router.get("/", (c) => c.json({ disabled: readDisabled() }));

/** PUT /api/builtin-modules — { disabled: string[] }，非法 id 会被忽略。仅管理员可写。 */
router.put("/", requireAdmin, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "INVALID_JSON" }, 400);
  }
  const requested = (body as { disabled?: unknown } | null)?.disabled;
  if (!Array.isArray(requested)) return c.json({ error: "INVALID_DISABLED_LIST" }, 400);
  const allowed = new Set<string>(BUILTIN_NAV_ITEM_IDS);
  const disabled = Array.from(new Set(
    requested.filter((id): id is string => typeof id === "string" && allowed.has(id)),
  ));
  systemSettingsRepository.setMany([{ key: KEY, value: JSON.stringify(disabled) }]);
  return c.json({ disabled });
});

export default router;