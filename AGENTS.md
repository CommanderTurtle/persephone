# Repository agent instructions

This file applies to the entire repository unless a more specific `AGENTS.md` exists below a
subdirectory.

## Product boundary

Persephone is a local-first gateway for Oh My Pi (OMP): a messaging connector layer plus a browser
directory of the collaboration sessions a running `omp` publishes.

- `apps/persephone` — the messaging CLI: Discord, Slack, Teams, Signal and BlueBubbles connectors,
  a public Discord personality, a GitHub Discussions bot and RoboOMP. Each profile runs under its
  own name, credentials and permissions. `bun run persephone` is the entrypoint.
- `apps/gateway` — the loopback daemon and CLI that discover sessions and broker View or Control
  capabilities.
- `apps/web` — the **OMP Sessions** PWA that lists sessions and launches OMP's collaboration client.
- `packages/collab-client` — the pinned `collab-web` browser client with Persephone's transcript
  tools, and `packages/protocol` — the shared wire types.

The PWA lists sessions and launches OMP's own client; it does not render or mutate transcripts
itself. Do not add terminal injection, terminal or PTY scraping, QR decoding, clipboard monitoring,
process-memory inspection, or saved-session-file scraping. Credits for everything bundled, vendored
and served are in `docs/dependencies.md`.

## Sources of truth

Read the documents governing the subsystem before changing it:

- architecture or trust boundaries: `docs/DECISIONS.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`;
- IPC or HTTP contracts: `docs/PROTOCOL.md`;
- OMP integration: `docs/OMP_INTEGRATION.md`;
- operator behaviour: `docs/USAGE.md`, `docs/OPERATIONS.md`;
- messaging profiles: `apps/persephone/README.md` and its `DESKTOP.md`, `DISCUSSIONS.md`,
  `PRIVATE.md`, `ROBO.md`, `TEAMS.md` guides.

## Product names

- Project and repository: **Persephone**
- Messaging CLI: `persephone` (`bun run persephone`)
- Management CLI: `omp-gateway`
- Daemon: `omp-gatewayd`
- Service identifier: `omp-session-gateway`
- PWA name: **OMP Sessions**
- Default example tailnet tag: `tag:omp-session-gateway`

## Architecture and security invariants

### Network and IPC

- Production HTTP listeners bind only to `127.0.0.1` and optionally `::1`.
- Tailscale Serve over tailnet HTTPS is the supported remote path. Do not configure or document
  Tailscale Funnel as a normal path.
- Trust Tailscale identity headers only on the loopback backend behind Serve. Production rejects
  missing identity and compares normalized `Tailscale-User-Login` against an exact allowlist.
- Development auth may allow loopback clients without Tailscale, but must reject non-loopback
  sources.
- The gateway requires stock mainline OMP `>= 18.1.20` (`apps/gateway/src/doctor.ts`); the
  messaging connector requires `19.6.1+` (`apps/persephone/src/launch.ts`).
- The gateway only reads OMP's private discovery directory and queries each host's published
  endpoint. Never write, rename, or unlink discovery files or sockets; never derive the endpoint
  from a filename.
- Per-host discovery tokens authorize queries to OMP; the gateway's private readiness token proves
  managed loopback readiness to its CLI and is never an OMP credential.
- The registry is metadata-only and memory-only. A daemon restart begins empty; polling
  repopulates it. Keep metadata records structurally separate from transient launch responses.

### Capabilities

View and Control links are bearer secrets. They may exist only in:

- the live OMP process;
- authenticated per-host query and launch request memory;
- one no-store launch response; and
- volatile collaboration-client JavaScript memory.

They must never enter files, databases, ordinary logs, diagnostics, tracing, metrics, crash
reports, URLs, redirect locations, cookies, browser storage, service-worker caches, analytics,
third-party assets, screenshots, recordings, issue fixtures, or CI artifacts. JavaScript strings
cannot be reliably zeroized; minimize their lifetime and references instead of claiming zeroization.

Session-list and SSE responses contain metadata only. Fetch a capability only after an explicit
View or Control action. Launch requests include the expected generation; stale cards fail rather
than receiving a newer capability. Transfer capabilities to the same-origin pinned client in
memory. The gateway fetches each capability from OMP at launch time and never stores or caches it,
even in the registry. Gateway log fields are numeric or boolean only; never log strings from host
queries or metadata.

### HTTP and browser

- Validate exact `Origin` on state-changing requests and evaluate `Sec-Fetch-Site` defensively
  (`requestHasValidMutationContext` for same-origin routes; `requestHasTrustedDashboardContext` for
  cross-origin launches and creations from `http.trustedDashboardOrigins`).
- Do not use wildcard CORS or `Access-Control-Allow-Credentials`. Cross-origin admission is bounded
  to at most 8 `http.trustedDashboardOrigins` and exposed only on `GET /api/v1/sessions`,
  `POST /api/v1/sessions/:instanceId/launch`, `GET /api/v1/session-creation-options`,
  `POST /api/v1/session-creations`, `GET /api/v1/session-creations/:operationId` (exact lowercase
  UUIDv4), the fleet grant routes `POST /api/v1/notification-grants`,
  `POST /api/v1/notification-grants/:grantId/renew` and
  `POST /api/v1/notification-grants/:grantId/revoke` (only from an origin also listed in
  `notifications.coordinators`), and their `OPTIONS` preflights. `/api/v1/events`, `/api/v1/push/*`,
  `/api/v1/notification-feed`, `/api/v1/client-config`, `/api/v1/health`, and static assets are
  never exposed cross-origin.
- Keep `SourceKey` (`id + "\0" + origin`) strictly as a dashboard-side in-memory discriminator;
  never concatenate it into an OMP `instanceId` or send it on the wire. Device-local triage storage
  (`omp.sessions.held-asks.v2`, `omp.sessions.dismissed.v2`) records `sourceId` and `sourceOrigin`
  without labels or capabilities. Web Push, VAPID keys, and app badges belong to the gateway serving
  the PWA.
- API, creation, and launch responses are `no-store`.
- Set strict CSP (`connect-src` extended on document HTML only with `fleet.targets[].origin`),
  `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, frame protections, and a narrow
  Permissions Policy (`microphone=()` by default and on all non-document responses;
  `microphone=(self)` on document HTML only when `speech.browserRecognition` is `true`).
- `speech.browserRecognition` defaults to `false`. When enabled, the in-page Web Speech control
  mounts only in writable **Control**, and **Use text** only populates the composer draft — it
  never submits.
- The service worker caches only immutable application-shell assets and bypasses cross-origin,
  navigation, non-GET, `/api/`, and collaboration-client bootstrap traffic.
- Keep runtime assets first-party; do not add analytics, remote fonts, third-party scripts, or CDNs.

## OMP integration invariants

Manual collaboration commands and automatic startup share one collaboration controller; never
duplicate `CollabHost` ownership or import unstable private APIs from an external plugin.

The supported settings contract is:

```jsonc
{
  "collab": {
    "autoStart": "off" // "off" | "view" | "control"
  }
}
```

- `off` preserves normal OMP behavior.
- Start only after interactive context and session initialization complete.
- Register only after the collaboration host connects successfully.
- Revoke generation N before publishing N+1 whenever the active host or session changes.
- Stop, shutdown, and fatal host failure unregister immediately.
- OMP publication is independent of gateway availability; OMP does not connect to the gateway.
- Preserve `/collab`, `/collab view`, `/collab status`, `/collab stop`, `/join`, and `/leave`
  behavior.
- Tern stays an execution environment for stock OMP: session identity remains OMP's `instanceId`
  and `generation` from OMP-native discovery. No Tern discovery adapter, pane scraping, focus,
  attachment, or keystrokes; only opt-in new-tab creation and inspect-metadata adoption on the
  execution host.
- Creation uses administrator-authored argv arrays and an explicit complete CLI environment, never
  browser-selected executables, paths, argv, env, or task text. Persist private capability-free
  intent before spawning; uncertainty never permits automatic re-spawn.

## Reliability and bounds

- `registry.heartbeatSeconds` is the discovery poll interval (default 10 seconds); TTL defaults to
  35 seconds and must exceed twice the interval. Both remain bounded configuration values.
- Expiry uses daemon receipt time from a monotonic clock.
- Only `ENOENT`/`ECONNREFUSED` proves a queried host dead. Timeouts, permission/resource errors, and
  wire errors retain its card until TTL expiry; absence from discovery removes it.
- Poll rounds coalesce, and launches revalidate generation, access, and any attention request
  identity.
- Bound host entries, records, query and body sizes, SSE queues, titles, and paths.
- Keep the current OMP relay for the supported path. A self-hosted or proxied relay remains
  unsupported until separately threat-modeled.

## Change discipline

- Fix the source behavior; do not suppress failures or special-case fixtures.
- Add or update tests for every behavior change, including failure modes and secret non-persistence.
- Use distinctive synthetic secrets and keep the capability and identifier leak scans green.
- Exercise the real changed surface before declaring it working.
- Update architecture, protocol, operations, security, and integration notes when their contracts
  change. Record accepted architecture changes in `docs/DECISIONS.md`.
- Document user-visible behavior in the page that owns it: `README.md`, the `docs/` page for that
  surface, or the app's own doc under `apps/persephone/` and its `docs/`.
- Keep generated assets and unrelated refactors out of integration changes.
- Use Conventional Commits subjects: `type(scope): lowercase imperative description` or
  `type: lowercase imperative description`.
