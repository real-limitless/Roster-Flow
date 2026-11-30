/** Client address for limits and audit logs. Forwarded headers count only from a trusted proxy. */

function envFlag(name, env) {
  const v = String(env?.[name] || "").trim();
  return v === "1" || /^true$/i.test(v);
}

export function normalizeIp(value) {
  let v = String(value || "").trim();
  if (v.startsWith("::ffff:")) v = v.slice("::ffff:".length);
  if (!v || v.length > 80 || /[\s,]/.test(v)) return "";
  return v;
}

function header(req, name) {
  const raw = req?.headers?.[name];
  if (Array.isArray(raw)) return String(raw[0] || "");
  return String(raw || "");
}

function trustedProxyList(env) {
  return String(env?.ROSTER_TRUSTED_PROXIES || "")
    .split(",")
    .map((item) => normalizeIp(item))
    .filter(Boolean);
}

function trusted(remote, env) {
  if (envFlag("ROSTER_TRUST_PROXY", env)) return true;
  return trustedProxyList(env).includes(remote);
}

function firstForwarded(req) {
  const cf = normalizeIp(header(req, "cf-connecting-ip").split(",")[0]);
  if (cf) return cf;
  return normalizeIp(header(req, "x-forwarded-for").split(",")[0]);
}

/** Real client IP. CF-Connecting-IP and X-Forwarded-For are used only when the peer is trusted. */
export function clientIp(req, env = process.env) {
  const remote = normalizeIp(req?.socket?.remoteAddress || "");
  if (trusted(remote, env)) {
    const forwarded = firstForwarded(req);
    if (forwarded) return forwarded;
  }
  return remote || "unknown";
}

const PROXY_TRUST_WARNING =
  "ROSTER_TRUSTED_PROXIES and ROSTER_TRUST_PROXY are unset. Behind a reverse proxy the auth limiter is one global bucket. Set ROSTER_TRUSTED_PROXIES to the proxy address, or set ROSTER_TRUST_PROXY=1 only when every socket peer is the proxy.";

let proxyTrustWarned = false;

/** Empty when forwarded headers can apply. Otherwise the boot warning text. */
export function proxyTrustWarning(env = process.env) {
  if (envFlag("ROSTER_TRUST_PROXY", env)) return "";
  if (trustedProxyList(env).length) return "";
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
