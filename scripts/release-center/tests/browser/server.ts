// Isolated E2E fixture: real HTTP, SQLite and React; deterministic GitHub boundary.
import { readFile } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Cloud } from "../../server/cloud";
import { expectedArtifacts, normalizeBuild } from "../../../../scripts/lib/release-cloud-contract.mjs";
import { Store } from "../../server/store";
import { createApp } from "../../server/app";
import { GitHub } from "../../server/github";
import { Channels } from "../../server/channels";
import { root } from "../helpers";
import { ChannelGitHub, ChannelProvider, storeToken } from "../channels-fixture";

class BrowserCloudGitHub extends GitHub {
  cloudRuns: any[] = [];
  buildInput: any;
  constructor() { super("ghp_fixture_secret"); }
  override async resolve() { return "a".repeat(40); }
  override async content(path: string) { return readFile(join(root, path), "utf8"); }
  override async request(path: string, method = "GET", body?: any) {
    if (method === "POST" && path.endsWith("/dispatches")) {
      this.buildInput = normalizeBuild(body.inputs);
      this.cloudRuns.push({ id: 501, display_title: `Release build ${body.inputs.request_id}`, head_sha: "a".repeat(40), path: ".github/workflows/release-build.yml" });
    }
    return {};
  }
  override async list() { return this.cloudRuns; }
  override async releases() { return []; }
  override async runs() { return []; }
  override async run() { return { id:501,run_attempt:1,status:"completed",conclusion:"success",head_sha:"a".repeat(40),path:".github/workflows/release-build.yml" }; }
  override async jobs() { return [{id:601,name:"Build Linux",status:"completed",conclusion:"success",steps:[{name:"Package",status:"completed",conclusion:"success"}]}]; }
  override async artifacts() { return [...expectedArtifacts(this.buildInput),"release-manifest"].map((name,index)=>({id:index+1,name,size:1,digest:`sha256:${"b".repeat(64)}`,expired:false,verification:"not_downloaded" as const})); }
  override async jobLog() { return "Build finished"; }
}

const directory = mkdtempSync(join(tmpdir(), "glean-rc-browser-"));
const store = new Store(join(directory, "center.sqlite"));
const cloudGithub = new BrowserCloudGitHub();
const server = createApp({
  store,
  github: cloudGithub,
  root,
  cloud: new Cloud(store, cloudGithub, root),
  dist: fileURLToPath(new URL("../../dist", import.meta.url)),
  channels: new Channels(store, new ChannelGitHub(), { storeToken }, new ChannelProvider().transport),
});
server.listen(4328, "127.0.0.1");
async function stop() {
  server.closeAllConnections();
  server.close();
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
