// Domain rule: webhook destination URL validation and SSRF protection.
// Reuses isLocalNetworkHost from hosts.ts and extends it with CGNAT (RFC 6598, 100.64/10) and unspecified
// addresses (0.0.0.0, ::), plus DNS resolution checks right before delivery when allowLocal is false.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isLocalNetworkHost } from "../hosts";
import { WebhookError } from "./errors";

const MAX_URL_BYTES = 2048;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isBlockedIpv4(host: string): boolean {
  const m = IPV4.exec(host);
  if (!m) return false;
  const [a, b] = m.slice(1).map(Number) as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 ("this host")
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 shared/CGNAT range (100.64/10)
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isBlockedIpv6(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const lower = bare.toLowerCase();
  if (lower === "::" || lower === "0:0:0:0:0:0:0:0") return true;
  if (lower.startsWith("ff")) return true; // multicast
  const v4Mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (v4Mapped && isBlockedIpv4(v4Mapped[1]!)) return true;
  return false;
}

export function isDisallowedPublicHost(host: string): boolean {
  const clean = host.toLowerCase();
  const bracketed = isIP(clean) === 6 && !clean.startsWith("[") ? `[${clean}]` : clean;
  if (isLocalNetworkHost(bracketed)) return true;
  if (isBlockedIpv4(clean)) return true;
  if (isIP(clean) === 6 || (clean.startsWith("[") && clean.endsWith("]"))) return isBlockedIpv6(clean);
  return false;
}

export function checkedWebhookUrl(raw: unknown, allowLocal: boolean): string {
  if (typeof raw !== "string") throw new WebhookError("bad_request", "a webhook URL must be text");
  const trimmed = raw.trim();
  if (trimmed === "" || Buffer.byteLength(trimmed, "utf8") > MAX_URL_BYTES) {
    throw new WebhookError("bad_request", `a webhook URL must be 1 to ${MAX_URL_BYTES} bytes`);
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new WebhookError("bad_request", "the webhook URL is not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new WebhookError("bad_request", "a webhook URL must use http:// or https://");
  }
  if (url.username !== "" || url.password !== "") {
    throw new WebhookError("bad_request", "a webhook URL may not contain embedded credentials");
  }
  if (url.hostname === "") {
    throw new WebhookError("bad_request", "a webhook URL must include a host name");
  }
  if (!allowLocal && isDisallowedPublicHost(url.hostname)) {
    throw new WebhookError(
      "bad_request",
      "loopback and private-network webhook URLs are disabled (set FOLIO_WEBHOOK_ALLOW_LOCAL=1 to allow them)",
    );
  }
  return url.toString();
}

export type HostLookup = (hostname: string) => Promise<{ address: string }[]>;

const defaultLookup: HostLookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

// Checks the host both syntactically and after DNS resolution right before sending an HTTP request,
// preventing DNS rebinding from routing a public-looking hostname to a loopback or private IP.
export async function assertDeliveryHostAllowed(urlText: string, allowLocal: boolean, lookup: HostLookup = defaultLookup): Promise<void> {
  const url = new URL(urlText);
  if (allowLocal) return;
  if (isDisallowedPublicHost(url.hostname)) {
    throw new WebhookError("bad_request", "blocked by local-network webhook policy");
  }
  const bare = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
  if (isIP(bare) !== 0) return;
  const addrs = await lookup(bare);
  if (addrs.length === 0) throw new WebhookError("bad_request", "webhook host did not resolve");
  for (const { address } of addrs) {
    if (isDisallowedPublicHost(address)) {
      throw new WebhookError("bad_request", "webhook host resolved to a disallowed local or private address");
    }
  }
}
