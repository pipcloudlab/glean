import { getBaseUrl } from "@/lib/api";

export interface OfficeEditorConfigResponse {
  serverUrl: string;
  docType: "word" | "excel";
  title: string;
  canEdit: boolean;
  revision: number;
  config: Record<string, unknown>;
}

export async function getOfficeEditorConfig(noteId: string): Promise<OfficeEditorConfigResponse> {
  const token = localStorage.getItem("glean-token") || "";
  const headers = new Headers();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(`${getBaseUrl()}/office/config/${encodeURIComponent(noteId)}`, {
    headers,
    cache: "no-store",
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload?.error || `请求失败 (${response.status})`) as Error & { code?: string };
    error.code = payload?.code;
    throw error;
  }
  return payload as OfficeEditorConfigResponse;
}
