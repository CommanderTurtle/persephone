import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginRequest,
  configureTelemetry,
  isTelemetryEnabled,
  markOnline,
  markStopping,
  messageLabel,
  messageSummary,
  parseTelemetrySnapshot,
  type TelemetrySnapshot,
} from "../src/telemetry.ts";

const originalDir = process.env.PERSEPHONE_TELEMETRY_DIR;
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "persephone-telemetry-"));
  tempDirs.push(dir);
  return dir;
}

function readSnapshot(dir: string): TelemetrySnapshot {
  return JSON.parse(readFileSync(join(dir, "status.json"), "utf-8")) as TelemetrySnapshot;
}

afterEach(() => {
  if (originalDir === undefined) delete process.env.PERSEPHONE_TELEMETRY_DIR;
  else process.env.PERSEPHONE_TELEMETRY_DIR = originalDir;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("telemetry lifecycle", () => {
  test("does nothing when telemetry directory is unset", () => {
    delete process.env.PERSEPHONE_TELEMETRY_DIR;
    configureTelemetry({ id: "ozbot", kind: "discord-public", model: "muse/m1" });
    expect(isTelemetryEnabled()).toBe(false);
    const request = beginRequest({ source: "message", label: "message" });
    request.finish("completed");
    markOnline();
    expect(() => markStopping()).not.toThrow();
  });

  test("prefers explicit dirOverride over env var", () => {
    const dir = tempDir();
    process.env.PERSEPHONE_TELEMETRY_DIR = join(dir, "unused");
    const overrideDir = join(dir, "explicit");
    configureTelemetry({ id: "ozbot", kind: "discord-public", model: "muse/m1" }, overrideDir);
    expect(isTelemetryEnabled()).toBe(true);
    expect(readSnapshot(overrideDir).profile.id).toBe("ozbot");
  });

  test("records active and completed requests with totals and durations", () => {
    const dir = tempDir();
    process.env.PERSEPHONE_TELEMETRY_DIR = dir;
    configureTelemetry({ id: "ozbot", kind: "discord-public", model: "muse/m1" });

    let snapshot = readSnapshot(dir);
    expect(snapshot.phase).toBe("starting");
    expect(snapshot.connector).toBe("connecting");
    expect(snapshot.totals.received).toBe(0);

    markOnline();
    const request = beginRequest({
      source: "message",
      label: "/status",
      sender: "Alice",
      room: "1528919988843446392",
      summary: "check   the status https://user:pass@example.com/x",
    });
    snapshot = readSnapshot(dir);
    expect(snapshot.phase).toBe("online");
    expect(snapshot.connector).toBe("ready");
    expect(snapshot.active).toBe(1);
    expect(snapshot.totals.received).toBe(1);
    expect(snapshot.recent[0]?.status).toBe("active");
    expect(snapshot.recent[0]?.summary).toBe("check the status https://[redacted]@example.com/x");

    request.finish("completed");
    request.finish("failed");
    snapshot = readSnapshot(dir);
    expect(snapshot.active).toBe(0);
    expect(snapshot.totals.received).toBe(1);
    expect(snapshot.totals.completed).toBe(1);
    expect(snapshot.totals.failed).toBe(0);
    expect(snapshot.recent[0]?.status).toBe("completed");
    expect(snapshot.recent[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("keeps the newest fifty requests while totals keep counting", () => {
    const dir = tempDir();
    process.env.PERSEPHONE_TELEMETRY_DIR = dir;
    configureTelemetry({ id: "ozbot", kind: "discord-public", model: "muse/m1" });
    for (let i = 0; i < 55; i += 1) {
      const request = beginRequest({ source: "slash", label: `/cmd-${i}` });
      request.finish("completed");
    }
    const snapshot = readSnapshot(dir);
    expect(snapshot.recent).toHaveLength(50);
    expect(snapshot.recent[0]?.label).toBe("/cmd-54");
    expect(snapshot.recent[49]?.label).toBe("/cmd-5");
    expect(snapshot.totals.received).toBe(55);
    expect(snapshot.totals.completed).toBe(55);
  });

  test("carries totals forward and marks interrupted requests on restart", () => {
    const dir = tempDir();
    process.env.PERSEPHONE_TELEMETRY_DIR = dir;
    configureTelemetry({ id: "ozbot", kind: "discord-public", model: "muse/m1" });
    const done = beginRequest({ source: "slash", label: "/status" });
    done.finish("completed");
    beginRequest({ source: "message", label: "message", summary: "still running" });

    configureTelemetry({ id: "ozbot", kind: "discord-public", model: "muse/m1" });
    const snapshot = readSnapshot(dir);
    expect(snapshot.totals.received).toBe(2);
    expect(snapshot.totals.completed).toBe(1);
    expect(snapshot.totals.failed).toBe(1);
    expect(snapshot.active).toBe(0);
    expect(snapshot.recent[0]?.status).toBe("failed");
    expect(snapshot.recent[0]).not.toHaveProperty("sender");
    expect(snapshot.recent[0]).not.toHaveProperty("room");
    expect(snapshot.recent[0]?.detail).toBe("Interrupted by restart");
    expect(snapshot.phase).toBe("starting");
  });

  test("stops active requests and leaves a stopping phase", () => {
    const dir = tempDir();
    process.env.PERSEPHONE_TELEMETRY_DIR = dir;
    configureTelemetry({ id: "ozbot", kind: "discord-public", model: "muse/m1" });
    markOnline();
    beginRequest({ source: "message", label: "message", summary: "long task" });
    markStopping();
    const snapshot = readSnapshot(dir);
    expect(snapshot.phase).toBe("stopping");
    expect(snapshot.active).toBe(0);
    expect(snapshot.totals.stopped).toBe(1);
    expect(snapshot.recent[0]?.status).toBe("stopped");
  });
});

describe("telemetry boundary", () => {
  test("labels commands and scrubs summaries", () => {
    expect(messageLabel("  /Status now")).toBe("/status");
    expect(messageLabel("hello /status")).toBe("message");
    expect(messageLabel("/")).toBe("message");
    expect(messageSummary("a\n\n b   c")).toBe("a b c");
    expect(messageSummary("x".repeat(100))).toHaveLength(80);
  });

  test("rejects corrupt or mismatched snapshots", () => {
    const dir = tempDir();
    process.env.PERSEPHONE_TELEMETRY_DIR = dir;
    configureTelemetry({ id: "ozbot", kind: "discord-public", model: "muse/m1" });
    const valid = readSnapshot(dir);
    expect(parseTelemetrySnapshot(valid)).toEqual(valid);
    expect(parseTelemetrySnapshot({ ...valid, version: 2 })).toBeNull();
    expect(parseTelemetrySnapshot({ ...valid, phase: "broken" })).toBeNull();
    expect(parseTelemetrySnapshot({ ...valid, totals: { ...valid.totals, received: "many" } })).toBeNull();
    expect(parseTelemetrySnapshot({ ...valid, recent: [{ id: "x" }] })).toBeNull();
    expect(parseTelemetrySnapshot(null)).toBeNull();
  });
});
