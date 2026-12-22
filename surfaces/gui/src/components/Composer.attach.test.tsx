// Files the composer cannot attach must say so instead of vanishing (#316).
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Composer } from "./Composer";

const props = {
  mode: "interactive",
  model: "gpt-5.6-sol",
  running: false,
  connected: true,
  sessionId: "s1",
  onSend: vi.fn(),
  onInterrupt: vi.fn(),
  onModeChange: vi.fn(),
  onModelChange: vi.fn(),
};

const pick = (files: File[]) => {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files } });
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Composer attachments", () => {
  it("shows a notice for a file type it cannot attach", async () => {
    render(<Composer {...props} />);
    pick([new File(["PK"], "report.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })]);
    await waitFor(() => expect(screen.getByTestId("attach-notice").textContent).toContain("report.docx"));
    expect(screen.queryByText("report.docx")).toBeNull(); // no chip
  });

  it("shows a notice for a text file over the size limit", async () => {
    render(<Composer {...props} />);
    const big = new File(["x"], "huge.log", { type: "text/plain" });
    Object.defineProperty(big, "size", { value: 11 * 1024 * 1024 });
    pick([big]);
    await waitFor(() => expect(screen.getByTestId("attach-notice").textContent).toContain("huge.log"));
    expect(screen.queryByText("huge.log")).toBeNull(); // no chip
  });

  it("attaches a supported file without a notice", async () => {
    render(<Composer {...props} />);
    pick([new File(["hello"], "notes.txt", { type: "text/plain" })]);
    await waitFor(() => expect(screen.getByText("notes.txt")).toBeTruthy());
    expect(screen.queryByTestId("attach-notice")).toBeNull();
  });

  it("keeps every rejection reason when one drop mixes rejected and accepted files", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline"))); // PDF limits fall back to 10 MB
    render(<Composer {...props} />);
    const bigPdf = new File(["%PDF"], "scan.pdf", { type: "application/pdf" });
    Object.defineProperty(bigPdf, "size", { value: 11 * 1024 * 1024 });
    pick([new File(["PK"], "report.docx"), bigPdf, new File(["hello"], "notes.txt", { type: "text/plain" })]);
    await waitFor(() => expect(screen.getByText("notes.txt")).toBeTruthy());
    const notice = screen.getByTestId("attach-notice").textContent ?? "";
    expect(notice).toContain("report.docx");
    expect(notice).toContain("scan.pdf");
    expect(notice).toContain("MB limit"); // the PDF keeps its own reason
    expect(screen.queryByText("report.docx")).toBeNull();
    expect(screen.queryByText("scan.pdf")).toBeNull();
  });
});
