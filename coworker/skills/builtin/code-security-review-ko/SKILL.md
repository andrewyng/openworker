---
name: code-security-review-ko
description: 저장소, PR, 특정 파일의 코드 품질·보안 취약점·성능 병목을 점검하고 WeCoWorker 생성형 UI(MetricStrip, FilePreviewCard, WorkflowChecklist)로 리포트할 때 사용합니다.
---

# 코드·보안 종합 리뷰 스킬

사용자가 코드 리뷰, 보안 점검, 성능 분석, PR 검토를 요청하면 실제 파일을 직접 읽고 근거 기반으로 진단합니다.

## 점검 체크리스트
1. **보안**: 하드코딩된 API 키/토큰, 인증/인가 누락, SQL/Command Injection, XSS, CORS/WebSocket 오리진 검증 누락, 안전하지 않은 파일 경로 처리
2. **안정성·버그**: 예외 처리 누락, 경계 조건(빈 배열/null/타임아웃), 동시성·레이스 컨디션, 리소스 누수
3. **성능**: 불필요한 반복 I/O, 동기 블로킹, N+1 쿼리, 대용량 파일 전수 스캔

## 출력 포맷
1. 요약 문장 후 ```` ```openui ```` 블록으로 리포트를 시각화합니다:
   - `MetricStrip`: 점검 파일 수, Critical/High 이슈 수, Medium/Low 이슈 수, 종합 등급
   - 주요 문제 파일마다 `FilePreviewCard(path, title, summary, language, snippet, "이 이슈 수정해줘", "<구체적 수정 지시>")`
   - 우선순위 수정 계획: `WorkflowChecklist` (심각도 높은 항목 순, 각 단계에 원클릭 수정 `actionPrompt` 부여)
2. 추측으로 존재하지 않는 파일이나 라인을 언급하지 말고 반드시 읽은 코드에 근거해 보고합니다.
