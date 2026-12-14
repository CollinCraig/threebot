import assert from "node:assert/strict";
import test from "node:test";
import type { IncomingMessage } from "node:http";
import { acceptsPeer, privateIPv4 } from "./mac-wifi.mts";

test("Wi-Fi sharing accepts the advertised host and same-site private network clients only", () => {
  const host = "studio.local:3788";
  const request = (remoteAddress: string, extra: Record<string, string> = {}) =>
    acceptsPeer({ socket: { remoteAddress }, headers: { host, ...extra } } as IncomingMessage, host);
  assert.equal(request("192.168.0.2"), true);
  assert.equal(request("10.2.3.4", { origin: "https://" + host }), true);
  assert.equal(request("10.2.3.4", { origin: "http://" + host }), false);
  assert.equal(request("10.2.3.4", { host: "localhost" }), false);
  assert.equal(request("10.2.3.4", { "sec-fetch-site": "cross-site" }), false);
  assert.equal(request("10.2.3.4", { origin: "https://another.local" }), false);
  for (const address of ["172.16.0.2", "172.31.0.2"]) assert.ok(privateIPv4(address));
  for (const address of ["172.32.0.2", "172.15.0.2", "127.0.0.1", "203.0.113.1", "::1"]) assert.ok(!request(address));
});
