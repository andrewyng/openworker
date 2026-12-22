// The rail's preview notification must be edge-triggered: a new onPreviewChange
// identity (App re-renders whenever the nav toggles) must NOT replay "open" while
// the viewer sits open — that re-collapsed a sidebar the user had just expanded
// (owner-hit 2026-08-21).
import { act, cleanup, render } from "@testing-library/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RightRail } from "./RightRail";
import { OPEN_ARTIFACT_EVENT } from "./Markdown";
import { readArtifact } from "../api";

vi.mock("../api", async () => {
  const actual: any = await vi.importActual("../api");
  return {
    ...actual,
    getArtifacts: vi.fn().mockResolvedValue([]),
    getRoots: vi.fn().mockResolvedValue([]),
    getJournalCases: vi.fn().mockResolvedValue([]),
    readArtifact: vi.fn().mockResolvedValue({ ok: true, path: "r.md", kind: "markdown", content: "x" }),
    revealArtifact: vi.fn().mockResolvedValue({ ok: true }),
  };
});

afterEach(() => {
  cleanup();
});

function rail(onPreviewChange: (open: boolean) => void) {
  return (
    <RightRail
      active
      sessionId="s1"
      refreshKey={0}
      toolNames={[]}
      todo={[]}
      running={false}
      onPreviewChange={onPreviewChange}
    />
  );
}

describe("RightRail preview notification", () => {
  it("fires only on open/close transitions, not on callback identity changes", async () => {
    const first = vi.fn();
    const { rerender } = render(rail(first));
    await act(async () => {});
    expect(first).not.toHaveBeenCalled(); // closed at mount: no "closed" replay either

    // Open the viewer via a transcript chip event.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(OPEN_ARTIFACT_EVENT, { detail: { path: "r.md" } }),
      );
    });
    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenLastCalledWith(true);

    // App re-renders with a NEW callback identity (e.g. the user expanded the nav).
    const second = vi.fn();
    rerender(rail(second));
    await act(async () => {});
    // The viewer never transitioned, so the new callback must not be told "open".
    expect(second).not.toHaveBeenCalled();
  });
});

// #135: a hidden rail renders nothing, so it must not keep a preview open. Hiding it
// reports the preview closed (App restores the left nav) and drops the selection —
// without breaking the hidden-chip race (owner-hit 2026-08-15).
function openChip(path = "r.md") {
  window.dispatchEvent(new CustomEvent(OPEN_ARTIFACT_EVENT, { detail: { path } }));
}

// Mirrors App: owns `active`, un-hides on a chip click (its listener registers AFTER the
// rail's, as App's parent effect does), and collapses/restores the nav on preview change.
function Shell({ initialActive, onPreviewChange }: { initialActive: boolean; onPreviewChange?: (open: boolean) => void }) {
  const [active, setActive] = useState(initialActive);
  const [navCollapsed, setNavCollapsed] = useState(false);
  const navBefore = useRef<boolean | null>(null);
  const onPreview = useCallback((open: boolean) => {
    onPreviewChange?.(open);
    if (open) {
      setNavCollapsed((cur) => {
        if (navBefore.current === null) navBefore.current = cur;
        return true;
      });
    } else if (navBefore.current !== null) {
      setNavCollapsed(navBefore.current);
      navBefore.current = null;
    }
  }, [onPreviewChange]);
  useEffect(() => {
    const show = () => setActive(true);
    window.addEventListener(OPEN_ARTIFACT_EVENT, show);
    return () => window.removeEventListener(OPEN_ARTIFACT_EVENT, show);
  }, []);
  return (
    <>
      <span data-testid="nav">{navCollapsed ? "collapsed" : "expanded"}</span>
      <button data-testid="hide" onClick={() => setActive(false)} />
      <button data-testid="show" onClick={() => setActive(true)} />
      <RightRail
        active={active}
        sessionId="s1"
        refreshKey={0}
        toolNames={[]}
        todo={[]}
        running={false}
        onPreviewChange={onPreview}
      />
    </>
  );
}

const viewerOpen = (container: HTMLElement) =>
  !!container.querySelector("aside.right-rail.artifact-mode");

describe("RightRail hidden while a preview is open (#135)", () => {
  it("reports the preview closed when the rail is hidden", async () => {
    const onPreviewChange = vi.fn();
    const { getByTestId } = render(<Shell initialActive onPreviewChange={onPreviewChange} />);
    await act(async () => openChip());
    expect(onPreviewChange).toHaveBeenLastCalledWith(true);

    await act(async () => getByTestId("hide").click());
    expect(onPreviewChange).toHaveBeenCalledTimes(2);
    expect(onPreviewChange).toHaveBeenLastCalledWith(false);
  });

  it("restores the left nav the preview collapsed", async () => {
    const { getByTestId } = render(<Shell initialActive />);
    await act(async () => openChip());
    expect(getByTestId("nav").textContent).toBe("collapsed");

    await act(async () => getByTestId("hide").click());
    expect(getByTestId("nav").textContent).toBe("expanded");
  });

  it("a chip clicked while the rail is hidden still opens that artifact once shown", async () => {
    const onPreviewChange = vi.fn();
    const { container } = render(<Shell initialActive={false} onPreviewChange={onPreviewChange} />);
    await act(async () => {});
    expect(container.querySelector("aside.right-rail")).toBeNull();

    await act(async () => openChip());
    expect(viewerOpen(container)).toBe(true);
    expect(onPreviewChange).toHaveBeenLastCalledWith(true);
  });

  it("shows an empty viewer after hide -> show: the selection is cleared, not just hidden", async () => {
    const { container, getByTestId } = render(<Shell initialActive />);
    await act(async () => openChip());
    expect(viewerOpen(container)).toBe(true);

    await act(async () => getByTestId("hide").click());
    await act(async () => getByTestId("show").click());
    expect(container.querySelector("aside.right-rail")).not.toBeNull();
    expect(viewerOpen(container)).toBe(false);
  });

  it("a content read that lands after hide does not refill the viewer", async () => {
    let resolveRead: (v: any) => void = () => {};
    vi.mocked(readArtifact).mockImplementationOnce(
      () => new Promise((resolve) => { resolveRead = resolve; }) as any,
    );
    const { container, getByTestId } = render(<Shell initialActive />);
    await act(async () => openChip("late.md"));
    expect(viewerOpen(container)).toBe(true);

    await act(async () => getByTestId("hide").click());
    await act(async () => resolveRead({ ok: true, path: "late.md", kind: "markdown", content: "LATE-CONTENT" }));
    await act(async () => getByTestId("show").click());
    expect(viewerOpen(container)).toBe(false);
    expect(container.textContent).not.toContain("LATE-CONTENT");
  });
});
