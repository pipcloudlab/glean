import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Overview } from "../shared.ts";
import { redact } from "./errors.ts";
import { GitHub } from "./github.ts";

export class OverviewService {
  constructor(
    readonly root: string,
    readonly github: GitHub,
    readonly debugEnabled = false,
  ) {}
  local() {
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: this.root,
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    return {
      branch: git("branch", "--show-current"),
      localSha: git("rev-parse", "HEAD"),
      dirty: !!git("status", "--porcelain"),
      localVersion: JSON.parse(
        readFileSync(join(this.root, "package.json"), "utf8"),
      ).version,
    };
  }
  async get(): Promise<Overview> {
    const result: Overview = {
      ...this.local(),
      repo: "pipcloudlab/glean",
      tokenConfigured: !!this.github.token,
      debugEnabled: this.debugEnabled,
      releases: [],
      branches: [],
      runs: [],
    };
    const responses = await Promise.allSettled([
      this.github.releases(),
      this.github.list("branches"),
      this.github.runs(),
    ]);
    if (responses[0].status === "fulfilled") result.releases = responses[0].value;
    if (responses[1].status === "fulfilled")
      result.branches = responses[1].value.map((b: any) => b.name);
    if (responses[2].status === "fulfilled") result.runs = responses[2].value;
    result.githubError =
      responses
        .filter((r) => r.status === "rejected")
        .map((r) =>
          redact(String((r as PromiseRejectedResult).reason.message), [
            this.github.token,
          ]),
        )
        .join("；") || undefined;
    return result;
  }
}
