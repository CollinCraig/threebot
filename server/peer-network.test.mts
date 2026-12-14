import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { fetchPinnedPeer, resolvePeerAddresses } from "./peer-network.mts";

test("peer DNS permits private LAN and Tailscale addresses and rejects mixed or reserved results", async () => {
  const url = new URL("https://peer.home.arpa:8443");
  const ip = { address: "100.72.10.11", family: 4 };
  const ip6 = { address: "fd7a:115c:a1e0::10", family: 6 };
  const lookup = (addresses: typeof ip[]) => async (host: string) => {
    assert.equal(host, "peer.home.arpa");
    return addresses;
  };
  assert.deepEqual(await resolvePeerAddresses(url, {}, lookup([ip6, ip])), [ip6, ip]);
  for (const address of ["8.8.8.8", "127.0.0.1", "169.254.169.254", "100.100.100.200", "fd00:ec2::254", "::ffff:7f00:1"]) {
    await assert.rejects(resolvePeerAddresses(url, {}, lookup([ip, { address, family: address.includes(":") ? 6 : 4 }])), /private network/);
  }
  for (const address of ["169.254.169.254", "100.100.100.200", "[fd00:ec2::254]"]) {
    await assert.rejects(resolvePeerAddresses(new URL(`https://${address}`), { allowPublic: true }), /reserved|private network/);
  }
  const publicAddresses = [{ address: "8.8.8.8", family: 4 }];
  assert.deepEqual(await resolvePeerAddresses(url, { allowPublic: true }, lookup(publicAddresses)), publicAddresses);
});

test("pinned peer requests decode compressed responses through the validated address", async (t) => {
  const json = JSON.stringify({ ok: true, version: "0.1.53" });
  const compressed = new Map([
    ["/gzip", [gzipSync(json), "gzip"] as const],
    ["/deflate", [deflateSync(json), "deflate"] as const],
    ["/raw-deflate", [deflateRawSync(json), "deflate"] as const],
    ["/br", [brotliCompressSync(json), "br"] as const],
  ]);
  const server = createServer((req, res) => {
    const encoded = compressed.get(req.url ?? "");
    if (!encoded) { res.writeHead(404).end(); return; }
    const [bytes, encoding] = encoded;
    res.writeHead(200, { "content-encoding": encoding, "content-length": bytes.length });
    res.write(bytes.subarray(0, 1));
    setImmediate(() => res.end(bytes.subarray(1)));
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  for (const pathname of compressed.keys()) {
    const url = new URL(`http://peer.test:${address.port}${pathname}`);
    const response = await fetchPinnedPeer(url, {}, [{ address: "127.0.0.1", family: 4 }]);
    assert.deepEqual(await response.json(), { ok: true, version: "0.1.53" });
  }
});

test("pinned response bodies settle after truncated compression or cancellation", { timeout: 5000 }, async (t) => {
  const json = '{"ok":true}';
  const bytes = deflateSync(json);
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-encoding": "deflate" });
    if (req.url === "/truncated") res.end(bytes.subarray(0, -2));
    else res.write(bytes.subarray(0, 3));
  }).listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://peer.test:${address.port}`;
  const pin = [{ address: "127.0.0.1", family: 4 }];
  const truncated = await fetchPinnedPeer(new URL("/truncated", origin), {}, pin);
  // Fetch may accept the complete payload despite the missing checksum. Either way, the
  // body must settle without an uncaught decompressor error.
  await truncated.text().then((body) => assert.equal(body, json), (error) => assert.ok(error instanceof TypeError));
  const controller = new AbortController();
  const streaming = await fetchPinnedPeer(new URL("/stream", origin), { signal: controller.signal }, pin);
  const pending = streaming.text();
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("peer requests connect to the vetted IP, retain the original host and do not follow redirects", async (t) => {
  const hosts: Array<string | undefined> = [];
  const paths: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    hosts.push(req.headers.host);
    paths.push(req.url);
    if (req.url === "/unsupported") { res.writeHead(700).end(); return; }
    res.writeHead(302, { location: "/next" }).end();
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const host = `test-address.invalid:${address.port}`;
  const addresses = [{ address: "127.0.0.1", family: 4 }];
  await assert.rejects(fetchPinnedPeer(new URL(`http://${host}/health`), {}, addresses), /cannot follow redirects/);
  assert.deepEqual(hosts, [host]);
  assert.deepEqual(paths, ["/health"]);
  await assert.rejects(fetchPinnedPeer(new URL(`http://${host}/unsupported`), {}, addresses), /unsupported HTTP status/);
});

test("pinned peer requests fall back to another vetted address family", { timeout: 5000 }, async (t) => {
  const server = createServer((req, res) => res.end(req.headers.host)).listen(0, "::1");
  try {
    await once(server, "listening");
  } catch (error) {
    if (!["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    return t.skip("IPv6 loopback is unavailable");
  }
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = new URL(`http://peer.test:${address.port}/health`);
  const ipv4 = { address: "127.0.0.1", family: 4 };
  const ipv6 = { address: "::1", family: 6 };
  await assert.rejects(fetchPinnedPeer(url, {}, [ipv4]));
  const response = await fetchPinnedPeer(url, {}, [ipv4, ipv6]);
  assert.equal(await response.text(), url.host);
});
