import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
import { startFakeT3 } from "../scripts/fixture-t3.mts";
import { createProfileT3Guard } from "./profiles.mts";
import { T3Client, environmentCheckFailure } from "./t3rpc.mts";
import { createVerifiedT3Agent, createVerifiedT3Dispatcher, parseHttpResponse } from "./verified-t3-connection.mts";

type Seen = { path: string; credentialed: boolean };

async function fixtureRoot(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-verified-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** An HTTP server answering as T3 environment `environmentId`, noting each request and the socket it came on. */
async function environmentServer(environmentId: string, port = 0, { chunked = false, close = false } = {}) {
  const seen: { path: string; authorization?: string; socket: Socket }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.push({ path: req.url!, authorization: req.headers.authorization, socket: req.socket });
    const body = req.url!.endsWith("/.well-known/t3/environment") ? JSON.stringify({ environmentId }) : JSON.stringify({ ok: true });
    if (close) res.setHeader("connection", "close");
    if (chunked) { res.writeHead(200, { "content-type": "application/json" }); res.write(body.slice(0, 5)); res.end(body.slice(5)); }
    else res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    seen, port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

const credentialedFetch = (url: string, dispatcher?: unknown) =>
  fetch(url, { headers: { authorization: "Bearer profile-secret" }, ...(dispatcher ? { dispatcher } : {}) } as RequestInit);

test("parseHttpResponse reads a Content-Length or chunked response and refuses one it can't reuse", () => {
  const plain = Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
  assert.deepEqual({ ...parseHttpResponse(plain)!, headers: undefined }, { end: plain.length, status: 200, headers: undefined, body: Buffer.from("{}") });
  assert.equal(parseHttpResponse(plain.subarray(0, plain.length - 1)), null, "waits for the rest of the body");
  assert.equal(parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\nContent-Le")), null, "waits for the rest of the head");
  const chunked = Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;x=y\r\n{\"a\r\n4\r\n\":1}\r\n0\r\nTrailer: z\r\n\r\n");
  const parsed = parseHttpResponse(chunked)!;
  assert.equal(parsed.end, chunked.length);
  assert.equal(parsed.body.toString(), "{\"a\":1}");
  assert.equal(parseHttpResponse(chunked.subarray(0, chunked.length - 2)), null, "waits for the closing empty line");
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}")), /closes the connection/);
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\n{}")), /closes the connection/);
  assert.ok(parseHttpResponse(Buffer.from("HTTP/1.0 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\n{}")));
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\n\r\n{}")), /no usable length/);
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n")), /transfer encoding/);
  assert.throws(() => parseHttpResponse(Buffer.from("SSH-2.0-OpenSSH\r\n\r\n")), /not an HTTP/);
  assert.throws(() => parseHttpResponse(Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${128 * 1024}\r\n\r\n`)), /too large/);
  assert.throws(() => parseHttpResponse(Buffer.alloc(20 * 1024, 0x61)), /too large/);
});

test("a verified connection proves its environment on the same socket that then carries the token", async (t) => {
  for (const chunked of [false, true]) {
    const server = await environmentServer("work", 0, { chunked });
    const dispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${server.port}`, "work");
    t.after(async () => { await dispatcher.close(); await server.close(); });
    for (const path of ["/api/projects", "/api/other", "/api/third", "/api/fourth"]) {
      const response = await credentialedFetch(`http://127.0.0.1:${server.port}${path}`, dispatcher);
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    // undici may open a second connection; whichever socket carries the token asked first, and only once.
    const bySocket = new Map<Socket, string[]>();
    for (const entry of server.seen) bySocket.set(entry.socket, [...(bySocket.get(entry.socket) ?? []), `${entry.path} ${entry.authorization ?? "-"}`]);
    for (const requests of bySocket.values()) {
      assert.equal(requests[0], "/.well-known/t3/environment -", `chunked: ${chunked}: ${requests.join(", ")}`);
      assert.ok(requests.slice(1).every((request) => request.endsWith(" Bearer profile-secret")), `chunked: ${chunked}: ${requests.join(", ")}`);
    }
    assert.equal(server.seen.filter((entry) => entry.authorization).length, 4);
    assert.ok(server.seen.length - 4 < 4, "a verified socket is reused, not checked again for every request");
  }
});

test("a server that took the address after the environment check never receives the token", async (t) => {
  const root = await fixtureRoot(t);
  const original = await environmentServer("work");
  const port = original.port;
  const url = `http://127.0.0.1:${port}`;
  const guard = createProfileT3Guard(url, "work");
  const dispatcher = createVerifiedT3Dispatcher(url, "work");
  t.after(() => dispatcher.close());
  // The check passes against the real environment...
  assert.equal((await guard()).environmentId, "work");
  // ...and then another environment takes the address before the request goes out.
  await original.close();
  const replacement: Seen[] = [];
  const other = await startFakeT3(root, port, { environmentId: "someone-else", observeRequest: ({ path, credentialed }) => replacement.push({ path, credentialed }) });
  t.after(() => other.close());

  const refused = await credentialedFetch(`${url}/api/projects`, dispatcher).then(() => null, (error: unknown) => error);
  assert.ok(refused, "the request was refused");
  assert.equal(environmentCheckFailure(refused)?.status, 409);
  assert.deepEqual(replacement, [{ path: "/.well-known/t3/environment", credentialed: false }]);

  // Without the verified connection the same request does reach the newcomer: the window is real.
  const leaked = await credentialedFetch(`${url}/api/projects`);
  await leaked.arrayBuffer();
  assert.ok(replacement.some((entry) => entry.credentialed), "an unverified connection carries the token to whoever answers");
});

test("T3Client signs in and opens its socket only over connections that reach its environment", async (t) => {
  const root = await fixtureRoot(t);
  const seen: Seen[] = [];
  const work = await startFakeT3(root, 0, { environmentId: "work", observeRequest: ({ path, credentialed }) => seen.push({ path, credentialed }) });
  t.after(() => work.close());
  const url = `http://127.0.0.1:${work.port}`;
  const dispatcher = createVerifiedT3Dispatcher(url, "work");
  t.after(() => dispatcher.close());
  const client = new T3Client({ baseUrl: url, token: "fixture-only", dispatcher, timeoutMs: 5_000 });
  await client.connect();
  client.close();
  assert.ok(seen.some((entry) => entry.path === "/api/auth/websocket-ticket/rpc" && entry.credentialed));
  assert.ok(seen.some((entry) => entry.path === "/ws" && entry.credentialed), "Node's WebSocket used the verified dispatcher too");
  assert.equal(seen[0]?.path, "/.well-known/t3/environment");

  const otherSeen: Seen[] = [];
  const other = await startFakeT3(root, 0, { environmentId: "someone-else", observeRequest: ({ path, credentialed }) => otherSeen.push({ path, credentialed }) });
  t.after(() => other.close());
  const otherUrl = `http://127.0.0.1:${other.port}`;
  const wrong = createVerifiedT3Dispatcher(otherUrl, "work");
  t.after(() => wrong.close());
  const refusedClient = new T3Client({ baseUrl: otherUrl, token: "fixture-only", dispatcher: wrong, timeoutMs: 5_000 });
  await assert.rejects(refusedClient.connect(), (error: unknown) => environmentCheckFailure(error)?.status === 409);
  assert.deepEqual(otherSeen.filter((entry) => entry.credentialed), []);
});

test("the ws proxies' agent opens an upgrade only after the socket proved its environment", async (t) => {
  const root = await fixtureRoot(t);
  const seen: Seen[] = [];
  const work = await startFakeT3(root, 0, { environmentId: "work", observeRequest: ({ path, credentialed }) => seen.push({ path, credentialed }) });
  t.after(() => work.close());
  const open = (port: number, agent: ReturnType<typeof createVerifiedT3Agent>) => new Promise<string>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2`, { headers: { authorization: "Bearer fixture-only" }, agent });
    ws.once("open", () => { ws.close(); resolve("open"); });
    ws.once("unexpected-response", (_req, res) => { res.resume(); resolve(`HTTP ${res.statusCode}`); });
    ws.once("error", (error) => resolve((error as Error & { status?: number }).status === 409 ? "refused 409" : `error ${error.message}`));
  });
  assert.equal(await open(work.port, createVerifiedT3Agent(`http://127.0.0.1:${work.port}`, "work")), "open");
  assert.deepEqual(seen.slice(0, 2).map((entry) => entry.path), ["/.well-known/t3/environment", "/ws"]);

  const otherSeen: Seen[] = [];
  const other = await startFakeT3(root, 0, { environmentId: "someone-else", observeRequest: ({ path, credentialed }) => otherSeen.push({ path, credentialed }) });
  t.after(() => other.close());
  assert.equal(await open(other.port, createVerifiedT3Agent(`http://127.0.0.1:${other.port}`, "work")), "refused 409");
  assert.deepEqual(otherSeen, [{ path: "/.well-known/t3/environment", credentialed: false }]);
  // The agent belongs to one address: it never connects anywhere else.
  assert.match(await open(other.port, createVerifiedT3Agent(`http://127.0.0.1:${work.port}`, "work")), /^error /);
  assert.equal(otherSeen.length, 1);
});

test("the verified dispatcher leaves every other origin alone", async (t) => {
  const guarded = await environmentServer("work");
  const elsewhere = await environmentServer("not-a-t3");
  const dispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${guarded.port}`, "work");
  t.after(async () => { await dispatcher.close(); await guarded.close(); await elsewhere.close(); });
  const response = await credentialedFetch(`http://127.0.0.1:${elsewhere.port}/api/projects`, dispatcher);
  await response.arrayBuffer();
  assert.deepEqual(elsewhere.seen.map((entry) => entry.path), ["/api/projects"], "no environment check on another origin");
  assert.deepEqual(guarded.seen, []);
});

test("an environment that closes the connection after answering is refused rather than trusted", async (t) => {
  const server = await environmentServer("work", 0, { close: true });
  const dispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${server.port}`, "work");
  t.after(async () => { await dispatcher.close(); await server.close(); });
  const refused = await credentialedFetch(`http://127.0.0.1:${server.port}/api/projects`, dispatcher).then(() => null, (error: unknown) => error);
  assert.equal(environmentCheckFailure(refused)?.status, 503);
  assert.deepEqual(server.seen.map((entry) => entry.path), ["/.well-known/t3/environment"]);
});
