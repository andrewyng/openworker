import { renderLandingHtml, type ReleaseMeta } from "./landing";

interface Env {
  ASSETS: Fetcher;
  BACKEND_ORIGIN: string;
  ALLOWED_EMAIL: string;
  COWORKER_API_TOKEN: string;
}

const WINDOWS_RELEASE: ReleaseMeta = {
  version: "0.3.4",
  filename: "WeCoWorker-Setup-0.3.4-x64.exe",
  downloadUrl:
    "https://github.com/happytalkman/Weopenworker/releases/download/v0.3.4/WeCoWorker-Setup-0.3.4-x64.exe",
  sizeLabel: "83.26 MB",
  sha256: "A79F079AEC9F8B1BA4392AA0B98B5567445D00F75F337F234846899F447E4883",
  releasedAt: "2026-12-09",
};

const API_PREFIXES = ["/v1/", "/ws/", "/auth/", "/oauth/"];

function isBackendPath(pathname: string): boolean {
  return API_PREFIXES.some((p) => pathname.startsWith(p));
}

function getAuthorizedEmail(request: Request, env: Env): string | null {
  const expected = (env.ALLOWED_EMAIL || "").trim().toLowerCase();
  if (!expected) return null;
  const email = (
    request.headers.get("Cf-Access-Authenticated-User-Email") || ""
  )
    .trim()
    .toLowerCase();
  return email === expected ? email : null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // Public Landing & Windows Desktop Installer download routes
    // (does not affect the protected Web App on `/` or `/v1/*`, `/ws/*`)
    if (path === "/download" || path === "/download/" || path === "/landing") {
      return new Response(renderLandingHtml(WINDOWS_RELEASE), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=300",
        },
      });
    }

    if (path === "/download/windows" || path === "/download/windows/") {
      return Response.redirect(WINDOWS_RELEASE.downloadUrl, 302);
    }

    if (path === "/download/meta.json") {
      return Response.json(WINDOWS_RELEASE, {
        headers: { "Cache-Control": "public, max-age=300" },
      });
    }

    if (!isBackendPath(path)) {
      return env.ASSETS.fetch(request);
    }

    // Defense-in-depth on top of Cloudflare Access edge enforcement:
    // never inject the private backend token unless Cloudflare Access authenticated the owner.
    const authedEmail = getAuthorizedEmail(request, env);
    if (!authedEmail) {
      return Response.json(
        {
          error: "forbidden",
          message: "Cloudflare Access owner authentication required.",
        },
        { status: 403 },
      );
    }

    const token = (env.COWORKER_API_TOKEN || "").trim();
    if (!token) {
      return Response.json(
        {
          error: "misconfigured",
          message: "COWORKER_API_TOKEN secret is not configured on this Worker.",
        },
        { status: 503 },
      );
    }

    const upstreamUrl = new URL(url.pathname + url.search, env.BACKEND_ORIGIN);
    const isWebSocket =
      request.headers.get("Upgrade")?.toLowerCase() === "websocket" ||
      url.pathname.startsWith("/ws/");

    const headers = new Headers(request.headers);
    headers.set("X-OpenWorker-Token", token);
    headers.set("X-Cloudflare-User-Email", authedEmail);
    headers.set("Origin", url.origin);
    headers.delete("Host");

    const init: RequestInit = {
      method: request.method,
      headers,
      redirect: "manual",
    };
    if (request.method !== "GET" && request.method !== "HEAD") {
      init.body = request.body;
    }

    try {
      const upstreamResp = await fetch(upstreamUrl.toString(), init);
      if (isWebSocket) {
        return upstreamResp;
      }
      if (upstreamResp.status === 530 || upstreamResp.status === 502) {
        return Response.json(
          {
            error: "local_backend_offline",
            message:
              "로컬 WeCoWorker 백엔드 터널이 오프라인입니다. PC에서 WeCoWorker 백엔드와 cloudflared를 실행해 주세요.",
          },
          { status: 503 },
        );
      }
      return upstreamResp;
    } catch {
      return Response.json(
        {
          error: "upstream_unreachable",
          message: "WeCoWorker 백엔드에 연결할 수 없습니다.",
        },
        { status: 502 },
      );
    }
  },
};
