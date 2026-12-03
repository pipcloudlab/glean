import test from "node:test";
import assert from "node:assert/strict";
import { GitHub } from "../server/github.ts";
import { AppError } from "../server/errors.ts";

test("REST pagination follows every page and reads artifact digest without claiming verification", async () => {
  const calls: string[] = [];
  const github = new GitHub("", (async (raw: any) => {
    const url = new URL(raw);
    calls.push(url.href);
    if (url.pathname.endsWith("/artifacts"))
      return Response.json({
        artifacts: [
          {
            id: 1,
            name: "test",
            size_in_bytes: 10,
            digest: "sha256:hash",
            expired: false,
          },
        ],
      });
    return Response.json(
      url.searchParams.get("page") === "1"
        ? Array.from({ length: 100 }, (_, id) => ({ id }))
        : [{ id: 100 }],
    );
  }) as typeof fetch);
  assert.equal((await github.list("branches")).length, 101);
  assert.equal(calls.length, 2);
  assert.deepEqual((await github.artifacts(1))[0], {
    id: 1,
    name: "test",
    size: 10,
    digest: "sha256:hash",
    expired: false,
    verification: "not_downloaded",
  });
});
test("rate-limit and expired-token errors retain actionable status and retry guidance", async () => {
  for (const status of [401, 403, 429]) {
    const github = new GitHub(
      "",
      (async () =>
        new Response("{}", {
          status,
          headers:
            status === 403 || status === 429 ? { "retry-after": "120" } : {},
        })) as typeof fetch,
    );
    await assert.rejects(
      github.runs(),
      (e: any) =>
        e instanceof AppError && e.status === (status === 401 ? 401 : 429),
    );
  }
});
test("job log redirects do not forward GitHub Authorization and reject arbitrary hosts", async () => {
  const calls: any[] = [];
  const github = new GitHub("ghp_secret", (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("api.github.com"))
      return new Response(null, {
        status: 302,
        headers: {
          location: "https://results.blob.core.windows.net/logs?sig=private",
        },
      });
    return new Response("Build log");
  }) as typeof fetch);
  assert.equal(await github.jobLog(1), "Build log");
  assert.equal(calls[1].init.headers, undefined);
  const malicious = new GitHub(
    "",
    (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://attacker.invalid/logs" },
      })) as typeof fetch,
  );
  await assert.rejects(malicious.jobLog(1), /允许范围/);
});
