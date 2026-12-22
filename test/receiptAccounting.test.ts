import { expect, it } from "vitest";
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { walletDelta } from "../src/worker/receipts.js";
import { TraderDatabase } from "../src/store/database.js";
import type { TradeIntent } from "../src/domain.js";
import { evaluateExit } from "../src/strategy/exitStrategy.js";

function receipt(close = false, payer = "wallet") {
  const accounts = ["wallet","ata","route","other"];
  const rows = accounts.slice(1).map((mint,i) => ({
    owner: i === 2 ? "someone" : "wallet", mint, accountIndex:i+1,
    uiTokenAmount:{amount: i === 0 ? "10" : "0", decimals:0}
  }));
  const instructions = accounts.slice(1).map(account => close
    ? {program:"spl-token",parsed:{type:"closeAccount",info:{account,destination:payer}}}
    : {program:"system",parsed:{type:"createAccount",info:{source:payer,newAccount:account,lamports:1000}}});
  return {blockTime:123,slot:10,transaction:{signatures:["tx"],message:{instructions:[],
    accountKeys:accounts.map(key => ({signer:key === "wallet",pubkey:{toBase58:()=>key}}))}},
    meta:{err:null,logMessages:["Instruction: Swap"],innerInstructions:[{instructions}],
      preBalances:close ? [10000,1000,1000,1000] : [10000,0,0,0],
      postBalances:close ? [18000,0,0,0] : [2000,1000,1000,1000],
      preTokenBalances:close ? rows : [],postTokenBalances:close ? [] : rows}
  } as unknown as ParsedTransactionWithMeta;
}

it("removes only wallet-funded deposits and wallet-directed refunds from swap cash flows", () => {
  expect(walletDelta(receipt(),"wallet","ata")?.lamports).toBe(-6000);
  expect(walletDelta(receipt(true),"wallet","ata")?.lamports).toBe(6000);
  expect(walletDelta(receipt(false,"sponsor"),"wallet","ata")?.lamports).toBe(-8000);
  expect(walletDelta(receipt(true,"someone"),"wallet","ata")?.lamports).toBe(8000);
});

it("applies one cleanup credit across several deposits and keeps exits on the corrected basis", () => {
  const db = new TraderDatabase(":memory:");
  db.openPosition({token:{chain:"solana",contract:"ata"},trader:{},amount:"0.06 SOL",exitStrategy:{
    stop_loss_pct:-60,first_take_profit_multiple:4,take_profit_sell_pct:60
  }} as TradeIntent, 2, "tx", 10, false, "wallet");
  const deposits = walletDelta(receipt(),"wallet","ata")!.deposits;
  const buy = {signature:"tx",slot:10,quantity:10,at:1,lamports:-6000,usd:-10,deposits};
  for(let n=0;n<2;n++) db.settleReceipts(db.openPositions()[0],[buy],10);
  const refund = walletDelta(receipt(true),"wallet","ata")!.deposits;
  for(let n=0;n<2;n++) db.recordRefund("wallet","cleanup",11,refund,1800);
  expect(db.accountSummary()).toEqual({funded:2000,returned:2000,net:1800,cleanupCost:200});
  expect(db.pendingDeposits("wallet")).toHaveLength(0);
  const p = db.openPositions()[0];
  expect(p.entryPriceUsd).toBe(1);
  expect(evaluateExit(p,{priceUsd:4} as never,{} as never)?.reason).toBe("first_take_profit");
  expect(evaluateExit(p,{priceUsd:0.5} as never,{} as never)).toBeNull();
  db.close();
});
