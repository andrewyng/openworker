import { renderLandingHtml, type ReleaseMeta } from "./landing";

interface Env {
  ASSETS: Fetcher;
  BACKEND_ORIGIN: string;
  ALLOWED_EMAIL: string;
  COWORKER_API_TOKEN: string;
}

const GITHUB_REPO = "happytalkman/Weopenworker";

const FALLBACK_RELEASE: ReleaseMeta = {
  version: "0.3.4",
  filename: "WeCoWorker-Setup-0.3.4-x64.exe",
  downloadUrl: `https://github.com/${GITHUB_REPO}/releases/download/v0.3.4/WeCoWorker-Setup-0.3.4-x64.exe`,
  sizeLabel: "83.26 MB",
  sha256: "A79F079AEC9F8B1BA4392AA0B98B5567445D00F75F337F234846899F447E4883",
  releasedAt: "2026-12-09",
};

interface GitHubAsset {
  name?: string;
  size?: number;
  browser_download_url?: string;
  digest?: string;
}

interface GitHubRelease {
  tag_name?: string;
  published_at?: string;
  body?: string;
  assets?: GitHubAsset[];
}

async function resolveLatestRelease(): Promise<ReleaseMeta> {
  try {
    const resp = await fetch(
      `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`,
      {
        headers: {
          "User-Agent": "WeCoWorker-Edge-Worker/1.0",
          Accept: "application/vnd.github+json",
        },
        cf: { cacheTtl: 300, cacheEverything: true },
      } as RequestInit,
    );
    if (!resp.ok) return FALLBACK_RELEASE;
    const data = (await resp.json()) as GitHubRelease;
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const exe = assets.find(
      (a) =>
        typeof a.name === "string" &&
        a.name.toLowerCase().endsWith(".exe") &&
        typeof a.browser_download_url === "string",
    );
    if (!exe || !exe.name || !exe.browser_download_url) {
      return FALLBACK_RELEASE;
    }

    const version = (data.tag_name || FALLBACK_RELEASE.version).replace(/^v/i, "");
    const sizeMB =
      typeof exe.size === "number" && exe.size > 0
        ? `${(exe.size / (1024 * 1024)).toFixed(2)} MB`
        : FALLBACK_RELEASE.sizeLabel;
    const releasedAt =
      typeof data.published_at === "string" && data.published_at.length >= 10
        ? data.published_at.slice(0, 10)
        : FALLBACK_RELEASE.releasedAt;

    let sha256 = "";
    if (typeof exe.digest === "string" && exe.digest.startsWith("sha256:")) {
      sha256 = exe.digest.slice(7).toUpperCase();
    } else if (typeof data.body === "string") {
      const m = data.body.match(/SHA-?256\s*[:=]\s*([0-9a-fA-F]{64})/i);
      if (m) sha256 = m[1].toUpperCase();
    }
    if (!sha256 && exe.name === FALLBACK_RELEASE.filename) {
      sha256 = FALLBACK_RELEASE.sha256;
    }

    return {
      version,
      filename: exe.name,
      downloadUrl: exe.browser_download_url,
      sizeLabel: sizeMB,
      sha256: sha256 || "GitHub Release 페이지에서 확인 가능",
      releasedAt,
    };
  } catch {
    return FALLBACK_RELEASE;
  }
}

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
      const release = await resolveLatestRelease();
      return new Response(renderLandingHtml(release), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=300",
        },
      });
    }

    if (path === "/download/windows" || path === "/download/windows/") {
      const release = await resolveLatestRelease();
      return Response.redirect(release.downloadUrl, 302);
    }

    if (path === "/download/meta.json") {
      const release = await resolveLatestRelease();
      return Response.json(release, {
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
