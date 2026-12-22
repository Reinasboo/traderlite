import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DetectedToken } from "../src/domain.js";
import { TraderDatabase } from "../src/store/database.js";
import { matchManualSales } from "../src/worker/manualClose.js";
import type { TradeIntent } from "../src/domain.js";

it("reconciles partial and full wallet sales once with fees and actual fill times", () => {
  const db = new TraderDatabase(":memory:");
  const intent = {token, trader:{}, amount:"0.06 SOL", messageId:"test", exitStrategy:{}, slippageBps:2000,priorityFee:"0.001 SOL"} as TradeIntent;
  db.recordTrade(intent,"bought","buy");
  const id = db.openPosition(intent, 20, "buy", 10, false, "wallet");
  const row = {wallet:"wallet", token:{address:token.contract}, timestamp:1700000000, gas_usd:1};
  const rows = [{...row,event_type:"buy",tx_hash:"buy",token_amount:10,cost_usd:99},
    {...row,event_type:"sell",tx_hash:"one",token_amount:4,cost_usd:61}];
  const [p] = db.openPositions();
  expect(matchManualSales(p,0,rows,new Set())).toBeUndefined();
  db.walletReview(id,"Pending");
  expect(db.monitoringSnapshot().open[0].walletReview).toBe("Pending");
  const first = matchManualSales(p,6,rows,new Set())!;
  db.applyManualSales(p,6,first.entry,first.fills);
  const [remaining] = db.openPositions();
  expect(remaining).toMatchObject({remainingPct:60,realizedPnlUsd:20,entryPriceUsd:10});
  expect(db.monitoringSnapshot().open[0].lastExitReason).toBe("external_sell");
  expect(matchManualSales(remaining,2,rows,db.recordedSales(id))).toBeUndefined();
  rows.push({...row,event_type:"sell",tx_hash:"two",token_amount:6,cost_usd:49,timestamp:1700000100});
  const last = matchManualSales(remaining,0,rows,db.recordedSales(id))!;
  db.applyManualSales(remaining,0,last.entry,last.fills);
  const snapshot = db.monitoringSnapshot();
  expect(snapshot.closed[0]).toMatchObject({lastExitReason:"manual_close",realizedPnlUsd:8,realizedPnlPct:8,closedAt:1700000100000});
  expect(snapshot.exits).toHaveLength(2);
  expect(snapshot.trades[0]).toMatchObject({last_exit:"manual_close", position_status:"closed"});
  db.close();
});

const token: DetectedToken = {
  chain: "solana",
  contract: "7thY5PzYdH311NXYE6mecBjUs7wcosk1bWw2qfH4pump",
  source: "raw",
  original: "7thY5PzYdH311NXYE6mecBjUs7wcosk1bWw2qfH4pump"
};

it("prices partial exits from wallet receipts and closes a manual sale exactly once", () => {
  const db = new TraderDatabase(":memory:");
  const intent = {token, trader:{}, amount:"0.06 SOL", messageId:"a",exitStrategy:{},slippageBps:2000,priorityFee:"0.001 SOL"} as TradeIntent;
  const id = db.openPosition(intent, 5, "buy", 10, false, "wallet");
  const buy = {signature:"buy",at:1000,quantity:10,lamports:-61000000,usd:-4};
  const sell = {signature:"tp",at:2000,quantity:-6,lamports:80000000,usd:5};
  const last = {signature:"manual",at:3000,quantity:-4,lamports:10000000,usd:0.6};
  db.recordExit(db.openPositions()[0],"first_take_profit",60,"tp",undefined,false,2000,true);
  expect(db.monitoringSnapshot().open[0].receiptPending).toBe(true);
  db.settleReceipts(db.pendingReceipts("wallet")[0],[buy,sell],4);
  const [p] = db.openPositions();
  expect(p.realizedPnlUsd).toBeCloseTo(2.6);
  expect(p.signalPriceUsd).toBe(5);
  expect(p.entryPriceUsd).toBeCloseTo(0.4);
  db.walletReview(id,"empty");
  const pending = db.pendingReceipts("wallet")[0];
  db.settleReceipts(pending,[buy,sell,last],0);
  db.settleReceipts(pending,[buy,sell,last],0);
  const snap = db.monitoringSnapshot();
  expect(snap.closed[0].realizedPnlSol).toBeCloseTo(0.029);
  expect(snap.closed[0].realizedPnlUsd).toBeCloseTo(1.6);
  expect(snap.closed[0].lastExitReason).toBe("manual_close");
  expect(snap.exits).toHaveLength(2);
  expect(db.pendingReceipts("wallet")).toEqual([]);
  db.close();
});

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
      db.markTokenReservation(token, "rejected", undefined, "Risk rejected.");
      expect(db.reserveToken(token, "2")).toBe(false);
    } finally {
      db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
