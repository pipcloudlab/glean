import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { pushAppPathState } from "@/lib/appPathNavigation";
import type { ExtensionListing } from "@/lib/extensionCatalog";
import { pluginApi } from "@/lib/pluginApi";
import type { CardAction } from "./ExtensionCard";
import type { DrawerAction } from "./ExtensionDetailDrawer";
import {
  disableExtension, grantPendingPermissions, installFromRegistry, installPackageFile, reviewAndEnable,
  runExtensionAction, uninstallExtension, updateExtension,
} from "./extensionActions";
import { useBuiltinNavigation } from "./extensionCenterUi";

/** One mutation at a time per page; the catalog refreshes itself from the server after each mutation. */
export function useExtensionActionRunner(openDetails: (listing: ExtensionListing) => void) {
  const { t } = useTranslation();
  const navigate = useBuiltinNavigation();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busy = useRef(false);

  const guarded = useCallback(async (key: string, operation: () => Promise<boolean>) => {
    if (busy.current) return false;
    busy.current = true; setBusyKey(key);
    try { return await runExtensionAction(operation, t); }
    finally { busy.current = false; setBusyKey(null); }
  }, [t]);

  const run = useCallback((listing: ExtensionListing, action: CardAction | DrawerAction) => {
    /** 打开插件的第一个应用页；返回是否存在可打开页面。 */
    const openFirstAppPage = (installed: typeof listing.installed): boolean => {
      const page = installed?.contributes?.appPages?.[0];
      if (!page) return false;
      pushAppPathState(`/apps/${listing.id}/${page.id}`);
      return true;
    };
    switch (action) {
      case "details": openDetails(listing); return;
      case "open": if (listing.navigation) navigate(listing.navigation); return;
      case "open-app": openFirstAppPage(listing.installed); return;
      case "install": void guarded(listing.key, async () => {
        const ok = await installFromRegistry(listing, t);
        if (!ok) return false;
        // 列表中的 listing.installed 是安装前快照，必须重新拉取才能拿到 appPages。
        // 新装 V3 通常处于 quarantined/pending，需先授权启用；此时直接跳应用页只会落到不可用页，
        // 因此改为打开详情抽屉，由用户完成授权启用（启用后可从卡片“打开”进入）。
        try {
          const installed = await pluginApi.get(listing.id);
          if (installed.status === "enabled" && openFirstAppPage(installed)) return true;
          openDetails({ ...listing, installed });
          return true;
        } catch {
          // 拉取详情失败不影响安装结果，停留在扩展中心，用户可从“我的扩展”再次打开。
        }
        if (listing.navigation) navigate(listing.navigation);
        return true;
      }); return;
      case "review-enable": void guarded(listing.key, () => reviewAndEnable(listing, t)); return;
      case "disable": void guarded(listing.key, () => disableExtension(listing, t)); return;
      case "update": void guarded(listing.key, () => updateExtension(listing, t)); return;
      case "grant": void guarded(listing.key, () => grantPendingPermissions(listing, t)); return;
      case "uninstall-plain": void guarded(listing.key, () => uninstallExtension(listing, "plain", t)); return;
      case "uninstall-retain": void guarded(listing.key, () => uninstallExtension(listing, "retain", t)); return;
      case "uninstall-delete": void guarded(listing.key, () => uninstallExtension(listing, "delete", t)); return;
    }
  }, [guarded, navigate, openDetails, t]);

  const installPackage = useCallback((file: File) => guarded("package", () => installPackageFile(file, t)), [guarded, t]);
  return { busyKey, run, installPackage };
}
