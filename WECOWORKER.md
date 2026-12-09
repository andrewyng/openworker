# WeCoWorker Platform Guide

WeCoWorker는 **OpenRouter 기본 LLM**, **`weOPENUI` 생성형 UI**, **50개 번들 업무 스킬**, **한국어 인터페이스**, 그리고 **Cloudflare Workers + Tunnel + Zero Trust Access** 원격 배포가 통합된 AI 코워커 플랫폼입니다.

---

## 1. 주요 기능

- **기본 LLM (OpenRouter)**: 기본 모델 `openrouter:z-ai/glm-5.2` (계정 로그인 시 `openrouter-account:z-ai/glm-5.2` 자동 연결, 실시간 잔여 크레딧 표시)
- **Open WebUI 호환 API**: `GET /v1/models`, `POST /v1/chat/completions` (스트리밍 SSE 포함)
- **생성형 UI (`weOPENUI`)**:
  - 대화 중 ```` ```openui ```` 펜스로 차트, 표, 입력 폼, 액션 카드, 후속 질문 칩을 실시간 스트리밍 렌더링
  - **WeCoWorker 전용 커스텀 컴포넌트 3종** ([wecoworkerGenUILib.tsx](surfaces/gui/src/components/wecoworkerGenUILib.tsx)):
    - `MetricStrip` / `MetricTile`: 반응형 KPI 대시보드
    - `WorkflowChecklist` / `WorkflowStep`: 진행률 바 + 원클릭 `실행` 체크리스트
    - `FilePreviewCard`: 워크스페이스 파일 미리보기 + 원클릭 리뷰/수정 액션
  - **전체 화면 확대 보기** (`확대 보기` / `ESC`), **스탠드얼론 HTML 저장** (`HTML 저장`), **원클릭 인쇄 / PDF 출력** (`인쇄/PDF`)
- **한국어 공식 지원**: 브라우저 로케일 자동 감지 (`ko` / `en` / `zh`) 및 설정 → 일반 → 언어 즉시 전환
- **50개 번들 스킬 + 10개 오픈소스 통합** (`vendor/` + `coworker/skills/builtin/`):
  - 한국어 실무 내장 스킬: `executive-dashboard-ko` (경영 대시보드), `korean-business-docs` (회의록·기안서·보고서), `code-security-review-ko` (코드·보안 리뷰)
  - `weOPENUI`, `stitch-skills`, `diagram-design`, `awesome-design-md`, `last30days-skill`, `autoclip`, `ppt-master`, `security-audit-skill`, `anthropic-skills`, `auto-ontology`
  - Python 런타임: `python-pptx`, `python-docx`, `openpyxl`, `pypdf`, `Pillow`, `matplotlib`, `numpy`, `ffmpeg`

---

## 2. 로컬 개발 & 벤더 복원

```powershell
# 1. 10개 오픈소스 vendor 저장소 일괄 클론 + weOPENUI 프롬프트 동기화
#    + GUI가 사용하는 weOPENUI 패키지(pnpm) 설치·빌드 (Node.js 필요, 빌드 생략: -SkipBuild)
powershell -ExecutionPolicy Bypass -File scripts/setup_vendor.ps1

# 2. 로컬 백엔드 + Cloudflare Tunnel 실행 (http://127.0.0.1:8765 & https://coworker.weaid.ai)
powershell -ExecutionPolicy Bypass -File scripts/start_wecoworker_remote.ps1

# 3. 로컬 GUI 개발 서버 실행 (http://localhost:1420)
cd surfaces\gui
npm run dev
```

---

## 3. 프로덕션 원격 배포 (`https://coworker.weaid.ai`)

### Zero Trust 3중 보안 아키텍처
1. **Cloudflare Access**: `coworker.weaid.ai` 엣지에서 소유자 이메일(`happytalkman@gmail.com`) 인증 강제
2. **Cloudflare Worker 프록시** ([deploy/cloudflare/src/worker.ts](deploy/cloudflare/src/worker.ts)):
   - 정적 UI 자산은 Cloudflare Edge Assets에서 초고속 서빙
   - `/v1/*`, `/ws/*`, `/auth/*`, `/oauth/*`는 `Cf-Access-Authenticated-User-Email` 재검증 후 암호화된 `COWORKER_API_TOKEN` 시크릿과 `X-Cloudflare-User-Email` 헤더를 주입해 터널로 전달
3. **Cloudflare Tunnel (`api-coworker.weaid.ai` → `127.0.0.1:8765`)**:
   - 토큰 없는 직접 호출은 백엔드에서 `401 Unauthorized` 차단
   - WebSocket(`/ws/events`, `/ws/session/*`)은 `X-OpenWorker-Token` 헤더 검증 + RFC 6455 호환 서브프로토콜 처리

### 운영 스크립트
```powershell
# 상태 헬스체크 (로컬 백엔드, 터널 API, OpenRouter 크레딧, Access 게이트)
powershell -ExecutionPolicy Bypass -File scripts/status_wecoworker.ps1

# Windows 로그인 시 자동 시작 등록 / 해제
powershell -ExecutionPolicy Bypass -File scripts/install_autostart.ps1
powershell -ExecutionPolicy Bypass -File scripts/install_autostart.ps1 -Uninstall
```

### Cloudflare Worker 재배포
```powershell
cd surfaces\gui && npm run build
cd ..\..\deploy\cloudflare
cf deploy --secrets-file <path-to-secrets.json>
```
*(시크릿 파일에는 `{"COWORKER_API_TOKEN": "..."}`만 임시 전달하며 절대 Git에 커밋하지 않습니다.)*
