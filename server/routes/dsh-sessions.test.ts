import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { json, readBody } from "../harness/http.ts";
import type { ProviderAdapter } from "../contracts.ts";
import { requiredScope } from "../request-auth.ts";
import { createDshSessionRoutes } from "./dsh-sessions.ts";
import { dispatchRoutes } from "./table.ts";

let server: Server;
afterEach(async () => { if (server) { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); } });

it("limits DSH session reads and writes to authorized, idle, matching conversations", async () => {
  const data = { defaultSessionId: "default", selectedSessionId: null, effectiveSessionId: "default", pending: false, sessions: [] };
  const list = vi.fn(async () => data), bind = vi.fn(async () => data);
  let busy = false;
  const route = createDshSessionRoutes({
    permitted: auth => auth.scopes.includes("admin"), busy: () => busy,
    adapter: (botId, threadId) => botId === "bot" && threadId === "thread" ? { dshSessions: { list, bind } } as unknown as ProviderAdapter : undefined,
  });
  server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const handled = await dispatchRoutes([route], { req, res, url, path: url.pathname, method: req.method!,
      auth: { kind: "loopback", scopes: req.headers["x-client"] ? ["client"] : ["admin"] }, json, readBody });
    if (!handled) json(res, 404, {});
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const path = "/api/bots/bot/threads/thread/dsh-sessions";
  const put = (body: unknown, headers = {}) => fetch(base + path, { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  expect(requiredScope("GET", path)).toBe("admin");
  expect(requiredScope("PUT", path)).toBe("admin");
  expect((await fetch(base + path, { headers: { "x-client": "1" } })).status).toBe(403);
  expect((await put({ sessionId: "other" }, { "x-client": "1" })).status).toBe(403);
  expect(list).not.toHaveBeenCalled(); expect(bind).not.toHaveBeenCalled();
  expect((await fetch(base + path.replace("/thread/", "/foreign/"))).status).toBe(404);
  expect(await (await fetch(base + path)).json()).toEqual(data);
  expect(list).toHaveBeenCalledWith("thread", "bot");
  expect((await put({ sessionId: "--bad space" })).status).toBe(400);
  expect((await put({ sessionId: "other", extra: true })).status).toBe(400);
  busy = true;
  expect((await put({ sessionId: "other" })).status).toBe(409);
  expect(bind).not.toHaveBeenCalled(); busy = false;
  expect((await put({ sessionId: "other" })).status).toBe(200);
  expect(bind).toHaveBeenLastCalledWith("thread", "other", "bot");
  expect((await put({ sessionId: null })).status).toBe(200);
  expect(bind).toHaveBeenLastCalledWith("thread", null, "bot");
  bind.mockRejectedValueOnce(new Error("原请求仍待回读"));
  expect((await put({ sessionId: "other" })).status).toBe(409);
});
