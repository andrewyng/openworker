import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { hasOpenUIBlock, OpenUIBlock, splitOpenUIBlocks } from "./OpenUIMessage";
import { Markdown } from "./Markdown";

afterEach(cleanup);

describe("OpenUIMessage hybrid parser & renderer", () => {
  it("detects and splits closed and streaming openui fences", () => {
    const hybrid = [
      "요청하신 요약입니다.",
      "",
      "```openui",
      'root = Card([hdr])',
      'hdr = CardHeader("월간 매출", "2026년 4분기")',
      "```",
      "",
      "추가로 궁금한 점을 알려주세요.",
    ].join("\n");

    expect(hasOpenUIBlock(hybrid)).toBe(true);
    const segs = splitOpenUIBlocks(hybrid);
    expect(segs).toHaveLength(3);
    expect(segs[0]).toEqual({ kind: "markdown", content: "요청하신 요약입니다." });
    expect(segs[1]).toEqual({
      kind: "openui",
      content: 'root = Card([hdr])\nhdr = CardHeader("월간 매출", "2026년 4분기")',
      closed: true,
    });
    expect(segs[2]).toEqual({ kind: "markdown", content: "추가로 궁금한 점을 알려주세요." });

    const streaming = "진행 중...\n```openui\nroot = Card([h])\nh = CardHeader(\"실시간\")";
    const sSegs = splitOpenUIBlocks(streaming);
    expect(sSegs[1]).toMatchObject({ kind: "openui", closed: false });
  });

  it("ignores normal markdown without openui fences", () => {
    expect(hasOpenUIBlock("Hello **world**\n```ts\nconst x = 1;\n```")).toBe(false);
  });

  it("renders a live OpenUI Card inline with Markdown and toggles raw code", () => {
    const md = [
      "아래 화면을 확인해 주세요:",
      "",
      "```openui",
      "root = Card([hdr, body])",
      'hdr = CardHeader("프로젝트 대시보드", "OpenUI 연동 테스트")',
      'body = TextContent("실시간 생성형 UI가 정상 동작합니다.")',
      "```",
    ].join("\n");

    const onAction = vi.fn();
    render(<Markdown text={md} onAction={onAction} />);

    expect(screen.getByText("아래 화면을 확인해 주세요:")).toBeTruthy();
    expect(screen.getByTestId("openui-block")).toBeTruthy();
    expect(screen.getByText("프로젝트 대시보드")).toBeTruthy();
    expect(screen.getByText("실시간 생성형 UI가 정상 동작합니다.")).toBeTruthy();

    // Toggle to raw code view and back
    fireEvent.click(screen.getByTestId("openui-toggle-code"));
    expect(screen.getByText(/CardHeader\("프로젝트 대시보드"/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("openui-toggle-code"));
    expect(screen.getByText("프로젝트 대시보드")).toBeTruthy();
  });

  it("renders WeCoWorker custom MetricStrip, WorkflowChecklist, and FilePreviewCard and triggers actions", () => {
    const onAction = vi.fn();
    const dsl = [
      "root = Card([header, metrics, wf, fp])",
      'header = CardHeader("WeCoWorker 현황", "실시간 리포트")',
      "metrics = MetricStrip([m1, m2])",
      'm1 = MetricTile("응답 속도", "78ms", "-98%", "up", "최적화 완료")',
      'm2 = MetricTile("잔여 크레딧", "$11.75", "정상", "neutral", "OpenRouter")',
      'wf = WorkflowChecklist("배포 단계", [s1, s2])',
      's1 = WorkflowStep("s1", "테스트 통과", "done", "18/18")',
      's2 = WorkflowStep("s2", "프로덕션 배포", "pending", "Cloudflare", "지금 바로 배포해줘")',
      'fp = FilePreviewCard("deploy/cloudflare/src/worker.ts", "Worker Proxy", "Zero Trust 프록시", "ts", "export default {}", "코드 리뷰", "worker.ts 리뷰해줘")',
    ].join("\n");

    render(<OpenUIBlock code={dsl} onAction={onAction} />);
    expect(screen.getByTestId("wecoworker-metric-strip")).toBeTruthy();
    expect(screen.getByText("78ms")).toBeTruthy();
    expect(screen.getByTestId("wecoworker-workflow-checklist")).toBeTruthy();
    expect(screen.getByText("1 / 2 (50%)")).toBeTruthy();
    expect(screen.getByTestId("wecoworker-file-preview")).toBeTruthy();

    fireEvent.click(screen.getByText("실행"));
    expect(onAction).toHaveBeenCalledWith("지금 바로 배포해줘");

    fireEvent.click(screen.getByText("코드 리뷰"));
    expect(onAction).toHaveBeenCalledWith("worker.ts 리뷰해줘");

    // Expand to fullscreen modal and close via close button
    fireEvent.click(screen.getByTestId("openui-expand"));
    expect(screen.getByTestId("openui-modal")).toBeTruthy();
    fireEvent.click(screen.getByTestId("openui-modal-close"));
    expect(screen.queryByTestId("openui-modal")).toBeNull();
  });

  it("renders v2 business components ComparisonMatrix, TimelineRoadmap, and DecisionCard", () => {
    const onAction = vi.fn();
    const dsl = [
      "root = Card([cmp, road, dec])",
      'cmp = ComparisonMatrix("클라우드 비교", ["Cloudflare", "AWS"], [r1], 0)',
      'r1 = ComparisonRow("엣지 지연", ["<15ms", "45ms"])',
      'road = TimelineRoadmap("출시 일정", [m1])',
      'm1 = MilestoneItem("Phase 1", "베타 오픈", "2026-12", "in_progress", "팀장", "QA 중")',
      'dec = DecisionCard("배포 전략 결정", "배포 방식을 선택하세요", [o1, o2])',
      'o1 = DecisionOption("a", "카나리 배포", "리스크 최소", "점진적 반영", true, "카나리 배포로 진행해줘")',
      'o2 = DecisionOption("b", "일괄 배포", "빠른 적용", "롤백 부담", false, "일괄 배포로 진행해줘")',
    ].join("\n");

    render(<OpenUIBlock code={dsl} onAction={onAction} />);
    expect(screen.getByTestId("wecoworker-comparison-matrix")).toBeTruthy();
    expect(screen.getByText("★ 추천")).toBeTruthy();
    expect(screen.getByTestId("wecoworker-timeline-roadmap")).toBeTruthy();
    expect(screen.getByText("베타 오픈")).toBeTruthy();
    expect(screen.getByTestId("wecoworker-decision-card")).toBeTruthy();

    fireEvent.click(screen.getAllByText("이 안 선택하기")[0]);
    expect(onAction).toHaveBeenCalledWith("카나리 배포로 진행해줘");
  });
});
