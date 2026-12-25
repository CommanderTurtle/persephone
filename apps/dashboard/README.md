# Persephone Operator Dashboard

Standalone, read-only operator dashboard for Persephone connectors, local services, recent files, and OMP sessions.

```sh
bun run persephone dashboard
# or directly:
bun run apps/dashboard/src/server.ts
```

Opens on `http://127.0.0.1:8092` by default (loopback only).

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `DASHBOARD_HOST` | `127.0.0.1` | Bind address (set `0.0.0.0` inside Docker while publishing `127.0.0.1:8092:8092`). |
| `DASHBOARD_PORT` | `8092` | HTTP port. |
| `TELEMETRY_DIR` | `/telemetry` | Read-only directory containing `status.json` written by Persephone telemetry. |
| `CONFIG_PATH` | `/config/config.json` | Optional config snapshot for profile metadata and service URLs. |
| `MODELS_PATH` | `/config/models.yml` | Optional `models.yml` used to probe the active LLM endpoint. |
| `OMP_SESSIONS_DIR` | `/omp-sessions` | Read-only mount of saved OMP session JSONL files (first 16 KiB header only). |
| `OMP_SESSIONS_URL` | `http://127.0.0.1:4317` | Browser origin for live OMP Sessions (`GET /api/v1/sessions` and **Open OMP Sessions** link). |
| `OMP_SESSIONS_PROBE_URL` | `OMP_SESSIONS_URL` | Server-side `/api/v1/health` probe URL (e.g. `http://host.docker.internal:4317` from Docker). |

## Security boundary

- Binds to `127.0.0.1` by default.
- Never mounts the Docker socket or Persephone's `/state` archive.
- Reads only a bounded 16 KiB metadata header from top-level saved OMP session files; transcripts, tool output, and subagent logs are never read.
- Fetches live sessions directly from the browser (`GET ${OMP_SESSIONS_URL}/api/v1/sessions`); the dashboard server never fetches or stores View/Control capabilities.
- For `dev-localhost` live session listing, add `http://127.0.0.1:8092` to `http.trustedDashboardOrigins` in the OMP Session Gateway config and open the dashboard at `http://127.0.0.1:8092`.
