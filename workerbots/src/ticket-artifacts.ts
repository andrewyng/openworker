import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { Json } from "@openworkerai/harness-sdk";

export const maxArtifactBytes = 1024 * 1024;
export type TicketArtifact = {
  id: string;
  card: string;
  filename: string;
  previewUrl?: string;
  caption: string;
  mediaType: string;
  agent: string;
  assignmentRef?: string;
  sha?: string;
  time: string;
};

export function artifactBytes(value: Json | undefined): Buffer | undefined {
  if (typeof value !== "string" || !value || value.length > Math.ceil(maxArtifactBytes / 3) * 4) return;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length <= maxArtifactBytes && bytes.toString("base64") === value) return bytes;
}

export function artifactMediaType(body: Buffer): string {
  if (body.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (body.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(body.toString("ascii", 0, 6))) return "image/gif";
  if (body.toString("ascii", 0, 4) === "RIFF" && body.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return "application/octet-stream";
}

/** Read from the canonical, assignment-specific staging directory before forwarding bytes to the Board. */
export async function readEvidenceFile(directory: string, filename: unknown): Promise<Buffer> {
  if (typeof filename !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,159}$/.test(filename))
    throw new Error("Invalid evidence filename.");
  const source = join(directory, filename);
  if (await realpath(source) !== source) throw new Error("Invalid evidence path.");
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > maxArtifactBytes)
      throw new Error("Invalid evidence file.");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!read.bytesRead) throw new Error("Evidence file changed while reading.");
      offset += read.bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}
