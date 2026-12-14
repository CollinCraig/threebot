// Machines discovery and node sync deliberately allow private peers. Resolve once and connect
// to the same address, keeping the original HTTPS name for certificate verification.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { blockedAddress, requestPinned, type Pinned } from "./external-fetch.mts";
import { isPublicAddress } from "./ip-address.mts";
import { withTimeout } from "./timeout.mts";

type Policy = { allowPublic?: boolean; allowLoopback?: boolean };
type Lookup = (host: string) => Promise<Pinned[]>;

export function isPrivatePeerAddress(address: string) {
  const family = isIP(address);
  if (!family || blockedAddress(address)) return false;
  if (family === 6) return /^f[cd]/i.test(address);
  const [a, b] = address.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

const defaultLookup: Lookup = (host) => lookup(host, { all: true });

export async function resolvePeerAddress(url: URL, { allowPublic, allowLoopback }: Policy = {}, resolve = defaultLookup): Promise<Pinned> {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const family = isIP(host);
  const loopback = allowLoopback && ["localhost", "127.0.0.1", "::1"].includes(host);
  if (blockedAddress(host)) throw new Error("Peer address is reserved.");
  const addresses = family ? [{ address: host, family }] : await withTimeout(resolve(host), 1500, "Peer address lookup timed out.");
  const allowed = (address: string) => !blockedAddress(address) && (
    (loopback && (address === "127.0.0.1" || address === "::1")) ||
    (!loopback && (isPrivatePeerAddress(address) || (allowPublic && !address.includes("::ffff:") && isPublicAddress(address))))
  );
  if (!addresses.length || !addresses.every(({ address }) => allowed(address))) {
    throw new Error("The peer must resolve to a private network address or use an explicitly configured origin.");
  }
  return addresses.find(({ family }) => family === 4) ?? addresses[0];
}

/** No redirect may redirect a health probe or credential to a different address. */
export async function fetchPinnedPeer(url: URL, init: RequestInit, address: Pinned) {
  init.signal?.throwIfAborted();
  const response = await requestPinned(url, init, address);
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Peer requests cannot follow redirects.");
  }
  return response;
}
