# Native RoboOMP profiles

Use `kind: "robomp"` for upstream RoboOMP issue triage, worktrees, fixes, PRs,
and follow-ups. This is a write-capable coding agent. It is separate from the
GitHub Discussions connector. Enabling it authorizes the execution of repository
code and GitHub writes, including issue closure, branch pushes and PR creation.
No read-only mode is implied by disabling reviews or automatic question closure.

[@roboomp](https://github.com/roboomp) is the account on Oh My Pi. Use your
own bot login. The worker, not Persephone, runs OMP RPC, assigns per-issue
worktrees, resumes sessions and [routes GitHub events](https://github.com/can1357/oh-my-pi/blob/5aef6af1a0f7756e1fbd98d9a6df8da257bdbc9a/python/robomp/src/github_events.py).

## Prerequisites

- A trusted local Docker daemon for Linux containers, Docker CLI and Compose v2
  on the system path. Use a dedicated host for workloads that run repository
  code. The launcher does not forward remote Docker contexts or credentials.
- A trusted local RoboOMP image. The host `omp` command alone does not contain
  the Python orchestrator, proxy or slot users. The upstream image uses its
  bundled stock `omp` at `PI_ROOT=/pi`; it does not use the top-level `omp`
  override for chat profiles. Persephone never installs, patches or upgrades
  OMP, mounts its host checkout or changes your home settings.
- A separate, non-secret OMP `models.yml` for this worker. Route to a model
  gateway the container can reach (the `llm-gateway.internal` alias resolves to
  Docker's host gateway). The file is mounted read-only, **but is readable by
  repository code**. Do not use a personal credential file or put a PAT, API
  key, or webhook secret here. Use a restricted gateway with appropriate quotas.
  Supply an absolute canonical path outside the private state root, not a
  symlink. The file must be nonempty and at most 1 MiB.

To provision your own image separately, from a clean trusted upstream
[Oh My Pi checkout](https://github.com/can1357/oh-my-pi) matching the OMP
version you want to run, use the two upstream Dockerfiles:

```sh
docker build -t oh-my-pi/pi:dev .
docker build -f Dockerfile.robomp -t robomp:dev .
```

Keep secrets out of the build context. These are operator steps, not commands
run by Persephone. The adapter targets the
[upstream RoboOMP layout](https://github.com/can1357/oh-my-pi/tree/21e16456d8682cc08521a0eff73fc6e2cb1ad1f3/python/robomp).
Check the image and its provenance before granting it access to your repository.

## Configure one profile per repository

Example configuration (replace paths and identifiers):

```json
{
  "root": "/srv/persephone/state",
  "profiles": [
    {
      "id": "widgets",
      "kind": "robomp",
      "options": {
        "repo": "example/widgets",
        "botLogin": "example-helper",
        "gitAuthorEmail": "example-helper@example.org",
        "port": 6543,
        "model": "gateway/coding",
        "modelsFile": "/srv/persephone/models/widgets.yml",
        "githubTokenEnv": "WIDGETS_GITHUB_PAT",
        "webhookSecretEnv": "WIDGETS_WEBHOOK_SECRET",
        "proxyHmacEnv": "WIDGETS_PROXY_HMAC",
        "allowGithubWrites": true,
        "allowCodeExecution": true
      }
    }
  ]
}
```

Add further entries with unique IDs, unused ports (1024–65535) and independent
webhook secrets and HMAC keys. Each state-root/profile/repository combination gets a separate
Compose project, networks and persistent Docker volume. There is no profile
count setting. Use an owner-private state directory (0700 on Unix; restrict
the inherited Windows ACL to your account). The state directory contains only
the generated RoboOMP deployment template and lifecycle metadata for this
adapter. The volume contains its queue, logs, workspaces, caches and sessions.

### A second repository with PR reviews

In YAML, append a second entry to `profiles:`. Both repositories may use the
same GitHub bot. Prefer a separate PAT per repository: sharing a PAT gives
both proxies its full repository scope. A shared PAT is accepted only for
the same login. Secret references are checked offline; `doctor` and `serve`
also check actual values across the selected profiles.

```yaml
- id: docs
  kind: robomp
  options:
    repo: example/docs
    botLogin: example-helper
    gitAuthorEmail: example-helper@example.org
    port: 6544
    model: [gateway/coding, gateway/reasoning]
    modelsFile: /srv/persephone/models/docs.yml
    githubTokenEnv: DOCS_GITHUB_PAT
    webhookSecretEnv: DOCS_WEBHOOK_SECRET
    proxyHmacEnv: DOCS_PROXY_HMAC
    allowGithubWrites: true
    allowCodeExecution: true
    prReview: true
    prReviewSkipBots: [example-mirror]
    rateLimitDefault: 2
    taskTimeoutSeconds: 900
```

- **Review incoming PRs**: `prReview: true` handles opened, reopened and
  ready-for-review PRs. Drafts, bots, the bot's own PRs and authors in
  `prReviewSkipBots` are skipped. Pushes and comments on incoming PRs do
  **not** request another review. To run reviews without issue triage, subscribe
  only to **Pull requests**. Webhook selection does not restrict PAT permissions.
- **Follow up on bot-authored PRs**: enable issue comments and PR review
  comments to resume work. A submitted review alone (`pull_request_review`)
  isn't a task trigger. These events are independent of `prReview`.
  `reviewerBots: ["example-reviewer[bot]"]` trusts directives from that exact
  account without a mention. Use the suffix for GitHub Apps; a bare name can
  also trust a matching human login. No reviewer is trusted by default. These
  directives alone don't authorize implementation. Never list the worker itself.
- **Maintainers**: `maintainers: [alice]` adds trusted logins that can
  authorize implementation by mentioning your bot. Trusted GitHub associations
  still apply; only owners and explicit maintainers authorize implementation.
  A trusted directive can select from `model` (one ID, a comma-separated pool
  or up to 32 IDs) with [upstream pragmas](https://github.com/can1357/oh-my-pi/blob/5aef6af1a0f7756e1fbd98d9a6df8da257bdbc9a/python/robomp/src/pragmas.py).
  For example, on an issue:

  ```text
  @example-helper
  /model reasoning
  /thinking high
  Check the failing test and fix the regression.
  ```

### Optional worker settings

Persephone uses `botLogin` as the commit author unless `gitAuthorName` is set.
It defaults to `image: robomp:dev` (use a trusted local tag or digest),
`maxConcurrency: 1` (1–32), `thinking: high` (also `off`, `low`, `medium`,
`xhigh`, `max`), and **both** `prReview` and `questionAutoclose` off. The latter
two are opt-in here even though upstream enables them. Release sentinel stays
off. Do not subscribe to workflow events; enforce branch and tag protection at GitHub.

These controls live in `options`. If omitted they aren't sent; defaults below
are from [the reviewed upstream settings](https://github.com/can1357/oh-my-pi/blob/5aef6af1a0f7756e1fbd98d9a6df8da257bdbc9a/python/robomp/src/config.py).

| Controls | Defaults and effect |
|---|---|
| `provider` | Unset. Optional OMP provider for the whole model pool. Upstream normally picks one model at random per run. |
| `rateLimitDefault`, `rateLimitContributor`, `rateLimitWindowSeconds` | 3 submissions per user, 10 for contributors, rolling 3600 seconds. A cap of zero blocks that tier. |
| `rateLimitUnlimited` | Empty login list. Bypasses the quota without granting authority. Owners, members, collaborators and configured maintainers already bypass it. |
| `questionAutocloseHours`, `questionAutocloseScanSeconds` | 4 hours, scanned every 60 seconds. Only when enabled. An author downvote or a follow-up can prevent closure. |
| `taskTimeoutSeconds`, `requestTimeoutSeconds` | 2400 per task, 120 per RPC request. |
| `taskTimeoutHardGraceSeconds`, `taskCompletionMaxReminders` | 60 seconds before forced termination after timeout; up to 2 reminders if the agent stops before finishing a task. |
| `eventMaxRetries`, `eventRetryDelaysSeconds` | 3 retries, `[30, 120, 600]` with jitter. Zero retries disables retries. |
| `maxEventHistory`, `issueIndexSyncSeconds` | 50000 RPC events; reconcile the issue index every 900 seconds (zero disables periodic sync). |
| `nativesCacheEnabled`, `reclaimWorkspaceCaches` | Both true. Reuse native build artifacts and reclaim workspace caches. |
| `nativesCacheMaxEntriesPerRepo`, `nativesCacheMaxBytes`, `nativesCacheGcIntervalSeconds` | 8 entries per repo, 4294967296 bytes (4 GiB), garbage collection every 3600 seconds. |

## Plan, set up and run

```sh
persephone plan widgets --config /srv/persephone/config.json
persephone setup widgets --config /srv/persephone/config.json
persephone serve widgets --config /srv/persephone/config.json
```

With both profiles in your default YAML:

```sh
persephone plan widgets docs
persephone setup widgets
persephone setup docs
persephone doctor widgets docs
persephone serve widgets docs
```

1. **Plan** validates settings without contacting Docker or GitHub, reading
   secrets or creating files. It reports the local webhook URL and project.
2. **Setup** checks paths and stages a private, unexpanded `compose.json`. It
   neither launches containers nor pulls images. Stop the current instance and
   rerun setup after option changes. Do not edit the generated template.
3. Before **serve**, supply three distinct values via the named environment
   variables using your secret manager. Use a fine-grained bot PAT scoped to
   **this repository only** (Contents, Issues and Pull requests read/write,
   Metadata read), an independent random webhook secret, and a separate random
   HMAC key for the proxy. Use at least 32 random bytes rendered as hex for
   each key. Do not put the values in configuration, shell history or a
   repository `.env`. Rotating values requires restarting the profile.
4. **Serve** checks all selected templates and locks before starting any
   worker, verifies each template again on launch and supervises both
   upstream services in the foreground, without builds or pulls. The PAT goes
   only to the proxy container; Docker and the launcher necessarily receive
   credentials. The proxy has no published port. The orchestrator receives
   the webhook secret and HMAC key; upstream scrubs them for its OMP worker.
   The repository allowlist is an orchestrator setting, **not** a substitute
   for a repository-scoped PAT. Both services have outbound network access.
   Protect the Docker socket and container inspection access as secrets.

Check `http://127.0.0.1:6543/readyz` locally. Configure your own HTTPS ingress
to forward **only** `POST /webhook/github` to the indicated loopback port;
do not publish the dashboard, health, replay or inspection endpoints.
Register that HTTPS webhook on the one repository with JSON payloads and the
matching webhook secret. Subscribe to issues, issue comments, pull requests
and pull request review comments as needed. Persephone
does not create webhooks, grant permissions or expose a tunnel.

Stop with Ctrl+C. Cleanup targets the named project and preserves its volume.
If shutdown is interrupted or cleanup fails, the `running` marker alongside the
manifest blocks a second serve. Check the project named in that marker with
`docker ps -a --filter label=com.docker.compose.project=PROJECT`. Stop and
reconcile only that project's containers, confirm no supervisor remains, then
remove just that marker. Do not remove the volume unless you intend to discard
the queue and workspaces.

Offline verification: `bun test apps/persephone/test/robo.test.ts` exercises
validation, manifest boundaries, real child-process isolation and lifecycle
using a local Compose stand-in. This does not verify a running Docker image,
a model gateway or GitHub delivery.
