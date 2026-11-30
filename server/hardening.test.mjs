import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { chargeAuthRate, authGuardKind, authGuardLimits, clearAuthFailures, recordAuthFailure, resetAuthGuard } from "./auth-guard.mjs";
import { clientIp, proxyTrustWarning, resetProxyTrustWarning, warnProxyTrustOnce } from "./client-ip.mjs";
import { allowOrigin, corsHeaders } from "./cors.mjs";
import { bootCore } from "./test-helpers.mjs";

function req({ origin, host, remote, headers = {} }) {
  return {
    headers: { origin, host, ...headers },
    socket: { remoteAddress: remote },
  };
}

test("auth guard kind covers login, access, setup, and slack", () => {
  assert.equal(authGuardKind("POST", "/api/v1/auth/login"), "login");
  assert.equal(authGuardKind("GET", "/api/v1/access"), "access");
  assert.equal(authGuardKind("POST", "/api/v1/setup/first-user"), "setup");
  assert.equal(authGuardKind("POST", "/api/v1/slack/events"), "slack");
  assert.equal(authGuardKind("GET", "/api/v1/health"), "");
});

test("auth guard defaults stay at 30 requests and 8 failures", () => {
  const limits = authGuardLimits({});
  assert.equal(limits.max, 30);
  assert.equal(limits.lockAfter, 8);
  assert.equal(authGuardLimits({ ROSTER_AUTH_GUARD_RESET: "1" }).max, 30);
  assert.equal(authGuardLimits({ ROSTER_AUTH_GUARD_RESET: "1" }).lockAfter, 8);
});

test("rate limit and lockout share one bucket per IP", () => {
  resetAuthGuard();
  const env = {
    ROSTER_AUTH_RATE_MAX: "2",
    ROSTER_AUTH_RATE_WINDOW_MS: "60000",
    ROSTER_AUTH_LOCKOUT_AFTER: "100",
    ROSTER_AUTH_LOCKOUT_MS: "60000",
  };
  assert.equal(chargeAuthRate("client-a", 1_000, env), null);
  assert.equal(chargeAuthRate("client-a", 1_100, env), null);
  const blocked = chargeAuthRate("client-a", 1_200, env);
  assert.equal(blocked.reason, "rate");
  assert.equal(blocked.error, "too many requests");
  assert.equal(blocked.retryAfter >= 1, true);
  assert.equal(chargeAuthRate("client-b", 1_200, env), null);
  resetAuthGuard();

  const lockEnv = {
    ROSTER_AUTH_RATE_MAX: "100",
    ROSTER_AUTH_RATE_WINDOW_MS: "60000",
    ROSTER_AUTH_LOCKOUT_AFTER: "2",
    ROSTER_AUTH_LOCKOUT_MS: "15000",
  };
  assert.equal(chargeAuthRate("client-a", 5_000, lockEnv), null);
  recordAuthFailure("client-a", 5_000, lockEnv);
  recordAuthFailure("client-a", 5_100, lockEnv);
  const locked = chargeAuthRate("client-a", 5_200, lockEnv);
  assert.equal(locked.reason, "lockout");
  assert.equal(locked.retryAfter, 15);
  clearAuthFailures("client-a");
  assert.equal(chargeAuthRate("client-a", 5_300, lockEnv), null);
  resetAuthGuard();
});

test("client IP ignores forwarded headers unless the peer is trusted", () => {
  const headers = { "cf-connecting-ip": "203.0.113.50", "x-forwarded-for": "198.51.100.40, 198.51.100.41" };
  const peer = req({ remote: "198.51.100.8", headers });
  assert.equal(clientIp(peer, {}), "198.51.100.8");
  assert.equal(clientIp(peer, { ROSTER_TRUST_PROXY: "1" }), "203.0.113.50");
  assert.equal(
    clientIp(
      req({ remote: "::ffff:203.0.113.10", headers: { "x-forwarded-for": "203.0.113.40, 198.51.100.40" } }),
      { ROSTER_TRUSTED_PROXIES: "::ffff:203.0.113.10" },
    ),
    "198.51.100.40",
  );
  assert.equal(
    clientIp(
      req({ remote: "198.51.100.8", headers: { "cf-connecting-ip": "client-cf", "x-forwarded-for": "client-xff" } }),
      { ROSTER_TRUST_PROXY: "1" },
    ),
    "198.51.100.8",
  );
});

test("a listed proxy peer prefers CF-Connecting-IP and splits limiter buckets", () => {
  resetAuthGuard();
  const trust = { ROSTER_TRUSTED_PROXIES: "::ffff:198.51.100.20, 203.0.113.10" };
  const limits = {
    ROSTER_AUTH_RATE_MAX: "1",
    ROSTER_AUTH_RATE_WINDOW_MS: "60000",
    ROSTER_AUTH_LOCKOUT_AFTER: "100",
    ROSTER_AUTH_LOCKOUT_MS: "60000",
  };
  const viaProxy = (cf, xff = "198.51.100.50") =>
    clientIp(
      req({
        remote: "::ffff:203.0.113.10",
        headers: { "cf-connecting-ip": cf, "x-forwarded-for": xff },
      }),
      trust,
    );
  const first = viaProxy("203.0.113.50", "198.51.100.50, 203.0.113.10");
  const second = viaProxy("203.0.113.51", "198.51.100.51");
  assert.equal(first, "203.0.113.50");
  assert.equal(second, "203.0.113.51");
  assert.equal(chargeAuthRate(first, 10_000, limits), null);
  assert.equal(chargeAuthRate(first, 10_100, limits).reason, "rate");
  assert.equal(chargeAuthRate(second, 10_100, limits), null);

  const otherProxy = clientIp(
    req({
      remote: "198.51.100.20",
      headers: { "cf-connecting-ip": "203.0.113.60", "x-forwarded-for": "198.51.100.60" },
    }),
    trust,
  );
  assert.equal(otherProxy, "203.0.113.60");
  assert.equal(chargeAuthRate(otherProxy, 10_100, limits), null);

  const mappedList = clientIp(
    req({
      remote: "203.0.113.10",
      headers: { "cf-connecting-ip": "::ffff:203.0.113.70", "x-forwarded-for": "198.51.100.70" },
    }),
    { ROSTER_TRUSTED_PROXIES: "::ffff:203.0.113.10" },
  );
  assert.equal(mappedList, "203.0.113.70");

  const xffOnly = clientIp(
    req({
      remote: "::ffff:203.0.113.10",
      headers: { "x-forwarded-for": "203.0.113.99, 198.51.100.80, 203.0.113.10" },
    }),
    trust,
  );
  assert.equal(xffOnly, "198.51.100.80");
  resetAuthGuard();
});

test("X-Forwarded-For uses the rightmost untrusted hop, so a spoofed first entry still locks out", () => {
  resetAuthGuard();
  const trust = { ROSTER_TRUSTED_PROXIES: "203.0.113.10" };
  const limits = {
    ROSTER_AUTH_RATE_MAX: "100",
    ROSTER_AUTH_RATE_WINDOW_MS: "600000",
    ROSTER_AUTH_LOCKOUT_AFTER: "8",
    ROSTER_AUTH_LOCKOUT_MS: "900000",
  };
  const real = "198.51.100.20";
  for (let n = 1; n <= 8; n++) {
    const spoof = `203.0.113.${20 + n}`;
    const ip = clientIp(
      req({
        remote: "::ffff:203.0.113.10",
        headers: { "x-forwarded-for": `${spoof}, ${real}` },
      }),
      trust,
    );
    assert.equal(ip, real);
    recordAuthFailure(ip, 30_000 + n, limits);
  }
  assert.equal(chargeAuthRate(real, 40_000, limits).reason, "lockout");
  const other = clientIp(
    req({
      remote: "203.0.113.10",
      headers: { "x-forwarded-for": "203.0.113.99, 198.51.100.21, 203.0.113.10" },
    }),
    trust,
  );
  assert.equal(other, "198.51.100.21");
  assert.equal(chargeAuthRate(other, 40_000, limits), null);
  assert.equal(
    clientIp(
      req({
        remote: "203.0.113.10",
        headers: { "x-forwarded-for": "203.0.113.2, 203.0.113.3" },
      }),
      { ROSTER_TRUSTED_PROXIES: "203.0.113.0/24" },
    ),
    "203.0.113.2",
  );
  resetAuthGuard();
});

test("invalid forwarded header values are ignored", () => {
  const trust = { ROSTER_TRUSTED_PROXIES: "203.0.113.10" };
  assert.equal(
    clientIp(
      req({
        remote: "203.0.113.10",
        headers: { "cf-connecting-ip": "not-an-ip", "x-forwarded-for": "also-bad, 198.51.100.20" },
      }),
      trust,
    ),
    "198.51.100.20",
  );
  assert.equal(
    clientIp(
      req({
        remote: "::ffff:203.0.113.10",
        headers: { "cf-connecting-ip": "999.1.1.1", "x-forwarded-for": "203.0.113.10/24, nope" },
      }),
      trust,
    ),
    "203.0.113.10",
  );
  assert.equal(
    clientIp(
      req({
        remote: "203.0.113.10",
        headers: { "cf-connecting-ip": "::ffff:198.51.100.30", "x-forwarded-for": "203.0.113.77" },
      }),
      trust,
    ),
    "198.51.100.30",
  );
});

test("ROSTER_TRUSTED_PROXIES matches exact addresses and CIDR ranges", () => {
  const trust = { ROSTER_TRUSTED_PROXIES: "203.0.113.0/24, 10.0.0.0/8, 2001:db8::/32, 198.51.100.20" };
  assert.equal(
    clientIp(
      req({
        remote: "::ffff:203.0.113.50",
        headers: { "x-forwarded-for": "198.51.100.9, 198.51.100.8" },
      }),
      trust,
    ),
    "198.51.100.8",
  );
  assert.equal(
    clientIp(
      req({
        remote: "10.1.2.3",
        headers: { "cf-connecting-ip": "198.51.100.40", "x-forwarded-for": "203.0.113.40" },
      }),
      trust,
    ),
    "198.51.100.40",
  );
  assert.equal(
    clientIp(
      req({
        remote: "2001:0db8:0000::10",
        headers: { "x-forwarded-for": "2001:db9::5" },
      }),
      trust,
    ),
    "2001:db9::5",
  );
  assert.equal(
    clientIp(
      req({
        remote: "198.51.100.20",
        headers: { "cf-connecting-ip": "2001:0DB8:0000:0000:0000:0000:0000:0001" },
      }),
      trust,
    ),
    "2001:db8::1",
  );
  assert.equal(
    clientIp(
      req({
        remote: "198.51.100.8",
        headers: { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.8, 198.51.100.7" },
      }),
      trust,
    ),
    "198.51.100.8",
  );
  assert.equal(
    clientIp(
      req({
        remote: "2001:db9::10",
        headers: { "x-forwarded-for": "198.51.100.7" },
      }),
      trust,
    ),
    "2001:db9::10",
  );
});

test("an untrusted peer cannot spoof forwarded headers into another limiter bucket", () => {
  resetAuthGuard();
  const trust = { ROSTER_TRUSTED_PROXIES: "203.0.113.10" };
  const limits = {
    ROSTER_AUTH_RATE_MAX: "1",
    ROSTER_AUTH_RATE_WINDOW_MS: "60000",
    ROSTER_AUTH_LOCKOUT_AFTER: "100",
    ROSTER_AUTH_LOCKOUT_MS: "60000",
  };
  const spoof = (cf) =>
    clientIp(
      req({
        remote: "::ffff:198.51.100.8",
        headers: { "cf-connecting-ip": cf, "x-forwarded-for": "203.0.113.50" },
      }),
      trust,
    );
  assert.equal(spoof("203.0.113.50"), "198.51.100.8");
  assert.equal(spoof("203.0.113.51"), "198.51.100.8");
  assert.equal(clientIp(req({ remote: "198.51.100.8", headers: { "cf-connecting-ip": "203.0.113.50" } }), {}), "198.51.100.8");
  assert.equal(chargeAuthRate("198.51.100.8", 20_000, limits), null);
  assert.equal(chargeAuthRate(spoof("203.0.113.99"), 20_100, limits).reason, "rate");
  assert.equal(chargeAuthRate("203.0.113.50", 20_100, limits), null);
  resetAuthGuard();
});

test("unset proxy trust warns once and does not block when the logger throws", () => {
  resetProxyTrustWarning();
  const logs = [];
  const message = warnProxyTrustOnce({}, (line) => logs.push(line));
  assert.match(message, /reverse proxy/i);
  assert.match(message, /global/i);
  assert.match(message, /ROSTER_TRUSTED_PROXIES/);
  assert.match(message, /ROSTER_TRUST_PROXY/);
  assert.equal(logs.length, 1);
  assert.equal(warnProxyTrustOnce({}, (line) => logs.push(line)), "");
  assert.equal(logs.length, 1);

  resetProxyTrustWarning();
  assert.equal(proxyTrustWarning({ ROSTER_TRUSTED_PROXIES: "203.0.113.10, 198.51.100.20" }), "");
  assert.equal(proxyTrustWarning({ ROSTER_TRUSTED_PROXIES: "203.0.113.0/24, 2001:db8::/32" }), "");
  assert.match(proxyTrustWarning({ ROSTER_TRUSTED_PROXIES: "not-a-proxy, 203.0.113.0/99" }), /global/i);
  assert.equal(proxyTrustWarning({ ROSTER_TRUST_PROXY: "1" }), "");
  assert.equal(proxyTrustWarning({ ROSTER_TRUST_PROXY: "true" }), "");
  assert.match(proxyTrustWarning({}), /global/i);
  assert.match(proxyTrustWarning({ ROSTER_TRUST_PROXY: "0", ROSTER_TRUSTED_PROXIES: " , " }), /global/i);
  assert.doesNotThrow(() =>
    warnProxyTrustOnce({}, () => {
      throw new Error("logger down");
    }),
  );
  resetProxyTrustWarning();
});

test("compose files pass proxy trust env through with empty defaults", () => {
  for (const name of ["docker-compose.yml", "docker-compose.dokploy.yml"]) {
    const text = readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
    const proxy = text.match(/ROSTER_TRUST_PROXY:\s*\$\{ROSTER_TRUST_PROXY:-\}/g) || [];
    const peers = text.match(/ROSTER_TRUSTED_PROXIES:\s*\$\{ROSTER_TRUSTED_PROXIES:-\}/g) || [];
    assert.equal(proxy.length, 1, name);
    assert.equal(peers.length, 1, name);
  }
});

test("CORS allowlist defaults to same-origin and never reflects a wildcard", () => {
  const same = req({ origin: "https://app.example", host: "app.example" });
  assert.equal(allowOrigin(same, {}), "https://app.example");
  assert.equal(allowOrigin(req({ origin: "https://evil.example", host: "app.example" }), {}), "");
  assert.equal(allowOrigin(req({ host: "app.example" }), {}), "");
  const listed = { ROSTER_CORS_ORIGINS: "https://app.example, https://admin.example" };
  assert.equal(allowOrigin(req({ origin: "https://admin.example", host: "api.example" }), listed), "https://admin.example");
  assert.equal(allowOrigin(req({ origin: "https://app.example.evil", host: "api.example" }), listed), "");
  const headers = corsHeaders(req({ origin: "*", host: "app.example" }), { "access-control-allow-origin": "*" }, {});
  assert.equal(headers["access-control-allow-origin"], undefined);
});

test("live auth limiter ignores spoofed forwarded headers from an untrusted peer", async () => {
  const core = await bootCore({
    ROSTER_AUTH_RATE_MAX: "2",
    ROSTER_AUTH_LOCKOUT_AFTER: "100",
    ROSTER_TRUST_PROXY: "",
    ROSTER_TRUSTED_PROXIES: "",
    NODE_ENV: "production",
    ENVIRONMENT: "production",
  });
  const login = (cf) =>
    fetch(`${core.base}/api/v1/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": cf,
        "x-forwarded-for": cf,
      },
      body: JSON.stringify({ email: "nobody@example.com", password: "not-the-password" }),
    });
  try {
    assert.equal((await login("203.0.113.50")).status, 401);
    assert.equal((await login("203.0.113.51")).status, 401);
    assert.equal((await login("198.51.100.50")).status, 429);
  } finally {
    await core.stop();
  }
});

test("live auth limiter keys on CF-Connecting-IP when proxy trust is on", async () => {
  // The harness client is the only socket peer, so the blanket flag stands in for a listed proxy.
  // ROSTER_TRUSTED_PROXIES, including comma lists and ::ffff: peers, is covered above.
  const core = await bootCore({
    ROSTER_AUTH_RATE_MAX: "1",
    ROSTER_AUTH_LOCKOUT_AFTER: "100",
    ROSTER_TRUST_PROXY: "1",
    NODE_ENV: "production",
    ENVIRONMENT: "production",
  });
  const login = (cf, xff) =>
    fetch(`${core.base}/api/v1/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": cf,
        "x-forwarded-for": xff,
      },
      body: JSON.stringify({ email: "nobody@example.com", password: "not-the-password" }),
    });
  try {
    assert.equal((await login("203.0.113.50", "198.51.100.50")).status, 401);
    assert.equal((await login("203.0.113.50", "198.51.100.51")).status, 429);
    assert.equal((await login("203.0.113.51", "198.51.100.50")).status, 401);
  } finally {
    await core.stop();
  }
});

test("login lockout returns 429 with Retry-After and CORS stays on the allowlist", async () => {
  const core = await bootCore({
    ROSTER_AUTH_RATE_MAX: "100",
    ROSTER_AUTH_LOCKOUT_AFTER: "2",
    ROSTER_AUTH_LOCKOUT_MS: "60000",
    ROSTER_CORS_ORIGINS: "https://app.example",
    NODE_ENV: "production",
    ENVIRONMENT: "production",
  });
  try {
    const login = () =>
      fetch(`${core.base}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example" },
        body: JSON.stringify({ email: "nobody@example.com", password: "not-the-password" }),
      });
    const first = await login();
    assert.equal(first.status, 401);
    assert.equal(first.headers.get("access-control-allow-origin"), "https://app.example");
    const second = await login();
    assert.equal(second.status, 401);
    const third = await login();
    assert.equal(third.status, 429);
    assert.equal(Number(third.headers.get("retry-after")) >= 1, true);
    assert.equal((await third.json()).error, "too many failed attempts");
    const evil = await fetch(`${core.base}/api/v1/health`, { headers: { origin: "https://evil.example" } });
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
    const trace = await fetch(`${core.base}/api/v1/debug/trace`);
    assert.equal(trace.status, 404);
  } finally {
    await core.stop();
  }
});

test("auth guard reset is off in production and clears a local test process", async () => {
  const login = (base) =>
    fetch(`${base}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.com", password: "not-the-password" }),
    });
  const prod = await bootCore({
    ROSTER_AUTH_RATE_MAX: "2",
    ROSTER_AUTH_LOCKOUT_AFTER: "100",
    ROSTER_AUTH_GUARD_RESET: "1",
    NODE_ENV: "production",
    ENVIRONMENT: "production",
  });
  try {
    const hidden = await fetch(`${prod.base}/api/v1/debug/auth-guard/reset`, { method: "POST" });
    assert.equal(hidden.status, 404);
    assert.equal((await login(prod.base)).status, 401);
    assert.equal((await login(prod.base)).status, 401);
    assert.equal((await login(prod.base)).status, 429);
    const again = await fetch(`${prod.base}/api/v1/debug/auth-guard/reset`, { method: "POST" });
    assert.equal(again.status, 404);
    assert.equal((await login(prod.base)).status, 429);
  } finally {
    await prod.stop();
  }

  const local = await bootCore({
    ROSTER_AUTH_RATE_MAX: "2",
    ROSTER_AUTH_LOCKOUT_AFTER: "100",
    ROSTER_AUTH_GUARD_RESET: "1",
    NODE_ENV: "local",
    ENVIRONMENT: "local",
  });
  try {
    assert.equal((await login(local.base)).status, 401);
    assert.equal((await login(local.base)).status, 401);
    assert.equal((await login(local.base)).status, 429);
    const reset = await fetch(`${local.base}/api/v1/debug/auth-guard/reset`, {
      method: "POST",
      headers: { "x-roster-test-reset": "1" },
    });
    assert.equal(reset.status, 200);
    assert.equal((await reset.json()).ok, true);
    assert.equal((await login(local.base)).status, 401);
  } finally {
    await local.stop();
  }

  const closed = await bootCore({
    ROSTER_AUTH_GUARD_RESET: "",
    NODE_ENV: "local",
    ENVIRONMENT: "local",
  });
  try {
    const reset = await fetch(`${closed.base}/api/v1/debug/auth-guard/reset`, { method: "POST" });
    assert.equal(reset.status, 404);
  } finally {
    await closed.stop();
  }
});

test("auth guard reset refuses a production name on either side and a missing test header", async () => {
  const login = (base) =>
    fetch(`${base}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.com", password: "not-the-password" }),
    });
  const reset = (base, headers) =>
    fetch(`${base}/api/v1/debug/auth-guard/reset`, { method: "POST", headers });
  const mixed = await bootCore({
    ROSTER_AUTH_RATE_MAX: "2",
    ROSTER_AUTH_LOCKOUT_AFTER: "100",
    ROSTER_AUTH_GUARD_RESET: "1",
    NODE_ENV: "production",
    ENVIRONMENT: "development",
  });
  try {
    assert.equal((await login(mixed.base)).status, 401);
    assert.equal((await login(mixed.base)).status, 401);
    assert.equal((await login(mixed.base)).status, 429);
    assert.equal((await reset(mixed.base, { "x-roster-test-reset": "1" })).status, 404);
    assert.equal((await login(mixed.base)).status, 429);
  } finally {
    await mixed.stop();
  }

  const local = await bootCore({
    ROSTER_AUTH_RATE_MAX: "2",
    ROSTER_AUTH_LOCKOUT_AFTER: "100",
    ROSTER_AUTH_GUARD_RESET: "1",
    NODE_ENV: "local",
    ENVIRONMENT: "local",
  });
  try {
    assert.equal((await login(local.base)).status, 401);
    assert.equal((await login(local.base)).status, 401);
    assert.equal((await login(local.base)).status, 429);
    assert.equal((await reset(local.base)).status, 404);
    assert.equal((await login(local.base)).status, 429);
    assert.equal((await reset(local.base, { "x-roster-test-reset": "1" })).status, 200);
    assert.equal((await login(local.base)).status, 401);
  } finally {
    await local.stop();
  }
});

test("debug trace is served when the environment is dev", async () => {
  const core = await bootCore({
    ROSTER_SKIP_ONBOARDING: "1",
    ENVIRONMENT: "local",
    NODE_ENV: "dev",
    ROSTER_HARNESS_AUTOSTART: "0",
  });
  try {
    const trace = await fetch(`${core.base}/api/v1/debug/trace`);
    assert.equal(trace.status, 200);
    const body = await trace.json();
    assert.ok(Array.isArray(body.events));
    const setup = await fetch(`${core.base}/api/v1/setup/status`);
    assert.equal(setup.status, 200);
  } finally {
    await core.stop();
  }
});
