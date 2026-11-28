// Domain rule: which host names are this machine or this network. One home, so the public-origin check
// in config and the model providers' "remote" mark never disagree about what loopback is.
// Hosts are spelled as URL.hostname gives them: lowercase, IPv4 in dotted form, IPv6 compressed in brackets.

const LOCAL_SUFFIXES = [".local", ".internal", ".lan", ".home.arpa"];
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

// localhost, 127.0.0.0/8 or ::1.
export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
}

// Loopback, a private IPv4 range, link-local, IPv6 unique-local, or a name under a suffix only a local
// network resolves (LOCAL_SUFFIXES). Anything else, and anything that
// cannot be read, is not local: a wrong "local" would hide that a request leaves the network.
export function isLocalNetworkHost(host: string): boolean {
  if (isLoopbackHost(host)) return true;
  const v4 = IPV4.exec(host);
  if (v4) return isLocalIpv4(v4.slice(1).map(Number));
  if (host.startsWith("[") && host.endsWith("]")) return isLocalIpv6(host.slice(1, -1));
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  return name === "localhost" || LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function isLocalIpv4([a, b]: number[]): boolean {
  return a === 10 || a === 127 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

function isLocalIpv6(literal: string): boolean {
  const groups = hextets(literal);
  if (groups === null) return false;
  if (groups[7] === 1 && groups.slice(0, 7).every((g) => g === 0)) return true; // ::1
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return isLocalIpv4([groups[6]! >> 8, groups[6]! & 255]); // ::ffff:a.b.c.d is the IPv4 address a.b.c.d
  }
  return (groups[0]! & 0xfe00) === 0xfc00 || (groups[0]! & 0xffc0) === 0xfe80;
}

// The eight 16-bit groups of an IPv6 literal without brackets, or null when it is not one.
function hextets(literal: string): number[] | null {
  const halves = literal.split("::");
  if (halves.length > 2) return null;
  const parse = (text: string): number[] | null => {
    if (text === "") return [];
    const out: number[] = [];
    for (const part of text.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(parseInt(part, 16));
    }
    return out;
  };
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  if (head === null || tail === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const gap = 8 - head.length - tail.length;
  return gap < 1 ? null : [...head, ...new Array<number>(gap).fill(0), ...tail];
}
