import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { GitHub } from "../server/github.ts";
import { Store } from "../server/store.ts";

export const root = fileURLToPath(new URL("../../../", import.meta.url));

export class FakeGitHub extends GitHub {
  constructor() {
    super("ghp_fixture_secret");
  }
  override async releases() {
    return [];
  }
  override async list() {
    return [];
  }
  override async runs() {
    return [];
  }
}

export function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "glean-rc-test-"));
  const path = join(directory, "center.sqlite");
  const github = new FakeGitHub();
  const store = new Store(path, [github.token]);
  t.after(() => {
    try {
      store.close();
    } catch {}
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, path, store, github };
}
