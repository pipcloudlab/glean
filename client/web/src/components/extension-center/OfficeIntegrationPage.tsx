import React from "react";
import { useTranslation } from "react-i18next";

import { useCurrentUserRole } from "@/hooks/useCurrentUserRole";
import OfficeIntegrationSetting from "@/components/settings/OfficeIntegrationSetting";
import { ExtensionCenterLayout } from "./ExtensionCenterLayout";

/** Office 是扩展中心提供的集成能力，仅管理员可读取和修改服务端配置。 */
export default function OfficeIntegrationPage({ dashboardAvailable }: { dashboardAvailable: boolean }) {
  const { t } = useTranslation();
  const { role } = useCurrentUserRole();
  const isAdmin = role.status === "ready" && role.isAdmin;
  return (
    <ExtensionCenterLayout section="discover" dashboardEnabled={dashboardAvailable}>
      {isAdmin ? (
        <section className="max-w-3xl rounded-2xl border border-app-border bg-app-surface p-4 shadow-sm sm:p-5">
          <OfficeIntegrationSetting />
        </section>
      ) : (
        <p role="alert" className="text-sm text-tx-secondary">{t("extensionCenter.office.adminOnly")}</p>
      )}
    </ExtensionCenterLayout>
  );
}
