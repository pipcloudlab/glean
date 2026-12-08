/**
 * 前端 dist 热更新服务。
 *
 * 从当前通道 Release 的真实资产（glean-web-dist-<version>.zip + .sha256）下载 →
 * sha256 校验 → 流式解压到 staging → 旧 dist 备份 → 原子 rename 交换 →
 * 重置 /api/version 的 frontendBuildId 缓存。静态服务每请求现读磁盘，替换即对新请求生效，
 * 容器无需重启。失败自动恢复旧 dist，不影响服务运行。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { logAudit } from "../services/audit";
import { systemSettingsRepository } from "../repositories";
import { getLatestReleasePayload, resolveUpdateChannel, type LatestRelease, type UpdateChannel } from "../routes/releases";
import { resetFrontendBuildIdCache, resolveFrontendBuildId } from "../routes/version";

const unzipper = require("unzipper") as any;

const WEBDIST_ASSET_PREFIX = "glean-web-dist-";
const MAX_HOT_UPDATE_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 2_000;

export interface WebDistHotUpdateResult {
  version: string;
  frontendBuildId: string | null;
  backupDir: string;
  changed: boolean;
}

export interface WebDistRollbackResult {
  restoredFrom: string;
  frontendBuildId: string | null;
}

/** 定位当前前端 dist 目录（源码模式与容器模式均兼容）。 */
export function resolveWebDistDir(): string {
  const candidates = [
    path.resolve(process.cwd(), "client/web/dist"),
    path.resolve(process.cwd(), "../client/web/dist"),
    path.resolve(__dirname, "../../../client/web/dist"),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, "index.html"))) || candidates[0];
}

/** 校验 ZIP 条目相对路径，禁止绝对路径与 .. 穿越。 */
function normalizeEntryName(name: string): string {
  const normalized = name.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`非法 ZIP 路径: ${name}`);
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.includes("..")) throw new Error(`ZIP 路径穿越: ${name}`);
  return segments.join("/");
}

/** 从 Release 资产中按精确文件名定位 web-dist 资产；不按版本号猜 URL。 */
function findWebDistAsset(release: LatestRelease, suffix: ".zip" | ".sha256") {
  const fileName = release.assets.find((asset) => asset.name.endsWith(suffix));
  return fileName || null;
}

function extractSha256(content: string): string | null {
  const match = content.trim().match(/^([0-9a-fA-F]{64})/);
  return match ? match[1].toLowerCase() : null;
}

async function downloadToFile(url: string, dest: string): Promise<number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "glean-webdist-updater" },
    });
    if (!response.ok || !response.body) throw new Error(`下载失败: HTTP ${response.status}`);
    const sink = fs.createWriteStream(dest);
    let bytes = 0;
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_HOT_UPDATE_BYTES) throw new Error("热更包超过 200MB 上限");
        sink.write(Buffer.from(value));
      }
    } finally {
      reader.cancel().catch(() => null);
    }
    await new Promise<void>((resolve, reject) => {
      sink.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

/** 从解压目录读取当前 bundle 标识（entry 文件名哈希），用于幂等比较。 */
function readDistBuildId(dir: string): string | null {
  try {
    const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
    const match = html.match(/assets\/index-([A-Za-z0-9_-]+)\.js/);
    if (match?.[1]) return match[1];
  } catch {
    // index.html 缺失时视为无标识，保守执行热更新
  }
  return null;
}

/**
 * 执行前端 dist 热更新。
 * @param targetVersion 目标版本；缺省时取当前通道最新版本
 */
export async function applyWebDistHotUpdate(targetVersion?: string): Promise<WebDistHotUpdateResult> {
  const channel: UpdateChannel = resolveUpdateChannel();
  const release = await getLatestReleasePayload(channel);
  if (!release.available || release.draft) throw new Error("当前通道无可用版本");
  const version = targetVersion || release.version;
  const zipAsset = release.assets.find((asset) => asset.name === `${WEBDIST_ASSET_PREFIX}${version}.zip`);
  const checksumAsset = release.assets.find((asset) => asset.name === `${WEBDIST_ASSET_PREFIX}${version}.sha256`);
  if (!zipAsset?.browserDownloadUrl) throw new Error(`Release 缺少资产 ${WEBDIST_ASSET_PREFIX}${version}.zip`);
  if (!checksumAsset?.browserDownloadUrl) throw new Error(`Release 缺少资产 ${WEBDIST_ASSET_PREFIX}${version}.sha256`);

  const distDir = resolveWebDistDir();
  const distParent = path.dirname(distDir);
  const workRoot = process.env.GLEAN_HOT_UPDATE_DIR?.trim() || path.join(distParent, ".hot-update-work");
  fs.mkdirSync(workRoot, { recursive: true });
  const stagingDir = path.join(workRoot, `staging-${Date.now()}`);
  const zipPath = path.join(workRoot, `${WEBDIST_ASSET_PREFIX}${version}.zip`);
  const checksumPath = path.join(workRoot, `${WEBDIST_ASSET_PREFIX}${version}.sha256`);

  try {
    await downloadToFile(zipAsset.browserDownloadUrl, zipPath);
    await downloadToFile(checksumAsset.browserDownloadUrl, checksumPath);
    const expected = extractSha256(fs.readFileSync(checksumPath, "utf8"));
    if (!expected) throw new Error("校验文件格式非法");
    const actual = crypto.createHash("sha256").update(fs.readFileSync(zipPath)).digest("hex");
    if (actual !== expected) throw new Error(`sha256 校验失败: 期望 ${expected}，实际 ${actual}`);

    fs.mkdirSync(stagingDir, { recursive: true });
    let entryCount = 0;
    const directory = await unzipper.Open.file(zipPath);
    for (const file of directory.files) {
      const relative = normalizeEntryName(file.path);
      if (!relative) continue;
      entryCount += 1;
      if (entryCount > MAX_ENTRIES) throw new Error("热更包条目过多");
      const target = path.resolve(stagingDir, relative);
      if (!target.startsWith(stagingDir + path.sep)) throw new Error(`非法解压目标: ${relative}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      await pipeline(file.stream(), fs.createWriteStream(target));
    }
    if (!fs.existsSync(path.join(stagingDir, "index.html")) || !fs.existsSync(path.join(stagingDir, "assets"))) {
      throw new Error("热更包缺少 index.html 或 assets 目录");
    }

    const newBuildId = readDistBuildId(stagingDir);
    const oldBuildId = resolveFrontendBuildId();
    if (newBuildId && oldBuildId && newBuildId === oldBuildId) {
      return { version, frontendBuildId: oldBuildId, backupDir: "", changed: false };
    }

    const backupDir = path.join(distParent, `.dist-backup-${Date.now()}`);
    fs.renameSync(distDir, backupDir);
    try {
      fs.renameSync(stagingDir, distDir);
    } catch (error) {
      // 交换失败：恢复旧 dist，不影响服务
      fs.renameSync(backupDir, distDir);
      throw error;
    }
    resetFrontendBuildIdCache();
    logAudit("system", "system", "web-dist-hot-update", { version, channel, backupDir });
    return { version, frontendBuildId: resolveFrontendBuildId(), backupDir, changed: true };
  } finally {
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(checksumPath, { force: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

/** 将指定备份目录的旧 dist 换回（手动回滚入口）。 */
export async function rollbackWebDist(backupDir: string): Promise<WebDistRollbackResult> {
  const distDir = resolveWebDistDir();
  const distParent = path.dirname(distDir);
  const source = path.resolve(backupDir);
  if (!source.startsWith(distParent + path.sep) || !fs.existsSync(path.join(source, "index.html"))) {
    throw new Error("回滚目标必须是 dist 目录旁的 .dist-backup-* 目录");
  }
  const currentBackup = path.join(distParent, `.dist-backup-rollback-${Date.now()}`);
  fs.renameSync(distDir, currentBackup);
  try {
    fs.renameSync(source, distDir);
  } catch (error) {
    fs.renameSync(currentBackup, distDir);
    throw error;
  }
  resetFrontendBuildIdCache();
  logAudit("system", "system", "web-dist-hot-update-rollback", { restoredFrom: source });
  return { restoredFrom: source, frontendBuildId: resolveFrontendBuildId() };
}

export interface StartupUpdateInfo {
  channel: UpdateChannel;
  checkedAt: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  prerelease: boolean;
}

let startupInfo: StartupUpdateInfo | null = null;

/**
 * 容器启动钩子：异步检查当前通道最新版本并写入 system_settings；
 * 若 GLEAN_STARTUP_HOT_UPDATE=true 且 release 携带 web-dist 资产且 buildId 不同则自动热更。
 * 全程不阻塞启动，失败仅记录日志。
 */
export async function runStartupAutoUpdate(): Promise<void> {
  const checkOnStart = process.env.GLEAN_UPDATE_CHECK_ON_START !== "false";
  if (!checkOnStart) return;

  const channel = resolveUpdateChannel();
  const key = `update_check:${channel}`;
  try {
    const release = await getLatestReleasePayload(channel);
    const availableRelease = release.available && !release.draft ? release : null;
    const latestVersion = availableRelease ? availableRelease.version : null;
    const info: StartupUpdateInfo = {
      channel,
      checkedAt: new Date().toISOString(),
      latestVersion,
      updateAvailable: !!latestVersion,
      prerelease: Boolean(availableRelease?.prerelease),
    };
    startupInfo = info;
    try {
      systemSettingsRepository.set(key, JSON.stringify(info));
    } catch {
      // 设置库不可用时不影响主流程
    }

    if (process.env.GLEAN_STARTUP_HOT_UPDATE === "false") return;
    const zipAsset = availableRelease?.assets?.find((asset) => asset.name.startsWith(WEBDIST_ASSET_PREFIX) && asset.name.endsWith(".zip"));
    if (!zipAsset || !latestVersion) return;
    const result = await applyWebDistHotUpdate(latestVersion);
    if (result.changed) {
      console.log(`[startup] 前端热更新完成: v${result.version} buildId=${result.frontendBuildId}`);
    }
  } catch (error) {
    console.warn(`[startup] 更新检查/前端热更新失败（不阻塞启动）: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 供 /api/version 展示的启动检查结果（进程级缓存）。 */
export function getStartupUpdateInfo(): StartupUpdateInfo | null {
  return startupInfo;
}