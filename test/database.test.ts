import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DetectedToken } from "../src/domain.js";
import { TraderDatabase } from "../src/store/database.js";

const token: DetectedToken = {
  chain: "solana",
  contract: "7thY5PzYdH311NXYE6mecBjUs7wcosk1bWw2qfH4pump",
  source: "raw",
  original: "7thY5PzYdH311NXYE6mecBjUs7wcosk1bWw2qfH4pump"
};

describe("TraderDatabase token reservations", () => {
  it("blocks retrying a token after a failed reservation", () => {
    const dir = mkdtempSync(join(tmpdir(), "trader-lite-"));
    let db: TraderDatabase | undefined;
    try {
      db = new TraderDatabase(join(dir, "test.sqlite"));
      expect(db.reserveToken(token, "1")).toBe(true);
      db.markTokenReservation(token, "failed", undefined, "infra failure");
      expect(db.reserveToken(token, "2")).toBe(false);
    } finally {
      db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks retrying a token after it is marked bought", () => {
    const dir = mkdtempSync(join(tmpdir(), "trader-lite-"));
    let db: TraderDatabase | undefined;
    try {
      db = new TraderDatabase(join(dir, "test.sqlite"));
      expect(db.reserveToken(token, "1")).toBe(true);
      db.markTokenReservation(token, "bought", "tx");
      expect(db.reserveToken(token, "2")).toBe(false);
    } finally {
      db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks retrying a token after it is marked rejected", () => {
    const dir = mkdtempSync(join(tmpdir(), "trader-lite-"));
    let db: TraderDatabase | undefined;
    try {
      db = new TraderDatabase(join(dir, "test.sqlite"));
      expect(db.reserveToken(token, "1")).toBe(true);
      db.markTokenReservation(token, "rejected", undefined, "Market cap too high.");
      expect(db.reserveToken(token, "2")).toBe(false);
    } finally {
      db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
