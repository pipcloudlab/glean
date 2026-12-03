import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { homedir } from "node:os";
import { GitHub } from "./github.ts";
import { Store } from "./store.ts";
import { createApp } from "./app.ts";
import { Channels } from "./channels.ts";
import { Cloud } from "./cloud.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const tool = fileURLToPath(new URL("../", import.meta.url));
const token = process.env.GLEAN_RELEASE_GITHUB_TOKEN || "";
const storeToken = process.env.GLEAN_RELEASE_STORE_ACCESS_TOKEN || "";
const port = Number(process.env.GLEAN_RELEASE_PORT || 4318);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error("无效的 GLEAN_RELEASE_PORT");
const github = new GitHub(token);
const store = new Store(
  join(
    process.env.GLEAN_RELEASE_DATA || join(homedir(), ".glean-release-center"),
    "center.sqlite",
  ),
  [token, storeToken],
);
let vite:
  Awaited<ReturnType<(typeof import("vite"))["createServer"]>> | undefined;
if (process.argv.includes("--dev")) {
  const { createServer } = await import("vite");
  vite = await createServer({
    root: tool,
    server: { middlewareMode: true },
    appType: "spa",
  });
}
const cloud = new Cloud(store, github, root, process.env.GLEAN_RELEASE_CLOUD_PUBLISH === "1");
const server = createApp({
  store,
  github,
  root,
  cloud,
  debugEnabled: process.env.GLEAN_RELEASE_DEBUG === "1",
  dist: join(tool, "dist"),
  dev: vite?.middlewares,
  channels: new Channels(store, github, { storeToken }),
});
server.listen(port, "127.0.0.1", () =>
  console.log(`Glean Release Center · Phase 3 · http://127.0.0.1:${port}`),
);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  await vite?.close();
  store.close();
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
