import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveOmpSessionsLink } from "./omp-sessions.ts";
import { buildOverview } from "./overview.ts";
import type { BuildOverviewOptions, Overview } from "./overview.ts";

const HTML_CSP =
  "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const ASSET_DIR = fileURLToPath(new URL(".", import.meta.url));

function htmlCsp(gatewayOrigin: string | null): string {
  const connect = gatewayOrigin === null ? "'self'" : `'self' ${gatewayOrigin}`;
  return HTML_CSP.replace("connect-src 'self'", `connect-src ${connect}`);
}

export interface HandlerOptions extends BuildOverviewOptions {
  cacheTtlMs?: number;
}

export interface StartDashboardOptions extends HandlerOptions {
  port?: number;
  host?: string;
}

function jsonResponse(
  value: unknown,
  status: number,
  method: string,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
  return new Response(method === "HEAD" ? null : JSON.stringify(value), { status, headers });
}

async function assetResponse(
  filename: string,
  contentType: string,
  csp: string | null,
  method: string,
): Promise<Response> {
  let content: string;
  try {
    content = await readFile(join(ASSET_DIR, filename), "utf8");
  } catch {
    return jsonResponse({ error: "Not found" }, 404, method);
  }
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  if (csp !== null) headers.set("Content-Security-Policy", csp);
  return new Response(method === "HEAD" ? null : content, { status: 200, headers });
}

export function createHandler(options: HandlerOptions = {}): (request: Request) => Promise<Response> {
  const cacheTtlMs = options.cacheTtlMs ?? 2000;
  const env = options.env ?? process.env;
  const gatewayOrigin = resolveOmpSessionsLink(options.ompSessionsUrl ?? env.OMP_SESSIONS_URL);
  const csp = htmlCsp(gatewayOrigin);
  let cached: { overview: Overview; at: number } | null = null;
  let inflight: Promise<Overview> | null = null;

  const clock = () => (typeof options.now === "function" ? options.now() : (options.now ?? Date.now()));

  return async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return jsonResponse({ error: "Method not allowed" }, 405, method, { Allow: "GET, HEAD" });
    }

    let pathname: string;
    try {
      pathname = new URL(request.url).pathname;
    } catch {
      return jsonResponse({ error: "Not found" }, 404, method);
    }

    if (pathname === "/health") return jsonResponse({ ok: true }, 200, method);

    if (pathname === "/api/overview") {
      const now = clock();
      if (cached && now - cached.at < cacheTtlMs) {
        return jsonResponse(cached.overview, 200, method);
      }
      if (!inflight) {
        inflight = buildOverview({ ...options, now })
          .then((overview) => {
            cached = { overview, at: clock() };
            return overview;
          })
          .finally(() => {
            inflight = null;
          });
      }
      try {
        const overview = await inflight;
        return jsonResponse(overview, 200, method);
      } catch {
        return jsonResponse({ error: "Overview unavailable" }, 500, method);
      }
    }

    if (pathname === "/") {
      return assetResponse("index.html", "text/html; charset=utf-8", csp, method);
    }
    if (pathname === "/app.js") {
      return assetResponse("app.js", "text/javascript; charset=utf-8", null, method);
    }
    if (pathname === "/styles.css") {
      return assetResponse("styles.css", "text/css; charset=utf-8", null, method);
    }

    return jsonResponse({ error: "Not found" }, 404, method);
  };
}

export function startDashboard(options: StartDashboardOptions = {}) {
  const env = options.env ?? process.env;
  const requestedPort = options.port ?? Number(env.DASHBOARD_PORT ?? env.PORT ?? 8092);
  const port = Number.isFinite(requestedPort) && requestedPort > 0 ? requestedPort : 8092;
  const hostname = options.host ?? (env.DASHBOARD_HOST?.trim() || "127.0.0.1");
  const server = Bun.serve({
    port,
    hostname,
    fetch: createHandler(options),
  });
  console.log(`Persephone dashboard listening on ${server.url}`);
  return server;
}

if (import.meta.main) {
  startDashboard();
}
