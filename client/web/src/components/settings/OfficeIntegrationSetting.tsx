import React, { useEffect, useState } from "react";
import { FileType2, Loader2, Save } from "lucide-react";

import { api, type OfficeSettingsPublic } from "@/lib/api";
import { useSiteSettings } from "@/hooks/useSiteSettings";
import { isMobileLocalMode } from "@/lib/mobileLocalMode";
import { toast } from "@/lib/toast";
import { ScopeBadge } from "@/components/settings/preferences/PreferenceControls";

const SOURCE_LABEL: Record<OfficeSettingsPublic["serverUrlSource"], string> = {
  settings: "界面配置",
  environment: "环境变量",
  none: "未配置",
};

/**
 * 管理员入口：在线 Office（OnlyOffice）接入配置。
 * 界面配置存服务端数据库并优先生效，环境变量 ONLYOFFICE_URL /
 * ONLYOFFICE_JWT_SECRET / GLEAN_PUBLIC_URL 兜底；输入框留空表示沿用环境变量。
 * 未配置服务地址时，全端新建菜单隐藏在线 Word/Excel 选项。
 */
export default function OfficeIntegrationSetting() {
  const { refreshSiteSettings } = useSiteSettings();
  const [settings, setSettings] = useState<OfficeSettingsPublic | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [serverUrl, setServerUrl] = useState("");
  const [publicUrl, setPublicUrl] = useState("");
  const [secretInput, setSecretInput] = useState("");
  const [secretTouched, setSecretTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [featureEnabled, setFeatureEnabled] = useState(true);
  const [savingToggle, setSavingToggle] = useState(false);

  useEffect(() => {
    if (isMobileLocalMode()) return;
    let cancelled = false;
    api.getOfficeSettings()
      .then((s) => {
        if (cancelled) return;
        setSettings(s);
        setFeatureEnabled(s.featureEnabled ?? s.enabled);
        setServerUrl(s.serverUrlSource === "settings" ? s.serverUrl : "");
        setPublicUrl(s.publicUrlSource === "settings" ? s.publicUrl : "");
      })
      .catch(() => { if (!cancelled) setLoadFailed(true); });
    return () => { cancelled = true; };
  }, []);

  if (isMobileLocalMode()) return null;

  const handleSave = async () => {
    if (!settings || saving) return;
    setSaving(true);
    try {
      const payload: { serverUrl?: string; jwtSecret?: string; publicUrl?: string } = {
        serverUrl: serverUrl.trim(),
        publicUrl: publicUrl.trim(),
      };
      if (secretTouched) payload.jwtSecret = secretInput;
      const updated = await api.updateOfficeSettings({ ...payload, featureEnabled });
      setSettings(updated);
      setFeatureEnabled(updated.featureEnabled ?? featureEnabled);
      setServerUrl(updated.serverUrlSource === "settings" ? updated.serverUrl : "");
      setPublicUrl(updated.publicUrlSource === "settings" ? updated.publicUrl : "");
      setSecretInput("");
      setSecretTouched(false);
      refreshSiteSettings();
      toast.success("OnlyOffice 配置已保存");
    } catch (error) {
      toast.error((error as Error)?.message || "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const toggleFeature = async (next: boolean) => {
    if (!settings || savingToggle) return;
    const previous = featureEnabled;
    setFeatureEnabled(next);
    setSavingToggle(true);
    try {
      const updated = await api.updateOfficeSettings({ featureEnabled: next });
      setSettings(updated);
      setFeatureEnabled(updated.featureEnabled ?? next);
      refreshSiteSettings();
      toast.success(next ? "Office 功能已开启" : "Office 新建、导入、编辑和转换导出已关闭；原文件仍可下载");
    } catch (error) {
      setFeatureEnabled(previous);
      toast.error((error as Error)?.message || "开关保存失败");
    } finally {
      setSavingToggle(false);
    }
  };

  const inputClass = "w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-800 placeholder:text-zinc-400 focus:border-indigo-400 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200";

  return (
    <section data-settings-section="office-integration" className="space-y-3 rounded-xl border border-zinc-200 bg-zinc-50/50 px-3 py-3 dark:border-zinc-800 dark:bg-zinc-800/30 sm:px-4 sm:py-4">
      <div className="flex flex-wrap items-center gap-2">
        <FileType2 size={16} className="text-accent-primary" />
        <h4 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">在线 Office（OnlyOffice）</h4>
        <ScopeBadge scope="admin" />
        {settings && (
          <span className={`rounded-full px-2 py-0.5 text-[10px] ${settings.enabled ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300" : "bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300"}`}>
            {settings.enabled ? "已启用" : !settings.serverUrl ? "未配置" : "功能已关闭"}
          </span>
        )}
        {(saving || (!settings && !loadFailed)) && <Loader2 size={12} className="animate-spin text-zinc-400" aria-hidden="true" />}
      </div>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        配置在线 Word、Excel、PowerPoint 文档服务。界面配置优先保存在服务端，留空表示沿用环境变量
        ONLYOFFICE_URL / ONLYOFFICE_JWT_SECRET / GLEAN_PUBLIC_URL。关闭后禁止新建、导入、在线编辑和转换导出；已有文档仍可查看并下载原始文件。
      </p>
      {loadFailed && <p className="text-xs text-red-500">配置加载失败，请确认当前账号为管理员后重试。</p>}
      {settings && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-200 bg-white px-3 py-2 dark:border-zinc-700 dark:bg-zinc-900">
            <div>
              <div className="text-xs font-medium text-zinc-800 dark:text-zinc-200">启用 Office 功能</div>
              <div className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                控制新建、导入、在线编辑和新旧格式转换；不影响已有文件的原始下载。
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={featureEnabled}
              aria-label="启用 Office 功能"
              disabled={savingToggle || !settings.serverUrl}
              title={!settings.serverUrl ? "请先配置 Document Server 地址" : undefined}
              onClick={() => { void toggleFeature(!featureEnabled); }}
              className={`relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${featureEnabled && settings.serverUrl ? "bg-indigo-600" : "bg-zinc-300 dark:bg-zinc-600"}`}
            >
              <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${featureEnabled && settings.serverUrl ? "translate-x-[22px]" : "translate-x-0.5"}`} />
            </button>
          </div>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
              Document Server 地址
              <span className="ml-2 font-normal text-zinc-400">当前生效：{settings.serverUrl || "无"}（{SOURCE_LABEL[settings.serverUrlSource]}）</span>
            </span>
            <input
              type="url"
              className={inputClass}
              value={serverUrl}
              placeholder={settings.serverUrlSource === "environment" ? settings.serverUrl : "http://onlyoffice.example.com"}
              onChange={(event) => setServerUrl(event.target.value)}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
              JWT 密钥
              <span className="ml-2 font-normal text-zinc-400">{settings.jwtSecretSet ? `已配置（${SOURCE_LABEL[settings.jwtSecretSource]}）` : "未配置（DS 未启用 JWT 可留空）"}</span>
            </span>
            <div className="flex gap-2">
              <input
                type="password"
                className={inputClass}
                value={secretInput}
                placeholder={settings.jwtSecretSet ? "留空保持原密钥" : "DS 启用 JWT 时填写"}
                onChange={(event) => { setSecretInput(event.target.value); setSecretTouched(true); }}
              />
              {settings.jwtSecretSet && settings.jwtSecretSource === "settings" && (
                <button
                  type="button"
                  className="shrink-0 rounded-lg border border-zinc-200 px-3 py-2 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-700"
                  onClick={() => { setSecretInput(""); setSecretTouched(true); }}
                >
                  清空密钥
                </button>
              )}
            </div>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
              Glean 公开地址（DS 回连用）
              <span className="ml-2 font-normal text-zinc-400">当前生效：{settings.publicUrl || "按请求头推断"}（{SOURCE_LABEL[settings.publicUrlSource]}）</span>
            </span>
            <input
              type="url"
              className={inputClass}
              value={publicUrl}
              placeholder={settings.publicUrlSource === "environment" ? settings.publicUrl : "https://glean.example.com"}
              onChange={(event) => setPublicUrl(event.target.value)}
            />
          </label>
          <div className="flex justify-end">
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
              保存配置
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
