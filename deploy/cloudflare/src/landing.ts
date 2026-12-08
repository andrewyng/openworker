export interface ReleaseMeta {
  version: string;
  filename: string;
  downloadUrl: string;
  sizeLabel: string;
  sha256: string;
  releasedAt: string;
}

export function renderLandingHtml(meta: ReleaseMeta): string {
  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>WeCoWorker — Windows 데스크톱 다운로드 &amp; 웹앱</title>
  <meta name="description" content="OpenRouter 기본 LLM, weOPENUI 생성형 UI, 50개 번들 업무 스킬을 갖춘 AI 코워커 WeCoWorker. Windows 정식 설치 마법사(.exe)를 다운로드하거나 웹앱으로 바로 시작하세요." />
  <style>
    :root {
      --bg: #111110;
      --panel: #1b1b19;
      --panel-2: #22221f;
      --line: #2f2f2b;
      --ink: #f3f1eb;
      --muted: #a6a39a;
      --faint: #77746c;
      --accent: #4d90fe;
      --accent-hover: #6ba3ff;
      --ok: #3fb975;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Pretendard", "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(1200px 600px at 50% -10%, rgba(77,144,254,0.16), transparent 60%), var(--bg);
      color: var(--ink);
      line-height: 1.6;
      word-break: keep-all;
      overflow-wrap: break-word;
      -webkit-font-smoothing: antialiased;
    }
    a { color: inherit; text-decoration: none; }
    .container { max-width: 1080px; margin: 0 auto; padding: 0 24px; }
    header {
      border-bottom: 1px solid var(--line);
      backdrop-filter: blur(10px);
      background: rgba(17, 17, 16, 0.8);
      position: sticky; top: 0; z-index: 20;
    }
    .nav {
      display: flex; align-items: center; justify-content: space-between;
      min-height: 64px; gap: 12px; padding: 10px 0; flex-wrap: wrap;
    }
    .brand {
      display: flex; align-items: center; gap: 10px;
      font-weight: 700; font-size: 18px; letter-spacing: -0.02em; white-space: nowrap;
    }
    .brand-dot {
      width: 10px; height: 10px; border-radius: 50%;
      background: var(--accent); box-shadow: 0 0 12px rgba(77,144,254,0.7);
    }
    .beta {
      font-size: 11px; font-weight: 600; color: var(--accent);
      background: rgba(77,144,254,0.14); border: 1px solid rgba(77,144,254,0.3);
      padding: 2px 7px; border-radius: 999px;
    }
    .nav-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 8px;
      padding: 10px 16px; border-radius: 10px; font-size: 14px; font-weight: 600;
      border: 1px solid var(--line); background: var(--panel); color: var(--ink);
      transition: all 0.15s ease; cursor: pointer; white-space: nowrap;
    }
    @media (max-width: 520px) {
      .container { padding: 0 16px; }
      .nav { gap: 8px; }
      .brand { font-size: 16px; }
      .btn { padding: 8px 12px; font-size: 12.5px; }
      .btn-lg { padding: 12px 16px; font-size: 13.5px; white-space: normal; text-align: center; }
      .hero { padding: 48px 0 36px; }
    }
    .btn:hover { border-color: #4b4b45; background: var(--panel-2); }
    .btn-primary {
      background: var(--accent); border-color: var(--accent); color: #fff;
      box-shadow: 0 6px 24px rgba(77,144,254,0.28);
    }
    .btn-primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); transform: translateY(-1px); }
    .btn-lg { padding: 14px 24px; font-size: 15px; border-radius: 12px; }

    .hero { padding: 76px 0 52px; text-align: center; }
    .pill {
      display: inline-flex; align-items: center; gap: 8px;
      padding: 6px 14px; border-radius: 999px; font-size: 12px; font-weight: 600;
      background: rgba(63,185,117,0.12); color: var(--ok);
      border: 1px solid rgba(63,185,117,0.28); margin-bottom: 22px;
    }
    .pill-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); }
    h1 {
      margin: 0 auto 18px; max-width: 780px;
      font-size: clamp(32px, 5vw, 52px); line-height: 1.15; letter-spacing: -0.03em;
    }
    .subtitle {
      margin: 0 auto 32px; max-width: 660px;
      font-size: 17px; color: var(--muted);
    }
    .cta-row {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: center;
      gap: 12px; margin-bottom: 32px;
    }

    .dl-card {
      max-width: 780px; margin: 0 auto;
      background: var(--panel); border: 1px solid var(--line);
      border-radius: 16px; padding: 20px 24px; text-align: left;
    }
    .dl-grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 14px; margin-bottom: 14px;
    }
    .meta-k { font-size: 11px; color: var(--faint); text-transform: uppercase; letter-spacing: 0.04em; }
    .meta-v { font-size: 14px; font-weight: 600; color: var(--ink); margin-top: 2px; }
    .hash-row {
      padding-top: 12px; border-top: 1px solid var(--line);
      font-size: 12px; color: var(--muted); word-break: break-all;
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    }
    .note {
      margin-top: 10px; font-size: 12px; color: var(--faint);
    }

    .section { padding: 48px 0; }
    .section-title {
      font-size: 24px; font-weight: 700; letter-spacing: -0.02em;
      margin: 0 0 8px; text-align: center;
    }
    .section-sub {
      text-align: center; color: var(--muted); font-size: 15px; margin: 0 0 32px;
    }
    .features {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
      gap: 16px;
    }
    .card {
      background: var(--panel); border: 1px solid var(--line);
      border-radius: 14px; padding: 22px;
    }
    .card-badge {
      display: inline-block; font-size: 11px; font-weight: 600;
      color: var(--accent); background: rgba(77,144,254,0.12);
      padding: 3px 9px; border-radius: 6px; margin-bottom: 10px;
    }
    .card h3 { margin: 0 0 8px; font-size: 16px; }
    .card p { margin: 0; font-size: 13.5px; color: var(--muted); }

    .steps {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 14px; max-width: 900px; margin: 0 auto;
    }
    .step {
      background: var(--panel); border: 1px solid var(--line);
      border-radius: 12px; padding: 18px;
    }
    .step-num {
      width: 26px; height: 26px; border-radius: 50%;
      background: rgba(77,144,254,0.16); color: var(--accent);
      display: grid; place-items: center; font-weight: 700; font-size: 13px;
      margin-bottom: 10px;
    }
    .step h4 { margin: 0 0 6px; font-size: 14.5px; }
    .step p { margin: 0; font-size: 13px; color: var(--muted); }

    footer {
      border-top: 1px solid var(--line); padding: 28px 0 40px;
      text-align: center; color: var(--faint); font-size: 13px;
      margin-top: 32px;
    }
    footer a { color: var(--muted); text-decoration: underline; }
  </style>
</head>
<body>
  <header>
    <div class="container nav">
      <a class="brand" href="/download">
        <span class="brand-dot"></span>
        <span>WeCoWorker</span>
        <span class="beta">v${meta.version}</span>
      </a>
      <div class="nav-actions">
        <a class="btn" href="/">웹 앱 열기</a>
        <a class="btn btn-primary" href="/download/windows">Windows 다운로드</a>
      </div>
    </div>
  </header>

  <main class="container">
    <section class="hero">
      <div class="pill">
        <span class="pill-dot"></span>
        <span>Windows 10/11 64-bit 설치 마법사 (.exe) · 웹앱 coworker.weaid.ai 동시 지원</span>
      </div>
      <h1>생성형 UI로 일하는<br />당신만의 AI 코워커, WeCoWorker</h1>
      <p class="subtitle">
        OpenRouter 기본 LLM, <strong>weOPENUI</strong> 실시간 대시보드·체크리스트, 50개 내장 업무 스킬, 한국어 UI까지.
        Python이나 Node 설치 없이 Windows 설치 마법사로 1분 만에 시작하거나 웹앱으로 바로 접속하세요.
      </p>

      <div class="cta-row">
        <a class="btn btn-primary btn-lg" href="/download/windows">
          ⬇ Windows 설치 파일 다운로드 (${meta.filename})
        </a>
        <a class="btn btn-lg" href="/">
          🌐 웹 앱 바로 실행 (coworker.weaid.ai)
        </a>
      </div>

      <div class="dl-card">
        <div class="dl-grid">
          <div>
            <div class="meta-k">버전</div>
            <div class="meta-v">WeCoWorker v${meta.version}</div>
          </div>
          <div>
            <div class="meta-k">지원 OS</div>
            <div class="meta-v">Windows 10 / 11 (64-bit)</div>
          </div>
          <div>
            <div class="meta-k">설치 파일 크기</div>
            <div class="meta-v">${meta.sizeLabel}</div>
          </div>
          <div>
            <div class="meta-k">설치 방식</div>
            <div class="meta-v">한국어 설치 마법사 (관리자 권한 불필요)</div>
          </div>
        </div>
        <div class="hash-row">
          <strong>SHA-256:</strong> ${meta.sha256}
        </div>
        <div class="note">
          * 코드 서명 전 테스트 배포본이므로 첫 실행 시 Windows SmartScreen 경고가 표시될 수 있습니다. <strong>"추가 정보" → "실행"</strong>을 눌러 설치를 진행해 주세요.
        </div>
      </div>
    </section>

    <section class="section">
      <h2 class="section-title">WeCoWorker 핵심 역량</h2>
      <p class="section-sub">데스크톱 설치 버전과 coworker.weaid.ai 웹앱 모두 동일한 최신 엔진으로 동작합니다.</p>
      <div class="features">
        <div class="card">
          <span class="card-badge">Generative UI</span>
          <h3>weOPENUI 실시간 대시보드 &amp; 커스텀 컴포넌트</h3>
          <p>텍스트 답변을 넘어 KPI 지표(MetricStrip), 실행 체크리스트(WorkflowChecklist), 파일 미리보기, 차트·폼을 화면으로 즉시 생성하고 확대 보기·HTML 저장·PDF 인쇄까지 지원합니다.</p>
        </div>
        <div class="card">
          <span class="card-badge">OpenRouter Default</span>
          <h3>OpenRouter 기본 LLM 연동</h3>
          <p>z-ai/glm-5.2 기본 모델과 수백 개 최신 LLM을 하나의 계정으로 전환하며, API 키는 사용자 PC에만 안전하게 보관됩니다.</p>
        </div>
        <div class="card">
          <span class="card-badge">50 Built-in Skills</span>
          <h3>한국어 실무 스킬 &amp; 오피스 자동화</h3>
          <p>경영 대시보드, 기안서/회의록, 코드·보안 리뷰, PPT/Word/Excel/PDF 자동 생성, 다이어그램 및 최신 30일 리서치까지 50개 스킬이 기본 내장되어 있습니다.</p>
        </div>
        <div class="card">
          <span class="card-badge">Standalone Installer</span>
          <h3>의존성 없는 Windows 원클릭 설치</h3>
          <p>Python, FastAPI 서버, GUI, 번들 스킬이 모두 통합된 InstallShield 스타일 설치 마법사로 바탕화면·시작 메뉴 등록 및 깔끔한 제거를 지원합니다.</p>
        </div>
        <div class="card">
          <span class="card-badge">Web App Sync</span>
          <h3>coworker.weaid.ai 웹앱 무중단 운영</h3>
          <p>외부나 모바일에서는 Cloudflare Zero Trust로 보호되는 coworker.weaid.ai 웹앱에 접속해 동일한 워크스페이스와 모델로 이어서 작업할 수 있습니다.</p>
        </div>
        <div class="card">
          <span class="card-badge">Korean First</span>
          <h3>한국어 · English · 中文 공식 지원</h3>
          <p>설치 마법사부터 앱 전체 인터페이스까지 한국어를 기본 지원하며 설정에서 언제든 언어를 즉시 전환할 수 있습니다.</p>
        </div>
      </div>
    </section>

    <section class="section">
      <h2 class="section-title">30초 설치 가이드</h2>
      <p class="section-sub">별도 개발 환경 설정 없이 누구나 바로 사용할 수 있습니다.</p>
      <div class="steps">
        <div class="step">
          <div class="step-num">1</div>
          <h4>설치 파일 다운로드</h4>
          <p>상단의 <strong>Windows 설치 파일 다운로드</strong> 버튼으로 <code>${meta.filename}</code>을 내려받습니다.</p>
        </div>
        <div class="step">
          <div class="step-num">2</div>
          <h4>설치 마법사 실행</h4>
          <p>한국어 설치 마법사에서 다음을 눌러 <code>%LOCALAPPDATA%\\WeCoWorker</code>에 간편 설치합니다.</p>
        </div>
        <div class="step">
          <div class="step-num">3</div>
          <h4>OpenRouter 연결 후 시작</h4>
          <p>자동 실행되는 WeCoWorker 창에서 OpenRouter 로그인만 연결하면 바로 업무를 맡길 수 있습니다.</p>
        </div>
      </div>
    </section>
  </main>

  <footer>
    <div class="container">
      WeCoWorker v${meta.version} · Released ${meta.releasedAt} ·
      <a href="/">웹 앱 열기</a> ·
      <a href="https://github.com/happytalkman/Weopenworker/releases" target="_blank" rel="noopener">GitHub Releases</a>
    </div>
  </footer>
</body>
</html>`;
}
