import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  ArrowRight,
  Box,
  ChevronRight,
  Clock3,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  History,
  LayoutDashboard,
  LoaderCircle,
  LockKeyhole,
  Moon,
  Package,
  Plus,
  Radio,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Sun,
  Terminal,
  TriangleAlert,
  X,
} from "lucide-react";
import type { Audit, Overview } from "../shared";
import { Button, Card, cn } from "./components/ui";
import "./style.css";
import { ChannelsPanel } from "./components/ChannelsPanel";
import { CloudPanel } from "./components/CloudPanel";

const pages = [
  { id: "overview", label: "发布总览", icon: LayoutDashboard },
  { id: "new", label: "新建发布", icon: Plus },
  { id: "builds", label: "构建任务", icon: Terminal },
  { id: "channels", label: "渠道分发", icon: Radio },
  { id: "history", label: "发布历史", icon: History },
];
const stateNames: Record<string, string> = {
  completed: "已结束",
  in_progress: "进行中",
  queued: "等待中",
  success: "成功",
  failure: "失败",
};
const date = (value?: string | null) =>
  value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—";

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined
      ? {}
      : {
          headers: {
            "Content-Type": "application/json",
            "X-Release-Center": "1",
          },
          body: JSON.stringify(body),
        }),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || `请求失败 ${response.status}`);
  return result;
}
function Badge({
  state,
  children,
}: {
  state: string;
  children?: React.ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
        ["succeeded", "success", "pass"].includes(state)
          ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
          : ["failed", "fail", "failure"].includes(state)
            ? "bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300"
            : ["running", "in_progress", "reconciling"].includes(state)
              ? "bg-violet-50 text-violet-700 dark:bg-violet-950 dark:text-violet-300"
              : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
      )}
    >
      <span className="size-1.5 rounded-full bg-current" />
      {children || stateNames[state] || state}
    </span>
  );
}
function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-40 flex-col items-center justify-center gap-3 px-5 py-9 text-center text-sm text-slate-500">
      <Box className="size-8 text-slate-300" />
      {children}
    </div>
  );
}
function GitHubLink({
  url,
  children,
}: {
  url: string;
  children: React.ReactNode;
}) {
  return url.startsWith("https://github.com/pipcloudlab/glean/") ? (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 text-primary hover:underline"
    >
      {children}
      <ExternalLink size={13} />
    </a>
  ) : (
    <span>{children}</span>
  );
}

function App() {
  const [page, setPage] = useState(location.hash.slice(1) || "overview");
  const [dark, setDark] = useState(localStorage.getItem("rc-theme") === "dark");
  const [data, setData] = useState<Overview>();
  const [audit, setAudit] = useState<Audit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [connected, setConnected] = useState(false);
  const navigate = (id: string) => {
    location.hash = id;
    setPage(id);
  };
  useEffect(() => {
    const change = () => setPage(location.hash.slice(1) || "overview");
    addEventListener("hashchange", change);
    return () => removeEventListener("hashchange", change);
  }, []);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    localStorage.setItem("rc-theme", dark ? "dark" : "light");
  }, [dark]);
  async function refresh() {
    setLoading(true);
    setError("");
    try {
      await api("session");
      setData(await api<Overview>("overview"));
      setAudit(await api<Audit[]>("audit"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    let events: EventSource | undefined;
    let stopped = false;
    void refresh().then(() => {
      if (stopped) return;
      events = new EventSource("/api/events");
      events.onopen = () => setConnected(true);
      events.onerror = () => setConnected(false);
      events.onmessage = (e) => {
        const snapshot = JSON.parse(e.data);
        setAudit((previous) =>
          [
            ...new Map(
              [...previous, ...snapshot.audit].map((a: Audit) => [a.seq, a]),
            ).values(),
          ]
            .sort((a, b) => b.seq - a.seq)
            .slice(0, 500),
        );
      };
    });
    return () => {
      stopped = true;
      events?.close();
    };
  }, []);
  const latest = data?.releases.find((r) => !r.draft && !r.prerelease);
  const candidate = data?.releases.find((r) => r.draft || r.prerelease);
  const currentTitle = pages.find((p) => p.id === page)?.label || "发布总览";

  return (
    <div className="min-h-screen bg-[#f7f8fb] text-slate-800 dark:bg-slate-950 dark:text-slate-100">
      <aside className="fixed inset-y-0 left-0 z-20 hidden w-60 flex-col border-r border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 lg:flex">
        <a href="#overview" className="flex items-center gap-3 px-6 pb-8 pt-7">
          <span className="flex size-10 items-center justify-center rounded-xl bg-primary text-white">
            <Rocket size={21} />
          </span>
          <span>
            <strong className="text-lg tracking-tight">Glean</strong>
            <span className="block text-xs text-slate-400">Release Center</span>
          </span>
        </a>
        <div className="px-6 pb-3 text-[10px] font-semibold tracking-[.18em] text-slate-400">
          WORKSPACE
        </div>
        <nav className="space-y-1 px-3" aria-label="主导航">
          {pages.map((p) => (
            <button
              key={p.id}
              onClick={() => navigate(p.id)}
              className={cn(
                "flex w-full items-center gap-3 rounded-lg px-4 py-3 text-sm",
                page === p.id
                  ? "bg-violet-50 font-semibold text-primary dark:bg-violet-950"
                  : "text-slate-500 hover:bg-slate-50 dark:hover:bg-slate-800",
              )}
            >
              <p.icon size={18} />
              {p.label}
            </button>
          ))}
        </nav>
        <div className="mx-4 mt-8 rounded-xl border border-dashed border-slate-200 p-4 dark:border-slate-700">
          <div className="flex items-center gap-2 text-xs font-medium">
            <LockKeyhole size={14} />
            GitHub Actions 构建
          </div>
          <p className="mt-2 text-xs leading-5 text-slate-400">
            新建发布使用远端构建。构建完成后，使用已有产物单独确认发布。
          </p>
        </div>
        <div className="mt-auto border-t border-slate-100 p-5 dark:border-slate-800">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <span
              className={cn(
                "size-2 rounded-full",
                connected ? "bg-emerald-500" : "bg-amber-400",
              )}
            />
            {connected ? "实时连接正常" : "正在重新连接"}
          </div>
          <div className="mt-2 font-mono text-[10px] text-slate-400">
            pipcloudlab / glean
          </div>
        </div>
      </aside>
      <div className="lg:ml-60">
        <header className="flex h-[76px] items-center justify-between gap-3 border-b border-slate-200 bg-white/90 px-5 dark:border-slate-800 dark:bg-slate-900 md:px-9">
          <div className="flex items-center gap-2 text-sm">
            <span className="text-slate-400">工作空间</span>
            <ChevronRight size={14} className="text-slate-300" />
            <span>{currentTitle}</span>
          </div>
          <div className="flex items-center gap-3">
            <span className="hidden rounded-md bg-slate-100 px-2.5 py-1 font-mono text-xs text-slate-500 dark:bg-slate-800 sm:inline">
              {data?.branch || "—"}
            </span>
            <Button
              variant="ghost"
              size="icon"
              aria-label={dark ? "切换浅色模式" : "切换暗色模式"}
              onClick={() => setDark(!dark)}
            >
              {dark ? <Sun size={18} /> : <Moon size={18} />}
            </Button>
            <span className="flex size-8 items-center justify-center rounded-full bg-violet-100 text-xs font-semibold text-primary">
              N
            </span>
          </div>
        </header>
        <nav
          className="flex gap-1 overflow-x-auto border-b border-slate-200 bg-white p-2 dark:border-slate-800 dark:bg-slate-900 lg:hidden"
          aria-label="移动导航"
        >
          {pages.map((p) => (
            <button
              key={p.id}
              onClick={() => navigate(p.id)}
              className={cn(
                "shrink-0 rounded-md px-3 py-2 text-xs",
                page === p.id && "bg-violet-50 text-primary dark:bg-violet-950",
              )}
            >
              {p.label}
            </button>
          ))}
        </nav>
        <main className="mx-auto max-w-[1550px] px-5 py-7 md:px-9 md:py-9">
          <div className="mb-7 flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold tracking-widest text-primary">
                <span className="h-px w-5 bg-primary" />
                GLEAN RELEASE CENTER
              </div>
              <h1 className="text-2xl font-semibold tracking-tight md:text-[28px]">
                {page === "overview"
                  ? "每一次发布，都有据可查。"
                  : currentTitle}
              </h1>
              <p className="mt-2 text-sm text-slate-400">
                {page === "overview"
                  ? "从代码检查到构建产物，在一个工作空间里掌握发布进展。"
                  : "固定 Commit、保留操作记录，安全地准备下一个版本。"}
              </p>
            </div>
            <div className="flex gap-2">
              <Button
                variant="outline"
                disabled={loading}
                onClick={() => void refresh()}
              >
                <RefreshCw size={15} className={loading ? "animate-spin" : ""} />
                刷新
              </Button>
              {page !== "new" && (
                <Button onClick={() => navigate("new")}>
                  <Plus size={16} />
                  新建发布
                </Button>
              )}
            </div>
          </div>
          {error && (
            <div
              role="alert"
              className="mb-5 flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700"
            >
              <TriangleAlert size={18} className="shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
              <button
                className="ml-auto"
                aria-label="关闭错误"
                onClick={() => setError("")}
              >
                <X size={16} />
              </button>
            </div>
          )}
          {data?.githubError && (
            <div
              role="status"
              className="mb-5 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800"
            >
              GitHub 数据暂不可用：{data.githubError}。本地操作记录仍可查看。
            </div>
          )}
          {loading && !data ? (
            <Card className="flex min-h-80 items-center justify-center gap-3 text-sm text-slate-400">
              <LoaderCircle className="animate-spin" size={20} />
              正在读取仓库与 GitHub 状态…
            </Card>
          ) : (
            <>
              {page === "overview" && (
                <div className="space-y-6">
                  <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                    {[
                      {
                        label: "最新正式版本",
                        value: latest?.tag || "暂无数据",
                        detail: latest
                          ? date(latest.publishedAt)
                          : "以 GitHub Release 为准",
                        icon: Package,
                        color: "text-primary bg-violet-50 dark:bg-violet-950",
                      },
                      {
                        label: "候选版本",
                        value: candidate?.tag || "尚未创建",
                        detail: candidate
                          ? candidate.draft
                            ? "Draft · 尚未发布"
                            : "Prerelease · 预发布"
                          : "先创建并检查发布计划",
                        icon: GitBranch,
                        color: "text-blue-600 bg-blue-50 dark:bg-blue-950",
                      },
                      {
                        label: "产物就绪构建",
                        value: String(
                          data?.runs.filter((r) => r.conclusion === "success")
                            .length || 0,
                        ).padStart(2, "0"),
                        detail: "最近 20 次 GitHub 工作流",
                        icon: Activity,
                        color: "text-amber-600 bg-amber-50 dark:bg-amber-950",
                      },
                      {
                        label: "Release 总数",
                        value: String(data?.releases.length || 0).padStart(2, "0"),
                        detail: "含 Draft 与 Prerelease",
                        icon: History,
                        color:
                          "text-emerald-600 bg-emerald-50 dark:bg-emerald-950",
                      },
                    ].map((stat) => (
                      <Card key={stat.label} className="p-5">
                        <div className="flex items-center justify-between">
                          <span className="text-xs text-slate-500">
                            {stat.label}
                          </span>
                          <span className={cn("rounded-lg p-2", stat.color)}>
                            <stat.icon size={16} />
                          </span>
                        </div>
                        <div className="mb-2 mt-4 text-2xl font-semibold tracking-tight">
                          {stat.value}
                        </div>
                        <p className="text-xs text-slate-400">{stat.detail}</p>
                      </Card>
                    ))}
                  </div>
                  <div className="grid gap-6 xl:grid-cols-[minmax(0,1.75fr)_minmax(280px,1fr)]">
                    <div className="space-y-6">
                      <Card className="overflow-hidden">
                        <div className="relative border-b border-violet-100 bg-gradient-to-br from-violet-50 via-white to-blue-50 p-6 dark:border-violet-900 dark:from-violet-950 dark:via-slate-900 dark:to-slate-900">
                          <div className="mb-4 flex items-center gap-2 text-xs font-medium text-primary">
                            <ShieldCheck size={16} />
                            安全发布，从准备开始
                          </div>
                          <h2 className="text-xl font-semibold">
                            让下一次发布更从容
                          </h2>
                          <p className="mt-2 max-w-md text-sm leading-6 text-slate-500">
                            选择分支与目标，先检查远端版本，再触发 GitHub Actions
                            构建。每一步都有明确的状态与操作记录。
                          </p>
                          <Button className="mt-5" onClick={() => navigate("new")}>
                            创建发布计划
                            <ArrowRight size={15} />
                          </Button>
                        </div>
                        <div className="grid grid-cols-3 gap-3 p-5">
                          {["选择版本与目标", "检查远端版本", "触发远程构建"].map(
                            (t, i) => (
                              <div
                                key={t}
                                className="flex items-start gap-2 text-xs text-slate-500"
                              >
                                <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-slate-100 font-mono text-[10px] text-slate-400 dark:bg-slate-800">
                                  0{i + 1}
                                </span>
                                <span className="pt-0.5 leading-5">{t}</span>
                              </div>
                            ),
                          )}
                        </div>
                      </Card>
                      <Card>
                        <div className="panel-title">
                          <h2>GitHub 构建动态</h2>
                          <span className="text-xs font-normal text-slate-400">
                            最近 20 次
                          </span>
                        </div>
                        {data?.runs.length ? (
                          data.runs.slice(0, 6).map((run) => (
                            <div
                              key={run.id}
                              className="flex flex-wrap items-center gap-3 border-t border-slate-100 px-5 py-4 dark:border-slate-800"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-sm">
                                  <GitHubLink url={run.url}>
                                    {run.workflow}
                                  </GitHubLink>
                                </div>
                                <p className="mt-1 font-mono text-xs text-slate-400">
                                  {run.sha.slice(0, 10)} · {run.event}
                                </p>
                              </div>
                              <Badge state={run.conclusion || run.status} />
                            </div>
                          ))
                        ) : (
                          <Empty>暂无 GitHub 工作流数据。</Empty>
                        )}
                      </Card>
                    </div>
                    <div className="space-y-6">
                      <Card>
                        <div className="panel-title">
                          <h2>工作环境</h2>
                          <GitCommitHorizontal
                            size={16}
                            className="text-slate-400"
                          />
                        </div>
                        <div className="space-y-5 p-5">
                          {[
                            ["当前分支", data?.branch || "—"],
                            ["应用版本", data?.localVersion || "—"],
                            ["工作区", data?.dirty ? "存在未提交改动" : "干净"],
                            [
                              "GitHub 凭据",
                              data?.tokenConfigured
                                ? "已在服务端配置"
                                : "未配置 · 公开只读",
                            ],
                          ].map(([k, v]) => (
                            <div
                              key={k}
                              className="flex items-start justify-between gap-3 text-xs"
                            >
                              <span className="shrink-0 text-slate-400">{k}</span>
                              <span className="break-all text-right">{v}</span>
                            </div>
                          ))}
                          <div className="rounded-lg bg-slate-50 p-3 dark:bg-slate-800">
                            <div className="mb-2 flex items-center gap-1 text-[10px] text-slate-400">
                              <GitCommitHorizontal size={13} />
                              本地 HEAD
                            </div>
                            <code className="break-all text-[11px] text-slate-500">
                              {data?.localSha || "—"}
                            </code>
                          </div>
                        </div>
                      </Card>
                      <Card className="border-violet-200 bg-violet-50/30 dark:border-violet-900">
                        <div className="p-5">
                          <LockKeyhole className="mb-3 text-primary" size={21} />
                          <h2 className="text-sm font-semibold">发布能力边界</h2>
                          <p className="mb-4 mt-2 text-xs leading-6 text-slate-500">
                            本工具负责触发远程构建、观察结果并记录渠道交接证据，不自动向
                            GitHub Release、Docker、TestFlight 或商店写入。
                          </p>
                          <Button variant="outline" className="w-full" disabled>
                            <LockKeyhole size={14} />
                            渠道分发待正式审批
                          </Button>
                        </div>
                      </Card>
                    </div>
                  </div>
                </div>
              )}
              {page === "new" && (
                <CloudPanel
                  request={api}
                  branch={data?.branch || ""}
                  version={data?.localVersion || ""}
                />
              )}
              {page === "builds" && (
                <CloudPanel
                  request={api}
                  branch={data?.branch || ""}
                  version={data?.localVersion || ""}
                  tasksOnly
                />
              )}
              {page === "channels" && (
                <ChannelsPanel
                  initialVersion={data?.localVersion || "1.5.2"}
                  revision={audit[0]?.seq || 0}
                  request={api}
                />
              )}
              {page === "history" && (
                <div className="space-y-6">
                  <Card>
                    <div className="panel-title">
                      <h2>GitHub 发布历史</h2>
                      <Badge state="unknown">只读</Badge>
                    </div>
                    {data?.releases.length ? (
                      data.releases.map((r) => (
                        <div
                          key={r.id}
                          className="flex flex-wrap items-center justify-between gap-4 border-t border-slate-100 p-5 dark:border-slate-800"
                        >
                          <div>
                            <div className="text-sm font-medium">
                              <GitHubLink url={r.url}>{r.tag}</GitHubLink>
                            </div>
                            <p className="mt-2 text-xs text-slate-400">
                              {date(r.publishedAt)} · {r.assets.length} 个资产
                            </p>
                          </div>
                          <Badge
                            state={r.draft || r.prerelease ? "unknown" : "success"}
                          >
                            {r.draft
                              ? "Draft"
                              : r.prerelease
                                ? "Prerelease"
                                : "已发布"}
                          </Badge>
                        </div>
                      ))
                    ) : (
                      <Empty>暂无发布数据。</Empty>
                    )}
                  </Card>
                  <Card>
                    <div className="panel-title">
                      <h2>本地操作审计</h2>
                      <span className="text-xs font-normal text-slate-400">
                        最近 500 条
                      </span>
                    </div>
                    {audit.length ? (
                      <div className="max-h-[560px] overflow-auto">
                        {audit.map((a) => (
                          <div
                            key={a.seq}
                            className="flex items-start gap-3 border-t border-slate-100 p-4 dark:border-slate-800"
                          >
                            <Clock3
                              size={15}
                              className="mt-1 shrink-0 text-slate-400"
                            />
                            <div className="min-w-0 flex-1">
                              <p className="break-all text-xs font-medium">
                                {a.event}
                              </p>
                              <p className="mt-1 break-all text-xs text-slate-400">
                                {a.taskId || "服务 / 计划"} · {date(a.at)}
                              </p>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <Empty>还没有操作记录。</Empty>
                    )}
                  </Card>
                  <p className="text-xs text-slate-400">
                    本工具记录操作事实，不推断历史审批证据，也不授予发布权限。
                  </p>
                </div>
              )}
            </>
          )}
          <footer className="mt-10 flex flex-wrap justify-between gap-3 border-t border-slate-200 pt-5 text-[10px] text-slate-400 dark:border-slate-800">
            <span>GLEAN · Release with confidence</span>
            <span className="flex items-center gap-1">
              <ShieldCheck size={12} />
              本机独立控制台 · Phase 3
            </span>
          </footer>
        </main>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
