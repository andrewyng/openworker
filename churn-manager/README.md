# 🎯 ChurnManager — 이탈 예상 고객 관리 플랫폼

Electron 기반 데스크톱 앱으로, 고객 이탈(churn)을 예측하고 관리하는 플랫폼입니다.

## 📋 주요 기능

- **대시보드**: 전체 고객 현황, 이탈 위험 분포, 월별 활동 추세 시각화
- **고객 목록**: 검색, 위험도 필터, 요금제별 분류
- **고객 상세**: 이탈 예측 스코어, 주요 위험 요인, 상담 이력 관리, 메모 기능
- **이탈 알림**: 고위험 고객 우선 정렬, 위험 요인 표시, 권장 액션 플랜 제공

## 🏗️ 아키텍처

```
churn-manager/
├── electron/              # Electron Main Process
│   ├── main.ts            # 앱 진입점, IPC 핸들러, 윈도우 관리
│   ├── preload.ts         # contextBridge 기반 안전한 API 노출
│   ├── database.ts        # SQLite 데이터베이스 서비스
│   ├── seed-data.ts       # 더미 고객 데이터 (50명)
│   └── python-server.ts   # Python ML 서버 자식 프로세스 관리
├── python/                # Python ML 백엔드
│   ├── server.py          # FastAPI 이탈 예측 서버
│   ├── train_model.py     # Random Forest 모델 학습 스크립트
│   └── requirements.txt   # Python 의존성
├── renderer/              # React 프론트엔드 (Renderer Process)
│   └── src/
│       ├── App.tsx        # 메인 앱 (라우팅)
│       ├── api.ts         # API 클라이언트 (IPC 통신)
│       ├── components/
│       │   ├── Sidebar.tsx
│       │   ├── Dashboard.tsx       # KPI + 차트
│       │   ├── CustomerList.tsx    # 고객 테이블
│       │   ├── CustomerDetail.tsx  # 상세 + 예측 + 메모
│       │   └── AlertsView.tsx      # 이탈 알림 + 액션 플랜
│       └── index.css
├── package.json
├── vite.config.ts
├── tailwind.config.ts
└── index.html
```

### 데이터 플로우

```
React (Renderer) → IPC (preload) → Electron Main → Python FastAPI
     ↓                  ↓                 ↓               ↓
  Recharts         contextBridge    SQLite + HTTP     scikit-learn
```

## 🚀 설치 및 실행

### 1. Node.js 의존성 설치

```bash
cd churn-manager
npm install
```

### 2. Python 의존성 설치

```bash
cd python
pip install -r requirements.txt
```

### 3. 개발 모드 실행

```bash
npm run dev
```

이 명령은:
- Vite 개발 서버를 `localhost:5173`에서 시작
- Python FastAPI 서버를 자식 프로세스로 실행 (포트 18756)
- Electron 앱을 개발 모드로 실행 (DevTools 포함)

### 4. 프로덕션 빌드

```bash
npm run build
npm start          # Electron 앱 실행
npm run pack       # Windows .exe 패키징 (electron-builder)
```

## 🤖 이탈 예측 모델

- **알고리즘**: Random Forest Classifier (scikit-learn)
- **특징 (Features)**:
  - 계약 개월 수
  - 월 로그인 빈도
  - 지원 티켓 수
  - 결제 지연 횟수
  - 활동 추세 (% 변화)
  - 최근 로그인 경과일
- **출력**: 이탈 확률 (0~1), 위험 등급 (낮음/중간/높음/매우 높음), 주요 위험 요인

Python 서버가 실행되지 않은 경우, 클라이언트 측 휴리스틱으로 대체 동작합니다.

## 🔒 보안

- `contextIsolation: true` — Main/Renderer 프로세스 격리
- `nodeIntegration: false` — Renderer에서 직접 Node.js 접근 차단
- `preload` 스크립트를 통한 최소 API 노출만 허용

## 🛠️ 기술 스택

| 영역 | 기술 |
|------|------|
| 데스크톱 셸 | Electron 33 |
| 프론트엔드 | React 18 + TypeScript + Vite 6 |
| 스타일 | Tailwind CSS 3 |
| 차트 | Recharts 2 |
| 데이터베이스 | SQLite (better-sqlite3) |
| ML 백엔드 | Python + FastAPI + scikit-learn |
| 빌드 | electron-builder |

## 📄 라이선스

MIT
