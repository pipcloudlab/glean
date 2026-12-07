import React, { useEffect, useMemo, useRef, useState } from "react";
import { Download, Loader2 } from "lucide-react";

import {
  downloadOfficeDocument,
  getOfficeEditorConfig,
  officeFormatForDocType,
  type OfficeDocType,
} from "@/lib/officeApi";

interface OfficeEditorProps {
  noteId: string;
}

interface OnlyOfficeEditor {
  destroyEditor?: () => void;
}

type OnlyOfficeApi = {
  DocEditor: new (elementId: string, config: Record<string, unknown>) => OnlyOfficeEditor;
};

declare global {
  interface Window {
    DocsAPI?: OnlyOfficeApi;
  }
}

// api.js 只需加载一次。不同 Document Server 地址分开缓存，便于切换环境。
let apiScriptServerUrl = "";
let apiScriptPromise: Promise<void> | null = null;

function loadOnlyOfficeApi(serverUrl: string): Promise<void> {
  if (window.DocsAPI && apiScriptServerUrl === serverUrl) return Promise.resolve();
  if (apiScriptPromise && apiScriptServerUrl === serverUrl) return apiScriptPromise;
  apiScriptServerUrl = serverUrl;
  apiScriptPromise = new Promise<void>((resolve, reject) => {
    const previous = document.querySelector("script[data-glean-onlyoffice-api]");
    if (previous) previous.remove();
    const script = document.createElement("script");
    script.src = `${serverUrl}/web-apps/apps/api/documents/api.js`;
    script.async = true;
    script.dataset.gleanOnlyofficeApi = "1";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("OnlyOffice api.js 加载失败，请检查 ONLYOFFICE_URL 与网络连通性"));
    document.head.appendChild(script);
  });
  return apiScriptPromise;
}

/**
 * OnlyOffice 编辑器宿主：拉取后端签名配置后挂载 DocsAPI.DocEditor。
 * 文档内容由 Document Server 通过 /api/office/file 拉取，保存走 /api/office/callback。
 */
export default function OfficeEditor({ noteId }: OfficeEditorProps) {
  const containerId = useMemo(() => `onlyoffice-editor-${noteId.replace(/[^a-zA-Z0-9_-]/g, "")}`, [noteId]);
  const editorRef = useRef<OnlyOfficeEditor | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [documentInfo, setDocumentInfo] = useState<{ title: string; docType: OfficeDocType } | null>(null);
  const [canDownload, setCanDownload] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    (async () => {
      try {
        const data = await getOfficeEditorConfig(noteId);
        if (cancelled) return;
        setDocumentInfo({ title: data.title, docType: data.docType });
        setCanDownload(data.canDownload !== false);
        await loadOnlyOfficeApi(data.serverUrl);
        if (cancelled || !window.DocsAPI) return;
        editorRef.current = new window.DocsAPI.DocEditor(containerId, {
          ...data.config,
          width: "100%",
          height: "100%",
          events: {
            onDocumentReady: () => setLoading(false),
            onError: (event: { data?: { errorCode?: number; errorDescription?: string } }) => {
              setLoading(false);
              setError(event?.data?.errorDescription || `OnlyOffice 错误码 ${event?.data?.errorCode ?? "未知"}`);
            },
          },
        });
      } catch (caught) {
        if (cancelled) return;
        setLoading(false);
        setError(caught instanceof Error ? caught.message : "无法打开 Office 文档");
      }
    })();

    return () => {
      cancelled = true;
      try { editorRef.current?.destroyEditor?.(); } catch { /* 容器卸载时的清理失败可忽略 */ }
      editorRef.current = null;
    };
  }, [noteId, containerId, reloadTick]);

  const downloadOriginal = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      await downloadOfficeDocument(
        noteId,
        documentInfo?.title,
        documentInfo ? officeFormatForDocType(documentInfo.docType) : undefined,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "原始文件下载失败");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col bg-app-bg" data-office-editor>
      {canDownload && (
        <div className="flex shrink-0 items-center justify-end border-b border-app-border px-3 py-1.5">
          <button
            type="button"
            disabled={downloading}
            onClick={() => { void downloadOriginal(); }}
            className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-tx-secondary hover:bg-app-hover disabled:opacity-50"
            title="下载当前已保存的 OOXML 原文件，不经过格式转换"
          >
            {downloading ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
            下载原文件
          </button>
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        <div id={containerId} className="absolute inset-0" />
        {loading && !error && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-app-bg/60 text-tx-tertiary">
            <Loader2 className="mr-2 animate-spin" size={18} />正在加载文档…
          </div>
        )}
        {error && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-app-bg px-6 text-center text-tx-secondary">
            <span>{error}</span>
            <button
              type="button"
              className="rounded-md border border-app-border px-3 py-1.5 text-sm hover:bg-app-hover"
              onClick={() => setReloadTick((tick) => tick + 1)}
            >
              重新加载
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
