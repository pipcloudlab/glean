import { useCallback, useEffect, useRef, useState } from "react";
import { getBaseUrl } from "@/lib/api.impl";
import { getAccessToken } from "@/lib/authSession";
import { pluginApi } from "@/lib/pluginApi";

/** 与服务端白名单一致的内置模块 id；dashboard/studio 页面不可停用，不显示开关。 */
export const BUILTIN_DISABLE_IDS = ["tasks", "diary", "mindmaps", "ai-chat"];
/** 停用后会从主导航移除的视图 id（与 ViewMode 对应）。 */
export type BuiltinDisableId = (typeof BUILTIN_DISABLE_IDS)[number];

const EVENT = "glean:builtin-modules-changed";

function isDisabledList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === "string");
}

/**
 * 当前账号所在站点的内置模块停用集合（管理员全局配置，服务端持久化）。
 * 同一页面的多个使用方通过窗口事件同步：我的扩展页切换后，导航与工作台立即响应。
 */
export function useBuiltinDisabled() {
  const [disabled, setDisabled] = useState<string[]>([]);
  // 账号或服务器切换后，旧请求/旧写入的结果不得污染新会话。
  const scopeRef = useRef<string>("");
  const scope = () => `${getBaseUrl?.() || ""}|${getAccessToken?.() || ""}`;
  scopeRef.current = scope();

  useEffect(() => {
    let active = true;
    setDisabled([]);
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ disabled?: unknown; scope?: string }>).detail;
      if (detail?.scope && detail.scope !== scopeRef.current) return;
      if (isDisabledList(detail?.disabled)) setDisabled(detail.disabled);
    };
    const onScopeChanged = () => {
      scopeRef.current = scope();
      setDisabled([]);
      window.dispatchEvent(new CustomEvent(EVENT, { detail: { disabled: [], scope: scopeRef.current } }));
      void load();
    };
    const load = async () => {
      const requestScope = scopeRef.current;
      try {
        const result = await pluginApi.getBuiltinDisabled?.();
        if (active && requestScope === scopeRef.current && isDisabledList(result?.disabled)) setDisabled(result.disabled);
      } catch {
        /* 拉取失败保持空集，卡片仍可见 */
      }
    };
    window.addEventListener(EVENT, onChanged);
    window.addEventListener("glean:token-changed", onScopeChanged);
    void load();
    return () => {
      active = false;
      window.removeEventListener(EVENT, onChanged);
      window.removeEventListener("glean:token-changed", onScopeChanged);
    };
  }, []);

  const publish = useCallback((next: string[]) => {
    setDisabled(next);
    window.dispatchEvent(new CustomEvent(EVENT, { detail: { disabled: next, scope: scopeRef.current } }));
  }, []);

  /** enabled=true 表示启用模块；乐观更新，失败回滚并广播原状态。 */
  const toggle = useCallback(async (id: string, enabled: boolean) => {
    const previous = disabled;
    const requestScope = scopeRef.current;
    const next = enabled ? disabled.filter((item) => item !== id) : Array.from(new Set([...disabled, id]));
    publish(next);
    try {
      const result = await pluginApi.setBuiltinDisabled(next);
      if (requestScope !== scopeRef.current) return;
      if (isDisabledList(result?.disabled)) publish(result.disabled);
    } catch {
      if (requestScope === scopeRef.current) publish(previous);
    }
  }, [disabled, publish]);

  return { disabled, toggle };
}

/** 仪表盘卡片 kind → 所属内置模块；未列出的卡片不受停用影响。 */
const WIDGET_MODULE: Record<string, BuiltinDisableId> = {
  "today-tasks": "tasks",
  "task-stats": "tasks",
  "diary-calendar": "diary",
};

export function isBuiltinWidgetDisabled(kind: string, disabled: readonly string[]): boolean {
  const moduleId = WIDGET_MODULE[kind];
  return !!moduleId && disabled.includes(moduleId);
}
