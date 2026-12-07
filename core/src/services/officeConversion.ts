import jwt from "jsonwebtoken";

import {
  getOnlyOfficeJwtSecret,
  getOnlyOfficeServerUrl,
  OFFICE_IMPORT_MAX_BYTES,
  type OfficeSourceFormat,
} from "./officeDocuments.js";

/** 转换服务可识别的错误，由路由映射为对应 HTTP 状态和错误码。 */
export class OfficeConversionError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "OfficeConversionError";
    this.status = status;
    this.code = code;
  }
}

export interface ConvertOfficeInput {
  sourceFormat: OfficeSourceFormat;
  outputFormat: OfficeSourceFormat;
  sourceUrl: string;
  title: string;
  /** 同一转换任务的轮询必须复用 key，首次请求由调用方生成唯一值。 */
  key: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
}

interface ConversionResponseBody {
  endConvert?: boolean;
  fileUrl?: unknown;
  percent?: unknown;
  token?: unknown;
  error?: unknown;
}

/** 读取响应并限制最大字节数，避免 Document Server 或重定向目标耗尽内存。 */
export async function readOfficeResponseBuffer(
  response: Response,
  maxBytes = OFFICE_IMPORT_MAX_BYTES,
): Promise<Buffer> {
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new OfficeConversionError(413, "OFFICE_FILE_TOO_LARGE", "转换结果超过 50MB 限制");
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new OfficeConversionError(413, "OFFICE_FILE_TOO_LARGE", "文件超过 50MB 限制");
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new OfficeConversionError(413, "OFFICE_FILE_TOO_LARGE", "文件超过 50MB 限制");
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}

/** 校验结果 URL 的协议、主机和端口均与已配置 Document Server 一致。 */
export function assertOnlyOfficeResultUrl(rawUrl: string, serverUrl: string): URL {
  let result: URL;
  let base: URL;
  try {
    result = new URL(rawUrl);
    base = new URL(serverUrl);
  } catch {
    throw new OfficeConversionError(502, "OFFICE_CONVERSION_RESULT_INVALID", "转换结果地址无效");
  }
  if (result.protocol !== "http:" && result.protocol !== "https:") {
    throw new OfficeConversionError(502, "OFFICE_CONVERSION_RESULT_INVALID", "转换结果协议不受支持");
  }
  if (result.protocol !== base.protocol || result.host !== base.host) {
    throw new OfficeConversionError(502, "OFFICE_CONVERSION_RESULT_ORIGIN_DENIED", "转换结果地址不在 Document Server 来源内");
  }
  if (result.username || result.password) {
    throw new OfficeConversionError(502, "OFFICE_CONVERSION_RESULT_ORIGIN_DENIED", "转换结果地址不能包含凭据");
  }
  return result;
}

/** 向 Document Server 下载转换结果；禁止自动跟随到其他来源的重定向。 */
export async function downloadOnlyOfficeResult(
  rawUrl: string,
  serverUrl: string,
  fetchImpl: typeof fetch = fetch,
  headers?: Record<string, string>,
): Promise<Buffer> {
  let current = assertOnlyOfficeResultUrl(rawUrl, serverUrl);
  for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
    let response: Response;
    try {
      response = await fetchImpl(current, { redirect: "manual", headers, signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      if (error instanceof OfficeConversionError) throw error;
      throw new OfficeConversionError(502, "OFFICE_CONVERSION_UNAVAILABLE", "无法下载 OnlyOffice 转换结果");
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        throw new OfficeConversionError(502, "OFFICE_CONVERSION_RESULT_INVALID", "转换结果重定向缺少地址");
      }
      current = assertOnlyOfficeResultUrl(new URL(location, current).toString(), serverUrl);
      continue;
    }
    if (!response.ok) {
      throw new OfficeConversionError(502, "OFFICE_CONVERSION_RESULT_DOWNLOAD_FAILED", `转换结果下载失败（HTTP ${response.status}）`);
    }
    return readOfficeResponseBuffer(response);
  }
  throw new OfficeConversionError(502, "OFFICE_CONVERSION_RESULT_INVALID", "转换结果重定向次数过多");
}

/** 构造带 JWT 的 Conversion API 请求体；未配置密钥时保持普通 JSON。 */
function buildConversionRequestBody(input: ConvertOfficeInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    async: true,
    filetype: input.sourceFormat,
    key: input.key,
    outputtype: input.outputFormat,
    title: input.title,
    url: input.sourceUrl,
  };
  const secret = getOnlyOfficeJwtSecret();
  if (secret) {
    const token = jwt.sign(payload, secret, { algorithm: "HS256", expiresIn: "10m" });
    payload.token = token;
  }
  return payload;
}

/** 请求一次转换；旧版 404/405 时回退到 ConvertService.ashx。 */
async function postConversion(
  endpoint: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<{ response: Response; legacyEndpoint: boolean }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (typeof body.token === "string") headers.Authorization = `Bearer ${body.token}`;
  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    return { response, legacyEndpoint: endpoint.endsWith("/ConvertService.ashx") };
  } catch {
    throw new OfficeConversionError(502, "OFFICE_CONVERSION_UNAVAILABLE", "无法连接 OnlyOffice 转换服务");
  }
}

/** 将 OnlyOffice 错误码转换为可展示且不泄露内部细节的中文错误。 */
function conversionFailure(errorCode: unknown): OfficeConversionError {
  const code = Number(errorCode);
  if (code === -5) {
    return new OfficeConversionError(400, "OFFICE_FILE_PASSWORD_PROTECTED", "加密或受密码保护的 Office 文件无法转换");
  }
  return new OfficeConversionError(502, "OFFICE_CONVERSION_FAILED", `OnlyOffice 转换失败${Number.isFinite(code) ? `（错误码 ${code}）` : ""}`);
}

/**
 * 调用 OnlyOffice Conversion API 并轮询异步结果。
 * 模拟测试只替换 fetchImpl，不代表真实 Document Server 兼容性已验收。
 */
export async function convertOfficeDocument(input: ConvertOfficeInput): Promise<Buffer> {
  const serverUrl = getOnlyOfficeServerUrl();
  if (!serverUrl) {
    throw new OfficeConversionError(503, "ONLYOFFICE_NOT_CONFIGURED", "未配置 OnlyOffice 服务地址");
  }
  const fetchImpl = input.fetchImpl || fetch;
  const envTimeoutMs = Number(process.env.OFFICE_CONVERSION_TIMEOUT_MS || 0);
  const timeoutMs = input.timeoutMs ?? (Number.isFinite(envTimeoutMs) && envTimeoutMs > 0 ? envTimeoutMs : 120_000);
  const envPollMs = Number(process.env.OFFICE_CONVERSION_POLL_MS || 0);
  const pollIntervalMs = input.pollIntervalMs ?? (Number.isFinite(envPollMs) && envPollMs > 0 ? envPollMs : 1_000);
  const deadline = Date.now() + timeoutMs;
  const body = buildConversionRequestBody(input);
  let endpoint = `${serverUrl}/converter`;
  let legacyTried = false;

  while (Date.now() <= deadline) {
    const { response } = await postConversion(endpoint, body, fetchImpl);
    if ((response.status === 404 || response.status === 405) && !legacyTried) {
      legacyTried = true;
      endpoint = `${serverUrl}/ConvertService.ashx`;
      continue;
    }
    if (!response.ok) {
      throw new OfficeConversionError(502, "OFFICE_CONVERSION_UNAVAILABLE", `OnlyOffice 转换服务返回 HTTP ${response.status}`);
    }
    let result: ConversionResponseBody;
    try {
      result = await response.json() as ConversionResponseBody;
    } catch {
      throw new OfficeConversionError(502, "OFFICE_CONVERSION_RESPONSE_INVALID", "OnlyOffice 转换响应不是有效 JSON");
    }
    if (result.error !== undefined && result.error !== 0) throw conversionFailure(result.error);
    if (result.endConvert === true) {
      if (typeof result.fileUrl !== "string" || !result.fileUrl) {
        throw new OfficeConversionError(502, "OFFICE_CONVERSION_RESULT_INVALID", "转换完成但未返回结果文件");
      }
      const resultHeaders = typeof result.token === "string"
        ? { Authorization: `Bearer ${result.token}` }
        : undefined;
      return downloadOnlyOfficeResult(result.fileUrl, serverUrl, fetchImpl, resultHeaders);
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(1, deadline - Date.now()))));
  }
  throw new OfficeConversionError(504, "OFFICE_CONVERSION_TIMEOUT", "OnlyOffice 转换超时，请稍后重试");
}
