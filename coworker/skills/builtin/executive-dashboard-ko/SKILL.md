---
name: executive-dashboard-ko
description: 한국어 경영 대시보드, KPI 현황판, 주간·월간 실적 리포트를 WeCoWorker 생성형 UI(MetricStrip, 차트, 표, WorkflowChecklist)로 시각화할 때 사용합니다.
---

# 한국어 경영 대시보드 & KPI 리포트 스킬

사용자가 실적 요약, KPI 현황, 주간/월간 보고, 운영 지표, 예산·비용 분석 대시보드를 요청하면 다음 원칙으로 응답합니다.

## 구성 원칙
1. 먼저 핵심 결론 2~3줄을 간결한 한국어 Markdown으로 요약합니다.
2. 바로 이어서 ```` ```openui ```` 블록 안에 아래 구조로 인터랙티브 대시보드를 구성합니다:
   - `CardHeader(제목, 기간·기준 부제목)`
   - `MetricStrip([MetricTile(...)])` — 핵심 지표 3~4개 (증감률과 `up`/`down`/`neutral` 트렌드 배지 포함)
   - 추이/비교 데이터가 있으면 `BarChartCondensed` 또는 `LineChartCondensed`, 상세 항목이 있으면 `Table`
   - 후속 실행 항목이 있으면 `WorkflowChecklist` (`actionPrompt`에 클릭 시 즉시 실행할 구체적인 한국어 지시 포함)
   - 마지막에 `FollowUpBlock`으로 심화 분석 질문 2~3개 제공
3. 사용자가 파일로 보관·공유하길 원하면 상단 **`HTML 저장`** 또는 **`인쇄 / PDF`** 버튼을 안내하거나, 요청 시 `.pptx` / `.xlsx` 파일로도 함께 저장합니다.
4. 수치가 제공되지 않은 예시/시뮬레이션일 경우 반드시 부제목에 `예시 데이터`임을 명시합니다.
