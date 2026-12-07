import { getDb } from "../db/schema.js";
import { documentDigest, verifySignedDocument } from "./signatures.js";
import { officialTrustRootsFor } from "./officialRegistryTrustRoots.js";

export interface GuardedRegistryDocument extends Record<string, unknown> {
  sequence: number;
  generatedAt: string;
  expiresAt: string;
  signerKeyId: string;
  signature: string;
}

export interface VerifiedRegistryMetadata {
  sourceId: string;
  sequence: number;
  digest: string;
  generatedAt: string;
  expiresAt: string;
  signerKeyId: string;
  documentJson: string;
}

const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

export class RegistryMetadataGuard {
  validate(
    sourceId: string,
    document: GuardedRegistryDocument,
    signerPublicKey: string,
    now = Date.now(),
  ): VerifiedRegistryMetadata {
    this.resetLegacyCustomStateForOfficialRoot(sourceId);
    if (!Number.isSafeInteger(document.sequence) || document.sequence < 0
      || typeof document.generatedAt !== "string" || !Number.isFinite(Date.parse(document.generatedAt))
      || typeof document.expiresAt !== "string" || !Number.isFinite(Date.parse(document.expiresAt))
      || typeof document.signerKeyId !== "string" || !document.signerKeyId
      || typeof document.signature !== "string" || !document.signature) {
      throw codedError("Registry 元数据缺少 sequence/generatedAt/expiresAt/signerKeyId/signature", "REGISTRY_METADATA_INVALID");
    }
    const generatedAt = Date.parse(document.generatedAt);
    const expiresAt = Date.parse(document.expiresAt);
    if (generatedAt > now + MAX_FUTURE_SKEW_MS) {
      throw codedError("Registry 元数据生成时间异常超前", "REGISTRY_METADATA_FROM_FUTURE");
    }
    if (expiresAt <= now || expiresAt <= generatedAt) {
      throw codedError("Registry 元数据已过期或有效期无效", "REGISTRY_METADATA_EXPIRED");
    }
    if (!verifySignedDocument(document, document.signature, signerPublicKey)) {
      throw codedError("V2 Registry 元数据签名无效", "REGISTRY_SIGNATURE_INVALID");
    }

    const digest = documentDigest(document);
    this.assertSequenceAndDigest(sourceId, document.sequence, digest, document.generatedAt);
    return {
      sourceId,
      sequence: document.sequence,
      digest,
      generatedAt: document.generatedAt,
      expiresAt: document.expiresAt,
      signerKeyId: document.signerKeyId,
      documentJson: JSON.stringify(document),
    };
  }

  persist(metadata: VerifiedRegistryMetadata, verifiedAt = new Date().toISOString()): void {
    this.resetLegacyCustomStateForOfficialRoot(metadata.sourceId);
    this.assertCurrent(metadata);
    getDb().prepare(`INSERT INTO plugin_registry_metadata_state(
      sourceId,highestSeenSequence,documentDigest,generatedAt,expiresAt,verifiedAt,signerKeyId,documentJson
    ) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(sourceId) DO UPDATE SET
      highestSeenSequence=excluded.highestSeenSequence,documentDigest=excluded.documentDigest,
      generatedAt=excluded.generatedAt,expiresAt=excluded.expiresAt,verifiedAt=excluded.verifiedAt,
      signerKeyId=excluded.signerKeyId,documentJson=excluded.documentJson
    WHERE excluded.highestSeenSequence >= plugin_registry_metadata_state.highestSeenSequence`)
      .run(metadata.sourceId, metadata.sequence, metadata.digest, metadata.generatedAt, metadata.expiresAt,
        verifiedAt, metadata.signerKeyId, metadata.documentJson);
  }

  assertCurrent(metadata: Pick<VerifiedRegistryMetadata, "sourceId" | "sequence" | "digest" | "generatedAt">): void {
    this.resetLegacyCustomStateForOfficialRoot(metadata.sourceId);
    this.assertSequenceAndDigest(metadata.sourceId, metadata.sequence, metadata.digest, metadata.generatedAt);
  }

  /** 在解析旧 root-chain 之前隔离“自定义→编译官方”的信任世代；返回是否发生切换。 */
  prepareSource(sourceId: string): boolean {
    return this.resetLegacyCustomStateForOfficialRoot(sourceId);
  }

  /**
   * 同一 sourceId 从管理员自定义 pin 变为编译官方根时，旧 sequence/摘要和轮换链
   * 属于另一信任世代。只清理这一次“自定义→官方”身份切换；官方源内部的回滚和
   * 同 sequence 分歧检查保持不变，reserved 但无编译根的 official-v2 永不清理。
   */
  private resetLegacyCustomStateForOfficialRoot(sourceId: string): boolean {
    const roots = officialTrustRootsFor(sourceId);
    if (roots.length === 0) return false;
    const db = getDb();
    const legacy = db.prepare(`SELECT official,registryKeyId,registryPublicKey FROM plugin_sources WHERE id=?`)
      .get(sourceId) as { official: number; registryKeyId: string | null; registryPublicKey: string | null } | undefined;
    if (!legacy || legacy.official !== 0 || !legacy.registryKeyId || !legacy.registryPublicKey) return false;
    const matchesCompiledRoot = roots.some((root) => root.keyId === legacy.registryKeyId && root.publicKey === legacy.registryPublicKey);
    if (matchesCompiledRoot) return false;
    let switched = false;
    db.transaction(() => {
      // 事务内重读，避免并发刷新重复删除新官方状态。
      const current = db.prepare(`SELECT official,registryKeyId,registryPublicKey FROM plugin_sources WHERE id=?`)
        .get(sourceId) as typeof legacy | undefined;
      if (!current || current.official !== 0) return;
      db.prepare("DELETE FROM plugin_registry_metadata_state WHERE sourceId=?").run(sourceId);
      db.prepare("DELETE FROM plugin_registry_root_chain WHERE sourceId=?").run(sourceId);
      db.prepare("DELETE FROM plugin_trust_records WHERE sourceId=?").run(sourceId);
      db.prepare("DELETE FROM marketplace_cache WHERE sourceId=?").run(sourceId);
      db.prepare("DELETE FROM plugin_advisory_receipts WHERE sourceId=?").run(sourceId);
      db.prepare("DELETE FROM plugin_security_advisories WHERE sourceId=?").run(sourceId);
      db.prepare("DELETE FROM plugin_advisory_sequence_state WHERE sourceId=?").run(sourceId);
      db.prepare("UPDATE plugin_sources SET official=1,registryKeyId=NULL,registryPublicKey=NULL WHERE id=? AND official=0").run(sourceId);
      switched = true;
    })();
    return switched;
  }

  private assertSequenceAndDigest(sourceId: string, sequence: number, digest: string, generatedAt: string): void {
    const previous = getDb().prepare(`SELECT highestSeenSequence,documentDigest,generatedAt FROM plugin_registry_metadata_state WHERE sourceId=?`)
      .get(sourceId) as { highestSeenSequence: number; documentDigest: string; generatedAt: string } | undefined;
    if (previous && sequence < previous.highestSeenSequence) {
      throw codedError("Registry 元数据 sequence 回退", "REGISTRY_METADATA_ROLLBACK");
    }
    if (previous && sequence === previous.highestSeenSequence && digest !== previous.documentDigest) {
      throw codedError("Registry 元数据同 sequence 内容发生变化", "REGISTRY_METADATA_EQUIVOCATION");
    }
    if (previous && sequence > previous.highestSeenSequence && Date.parse(generatedAt) < Date.parse(previous.generatedAt)) {
      throw codedError("Registry 元数据 sequence 前进但 generatedAt 倒退", "REGISTRY_METADATA_TIME_ROLLBACK");
    }
  }
}
