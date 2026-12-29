// Compile against the emitted declarations, as applications importing the SDK do.
import type { Harness, RunResult } from "../dist/index.js";

export const previousResult: RunResult = {
  status: "completed",
  finalOutput: "ok",
  interruptions: [],
  submissionId: null,
  cursor: 0,
  board: null,
};

export const resultWithTurn: RunResult = { ...previousResult, turnId: "turn-1" };
export const resultWithoutTurn: RunResult = { ...previousResult, turnId: null };

export async function readHealth(harness: Harness): Promise<Record<string, unknown>> {
  const report = await harness.observability.health();
  const recordingEnabled: boolean = report.recording_enabled;
  return report;
}
