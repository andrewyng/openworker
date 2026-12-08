import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { hasOpenUIBlock, splitOpenUIBlocks } from "./OpenUIMessage";
import { Markdown } from "./Markdown";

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
});
