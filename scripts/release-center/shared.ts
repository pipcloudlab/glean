export const REPO = "pipcloudlab/glean";

export interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  steps: { name: string; status: string; conclusion: string | null }[];
}
export interface Artifact {
  id: number;
  name: string;
  size: number;
  digest: string | null;
  expired: boolean;
  verification: "not_downloaded";
}
export interface Audit {
  seq: number;
  taskId: string | null;
  at: string;
  event: string;
  detail: string;
}
export interface Release {
  id: number;
  tag: string;
  draft: boolean;
  prerelease: boolean;
  publishedAt: string | null;
  url: string;
  assets: { name: string; size: number; digest: string | null }[];
}
export interface Run {
  id: number;
  title: string;
  workflow: string;
  sha: string;
  status: string;
  conclusion: string | null;
  url: string;
  event: string;
}
export interface Overview {
  repo: string;
  branch: string;
  localSha: string;
  localVersion: string;
  dirty: boolean;
  tokenConfigured: boolean;
  debugEnabled: boolean;
  releases: Release[];
  branches: string[];
  runs: Run[];
  githubError?: string;
}

export const CHANNELS = ["microsoft-store", "docker-hub", "nas"] as const;
export type ChannelId = (typeof CHANNELS)[number];
export type ChannelState = "available" | "pending" | "not_found" | "not_configured" | "unknown" | "error";
export interface ChannelObservation {
  channel: ChannelId;
  version: string;
  at: string;
  state: ChannelState;
  summary: string;
  details: string[];
  url: string;
  // Provider metadata is observed evidence, never a content-validation result.
  evidence: Record<string, unknown>;
}
export interface DistributionAsset {
  id: number;
  name: string;
  size: number;
  digest: string | null;
  contentVerified: false;
}
export interface DistributionSource {
  releaseId: number;
  tag: string;
  sha: string;
  url: string;
  publishedAt: string;
  assets: DistributionAsset[];
}
export interface ChannelHandoff {
  channel: ChannelId;
  target: string;
  blockers: string[];
  instructions: string[];
  assets: DistributionAsset[];
  metadata: Record<string, unknown>;
}
export interface DistributionPlan {
  id: string;
  version: string;
  createdAt: string;
  source: DistributionSource;
  handoffs: ChannelHandoff[];
  executable: false;
  approval: "not_connected";
}
export const RECEIPT_STATES = ["submitted", "reviewing", "published", "rejected", "withdrawn"] as const;
export interface DistributionReceipt {
  id: string;
  planId: string;
  channel: ChannelId;
  version: string;
  sha: string;
  at: string;
  status: (typeof RECEIPT_STATES)[number];
  reference: string;
  evidenceUrl: string;
  notes: string;
  source: "maintainer-report";
  verifiedByProvider: false;
}
export interface ChannelView {
  version: string;
  observations: ChannelObservation[];
  history: ChannelObservation[];
  plans: DistributionPlan[];
  receipts: DistributionReceipt[];
  formalDistribution: false;
}

export interface CloudPlan {
  notes: string;
  id: string;
  branch: string;
  sha: string;
  version: string;
  targets: import("../../scripts/lib/release-cloud-contract.mjs").BuildTarget[];
  createdAt: string;
}
export interface CloudRequest {
  id: string;
  kind: "build" | "publish";
  branch: string;
  workflow: string;
  workflowSha: string;
  inputs: import("../../scripts/lib/release-cloud-contract.mjs").BuildRequest | import("../../scripts/lib/release-cloud-contract.mjs").PublishRequest;
  state: "dispatching" | "unknown" | "running" | "succeeded" | "failed";
  createdAt: string;
  updatedAt: string;
  runId?: number;
  runAttempt?: number;
  url?: string;
  error?: string;
  jobs: Job[];
  artifacts: Artifact[];
}
export interface CloudView { enabled: boolean; publishEnabled: boolean; requests: CloudRequest[] }
