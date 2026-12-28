# Installation

This file lives on the **product** tree. If you can see `package.json`, `src/`, `server/`, and `docker-compose.yml`, you already have it — do not assume you must pass `-b DEVELOPMENT`.

## Clone (works if GitHub default is CORE *or* DEVELOPMENT)

GitHub’s **default branch should be `DEVELOPMENT`**. That is a repo-admin click (Settings → General → Default branch). This PR cannot flip it.

```bash
git clone https://github.com/real-limitless/roster-flow.git
cd roster-flow
```

Then:

| What you see | What to do |
|---|---|
| `package.json` + `docker-compose.yml` | You are on the product tree. Continue below. |
| Markdown only (`BRANCHES.md`, `site/`, no `src/`) | You landed on `CORE`. Run `git checkout DEVELOPMENT`. |

`git clone -b DEVELOPMENT …` still works either way. Do not write docs that treat `CORE` as a permanent GitHub default.

`CORE` stays the methodology branch. Do not delete it.

## Run (supported)

```bash
cp -n .env.example .env
docker compose up --build
```

Compose exposes these on the compose network only. It does not publish them on the host. Reach Roster through the proxy, or from another container at `http://roster-flow:8790`.

| Process | Port | Role |
|---|---|---|
| Product (UI + `/api`) | **5175** (`ROSTER_WEB_PORT`) | Marketing, `/setup`, `/app` |
| CORE API | **8790** (`ROSTER_API_PORT`) | `/api/v1/health`, next to mcp-flow’s 8787 |

mcp-flow uses **8787**. Roster CORE listens on **8790** inside and outside the container. The product UI port stays **5175**.

## Wiki-Flow

Optional. Set `WIKIFLOW_URL` and `WIKIFLOW_TOKEN` in `.env` (both empty in `.env.example`). `WIKIFLOW_URL` is the wiki-flow base URL (`http://wiki-flow:8788` on a compose network, `http://127.0.0.1:8788` on the host). `WIKIFLOW_TOKEN` is sent as `Authorization: Bearer` and is never logged. An empty URL leaves wiki-flow off. A URL without a token logs one warning and CORE keeps running. `WIKIFLOW_API` is a deprecated alias for `WIKIFLOW_URL`.

## Reverse proxy

Login lockout and the auth rate limit share one bucket per client IP (8 failures for 15 minutes, 30 requests for 10 minutes). CORE keys that bucket on the socket peer unless proxy trust is set. Behind a reverse proxy or CDN the peer is the proxy, so the bucket is global: one client's failures lock every login, and the rate limit covers login, access, setup, and Slack for everyone.

Set `ROSTER_TRUSTED_PROXIES` to the reverse proxy's address, or to the network it comes from. Exact addresses and CIDR ranges both work, IPv4 and IPv6, comma-separated. Examples: `203.0.113.10`, `203.0.113.0/24`, `198.51.100.0/24`, `10.0.0.0/8`. An IPv4-mapped peer (`::ffff:203.0.113.10`) matches the listed IPv4 address or CIDR. When a CDN sits in front of a reverse proxy, list the reverse proxy's address or its network CIDR. Prefer that over `ROSTER_TRUST_PROXY=1`.

Set `ROSTER_TRUST_PROXY=1` only when every socket peer is the proxy. That flag trusts forwarded headers from any peer. A client that can connect directly can then pick its own bucket.

From a trusted peer, CORE reads `CF-Connecting-IP` first. That header is safe only when the origin accepts traffic solely through Cloudflare, or the proxy overwrites or strips `CF-Connecting-IP`. Otherwise do not rely on it: a client can set it and choose a limiter bucket. `X-Forwarded-For` is read from the right. Hops that are themselves in `ROSTER_TRUSTED_PROXIES` are skipped, and the first untrusted hop is the client. If every hop is trusted, CORE uses the leftmost. Values that are not an IPv4 or IPv6 address are ignored. If no usable header remains, the key is the socket peer.

`docker-compose.yml` and `docker-compose.dokploy.yml` pass both names through from the shell or `.env`. Empty means unset. Put the value in `.env` or the platform environment, not in the compose file. If neither variable is set, CORE prints one warning at boot and still starts. The limiter keeps using the socket peer. If trust is on and neither header is present, the key stays the proxy peer and the bucket stays global.

## Contributor path (host Node)

```bash
npm install
npm run standup
```

Full agent path: [docs/STANDUP.md](docs/STANDUP.md).
