/** Client address for limits and audit logs. Forwarded headers count only from a trusted proxy. */

import { isIP } from "node:net";

function envFlag(name, env) {
  const v = String(env?.[name] || "").trim();
  return v === "1" || /^true$/i.test(v);
}

function ipv4Bytes(value) {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const bytes = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

function ipv6Groups(value) {
  let v = value;
  const dot = v.lastIndexOf(".");
  if (dot !== -1) {
    const colon = v.lastIndexOf(":");
    if (colon === -1) return null;
    const tail = ipv4Bytes(v.slice(colon + 1));
    if (!tail) return null;
    const hi = ((tail[0] << 8) | tail[1]).toString(16);
    const lo = ((tail[2] << 8) | tail[3]).toString(16);
    v = `${v.slice(0, colon + 1)}${hi}:${lo}`;
  }
  const halves = v.split("::");
  if (halves.length > 2) return null;
  const side = (text) => {
    if (text === "") return [];
    return text.split(":").map((group) => {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return NaN;
      return Number.parseInt(group, 16);
    });
  };
  const left = side(halves[0]);
  const right = halves.length === 2 ? side(halves[1]) : [];
  if (left.some((n) => Number.isNaN(n)) || right.some((n) => Number.isNaN(n))) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  if (left.length + right.length > 7) return null;
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}

function bytesFromGroups(groups) {
  const bytes = [];
  for (const group of groups) bytes.push((group >> 8) & 0xff, group & 0xff);
  return bytes;
}

function isMappedIpv4(bytes) {
  if (bytes.length !== 16) return false;
  for (let i = 0; i < 10; i++) if (bytes[i] !== 0) return false;
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

/** 4 or 16 bytes. IPv4-mapped IPv6 stays 16 bytes so a CIDR prefix can be interpreted first. */
function parseAddress(value) {
  let v = String(value || "").trim();
  if (v.startsWith("[") && v.endsWith("]")) v = v.slice(1, -1).trim();
  const zone = v.indexOf("%");
  if (zone !== -1) v = v.slice(0, zone);
  if (!v || v.length > 80 || /[\s,]/.test(v) || isIP(v) === 0) return null;
  if (isIP(v) === 4) {
    const bytes = ipv4Bytes(v);
    return bytes ? { bytes, family: 4 } : null;
  }
  const groups = ipv6Groups(v);
  if (!groups) return null;
  return { bytes: bytesFromGroups(groups), family: 6 };
}

function collapseMapped(parsed) {
  if (!parsed) return null;
  if (parsed.family === 6 && isMappedIpv4(parsed.bytes)) {
    return { bytes: parsed.bytes.slice(12), family: 4 };
  }
  return parsed;
}

function formatIpv6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i] << 8) | bytes[i + 1]);
  let bestStart = -1;
  let bestLen = 0;
  let run = -1;
  for (let i = 0; i <= groups.length; i++) {
    if (i < groups.length && groups[i] === 0) {
      if (run === -1) run = i;
    } else if (run !== -1) {
      const len = i - run;
      if (len > bestLen) {
        bestStart = run;
        bestLen = len;
      }
      run = -1;
    }
  }
  const parts = groups.map((group) => group.toString(16));
  if (bestLen < 2) return parts.join(":");
  const left = parts.slice(0, bestStart).join(":");
  const right = parts.slice(bestStart + bestLen).join(":");
  if (!left && !right) return "::";
  if (!left) return `::${right}`;
  if (!right) return `${left}::`;
  return `${left}::${right}`;
}

function formatParsed(parsed) {
  if (!parsed) return "";
  if (parsed.family === 4) return parsed.bytes.join(".");
  return formatIpv6(parsed.bytes);
}

/** Canonical IPv4 or IPv6, or "" when the value is not an address. `::ffff:` collapses to IPv4. */
export function normalizeIp(value) {
  return formatParsed(collapseMapped(parseAddress(value)));
}

function header(req, name) {
  const raw = req?.headers?.[name];
  if (Array.isArray(raw)) return String(raw[0] || "");
  return String(raw || "");
}

function headerIps(req, name) {
  const out = [];
  for (const part of header(req, name).split(",")) {
    const ip = normalizeIp(part);
    if (ip) out.push(ip);
  }
  return out;
}

function trustedEntries(env) {
  const entries = [];
  for (const raw of String(env?.ROSTER_TRUSTED_PROXIES || "").split(",")) {
    const item = raw.trim();
    if (!item) continue;
    const slash = item.lastIndexOf("/");
    if (slash === -1) {
      const parsed = collapseMapped(parseAddress(item));
      if (parsed) entries.push({ bytes: parsed.bytes, prefix: null });
      continue;
    }
    const parsed = parseAddress(item.slice(0, slash));
    const prefixText = item.slice(slash + 1).trim();
    if (!parsed || !/^\d+$/.test(prefixText)) continue;
    const prefix = Number(prefixText);
    const max = parsed.family === 4 ? 32 : 128;
    if (prefix > max) continue;
    if (parsed.family === 6 && isMappedIpv4(parsed.bytes) && prefix >= 96) {
      entries.push({ bytes: parsed.bytes.slice(12), prefix: prefix - 96 });
      continue;
    }
    entries.push({ bytes: parsed.bytes, prefix });
  }
  return entries;
}

function sameBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

function inPrefix(ip, network, prefix) {
  if (ip.length !== network.length) return false;
  let bits = prefix;
  for (let i = 0; i < ip.length && bits > 0; i++) {
    const take = Math.min(8, bits);
    const mask = take === 8 ? 0xff : (0xff << (8 - take)) & 0xff;
    if ((ip[i] & mask) !== (network[i] & mask)) return false;
    bits -= take;
  }
  return true;
}

function matchesEntry(ip, entry) {
  if (entry.prefix == null) return sameBytes(ip, entry.bytes);
  return inPrefix(ip, entry.bytes, entry.prefix);
}

/** True when the address is an exact trusted proxy or sits in a trusted CIDR. The blanket flag does not count. */
function isTrustedProxyAddress(ip, entries) {
  const parsed = collapseMapped(parseAddress(ip));
  if (!parsed) return false;
  return entries.some((entry) => matchesEntry(parsed.bytes, entry));
}

function peerTrusted(remote, env, entries) {
  if (envFlag("ROSTER_TRUST_PROXY", env)) return true;
  return isTrustedProxyAddress(remote, entries);
}

/**
 * Client address from X-Forwarded-For. Walk from the right and skip hops that are trusted proxies.
 * The leftmost hop is used only when every hop is trusted. Invalid tokens are already dropped.
 */
function fromForwarded(hops, entries) {
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!isTrustedProxyAddress(hops[i], entries)) return hops[i];
  }
  return hops[0] || "";
}

function forwardedClient(req, entries) {
  const cf = headerIps(req, "cf-connecting-ip");
  if (cf.length) return cf[0];
  const hops = headerIps(req, "x-forwarded-for");
  if (!hops.length) return "";
  return fromForwarded(hops, entries);
}

function socketLabel(value) {
  const ip = normalizeIp(value);
  if (ip) return ip;
  let v = String(value || "").trim();
  if (v.toLowerCase().startsWith("::ffff:")) v = v.slice("::ffff:".length);
  if (!v || v.length > 80 || /[\s,]/.test(v)) return "";
  return v;
}

/** Real client IP. Forwarded headers are used only when the socket peer is trusted. */
export function clientIp(req, env = process.env) {
  const remote = socketLabel(req?.socket?.remoteAddress || "");
  const entries = trustedEntries(env);
  if (peerTrusted(remote, env, entries)) {
    const forwarded = forwardedClient(req, entries);
    if (forwarded) return forwarded;
  }
  return remote || "unknown";
}

const PROXY_TRUST_WARNING =
  "ROSTER_TRUSTED_PROXIES and ROSTER_TRUST_PROXY are unset. Behind a reverse proxy the auth limiter is one global bucket. Set ROSTER_TRUSTED_PROXIES to the proxy address or CIDR, or set ROSTER_TRUST_PROXY=1 only when every socket peer is the proxy.";

let proxyTrustWarned = false;

/** Empty when forwarded headers can apply. Otherwise the boot warning text. */
export function proxyTrustWarning(env = process.env) {
  if (envFlag("ROSTER_TRUST_PROXY", env)) return "";
  if (trustedEntries(env).length) return "";
  return PROXY_TRUST_WARNING;
}

/** Print the proxy-trust warning at most once. A thrown logger does not escape. */
export function warnProxyTrustOnce(env = process.env, log = console.warn) {
  if (proxyTrustWarned) return "";
  let message = "";
  try {
    message = proxyTrustWarning(env);
  } catch {
    return "";
  }
  if (!message) return "";
  proxyTrustWarned = true;
  try {
    log(message);
  } catch {
    /* a broken logger must not block boot */
  }
  return message;
}

export function resetProxyTrustWarning() {
  proxyTrustWarned = false;
}
