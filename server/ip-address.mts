import net from "node:net";

export const subnets = (type: "ipv4" | "ipv6", ranges: [string, number][]) => {
  const list = new net.BlockList();
  for (const [address, prefix] of ranges) list.addSubnet(address, prefix, type);
  return list;
};
const PRIVATE_V4 = subnets("ipv4", [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]]);
/** IPv6 on the internet is global unicast (2000::/3), less Teredo, documentation and 6to4, which wrap other addresses. */
const GLOBAL_V6 = subnets("ipv6", [["2000::", 3]]);
const SPECIAL_V6 = subnets("ipv6", [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]]);

/**
 * The IPv4 address an IPv6 address stands for: mapped (`::ffff:a9fe:a9fe`), compatible (`::a9fe:a9fe`),
 * NAT64 (`64:ff9b::`) or 6to4 (`2002:`), however it is spelled. Null for any other address.
 */
export function embeddedIpv4(address: string): string | null {
  const bare = address.replace(/%.*$/u, "");
  if (!net.isIPv6(bare)) return null;
  const canonical = new URL(`http://[${bare}]`).hostname.slice(1, -1);
  const groups = /^(?:::ffff:|64:ff9b::|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(canonical) ?? /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/u.exec(canonical);
  if (!groups) return null;
  const [high, low] = [parseInt(groups[1], 16), parseInt(groups[2], 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/** Is the address globally routable, excluding private and special-use ranges? */
export function isPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) return !PRIVATE_V4.check(address, "ipv4");
  // A zone (`fe80::1%eth0`) only means something on a local link.
  if (!net.isIPv6(address) || address.includes("%")) return false;
  // An IPv4 address written as IPv6 (`::ffff:7f00:1`, however spelled) is judged as the IPv4 address it is.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(new URL(`http://[${address}]`).hostname.slice(1, -1));
  if (mapped) {
    const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
    return isPublicAddress([high >> 8, high & 255, low >> 8, low & 255].join("."));
  }
  return GLOBAL_V6.check(address, "ipv6") && !SPECIAL_V6.check(address, "ipv6");
}
