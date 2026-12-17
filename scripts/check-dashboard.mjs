import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";

const browser = await chromium.launch();
const server = spawn(process.execPath, ["dist/src/server/index.js"], {
  env: {
    ...process.env,
    CONFIG_PATH: "config.example.yaml",
    CONFIG_YAML: "",
    DATABASE_PATH: ":memory:",
    GMGN_DRY_RUN: "true",
    DASHBOARD_HOST: "127.0.0.1",
    DASHBOARD_AUTH_ENABLED: "false",
    PORT: "0",
  },
});
const errors = [];
try {
  const [chunk] = await once(server.stdout, "data", {
    signal: AbortSignal.timeout(10000),
  });
  const url = String(chunk).match(/http:\/\/127.0.0.1:\d+/)[0];
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  const snap = async (name) => {
    if (process.env.DASHBOARD_SCREENSHOTS)
      await page.screenshot({ path: "dist/" + name + ".png", fullPage: true });
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
      name,
    );
  };
  const base = await (await page.request.get(url + "/api/monitor")).json();
  await page.goto(url);
  await page.getByText("No open positions").waitFor();
  assert.equal(await page.locator(".big").textContent(), "\u2014");
  await snap("empty");
  const records = ["solana", "base", "ethereum"].map((chain, i) => ({
    id: i + 1,
    chain,
    contract: "Mint2026abcdefghij12345" + i,
    traderUsername: ["Nova", "Cass", "Yuri"][i],
    entryPriceUsd: 0.002,
    currentPriceUsd: 0.003,
    pnlUsd: [120, -14, 33][i],
    pnlPct: [50, -16, 45][i],
    investmentUsd: 200,
    remainingPct: 100,
  }));
  const events = [
    "trade_executed",
    "message_observed",
    "exit_executed",
    "trade_failed",
    "message_observed",
  ].map((type, i) => ({
    type,
    created_at: Date.now() - i * 90000,
    payload_json: JSON.stringify({
      sender: { username: "Cass" },
      textPreview:
        i === 1 ? "<script>blocked</script>" : "Mint2026abcdefghij123451",
    }),
  }));
  const history = [18, -8, 45, -17, 30, 15, 18].map((usd, i) => ({
    day: new Date(Date.now() - (6 - i) * 86400000).toISOString().slice(0, 10),
    usd,
  }));
  await page.route("**/api/monitor", (route) =>
    route.fulfill({
      json: {
        ...base,
        bot: { ...base.bot, online: true },
        open: records,
        openPositions: 3,
        todayTrades: 6,
        events,
        history,
      },
    }),
  );
  await page.locator("#refresh").click();
  await page.getByText("Worker online").waitFor();
  await page.locator("#pause").click();
  await page.mouse.move(0, 0);
  await snap("populated");
  await page.getByText("30D").click();
  await page.getByText("Cumulative over 30 days, UTC").waitFor();
  await page.locator("#chain").selectOption("base");
  assert.equal(await page.locator("tbody tr").count(), 1);
  await page.locator("#query").fill("missing");
  await page.getByText("No matches").waitFor();
  await page.locator("#query").fill("");
  const opener = page.locator("tbody button").first();
  await opener.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("dialog").waitFor();
  await page.keyboard.press("Escape");
  assert(await opener.evaluate((el) => document.activeElement === el));
  await page.locator("#chain").selectOption("");
  assert.equal(await page.locator("tbody tr").count(), 3);
  await page.setViewportSize({ width: 390, height: 844 });
  await snap("mobile");
  await page.locator("#theme").click();
  await page.locator("#profile").selectOption("1");
  for (const name of ["Execution", "Sources", "Activity", "Overview"]) {
    await page.getByRole("link", { name, exact: true }).click();
    await page
      .getByRole("heading", {
        name: name === "Overview" ? "Portfolio" : name,
        exact: true,
      })
      .waitFor();
    await snap("light-" + name);
  }
  await page.setViewportSize({ width: 320, height: 700 });
  await snap("narrow");
  assert.deepEqual(errors, []);
  console.log(
    "Dashboard interaction, content safety and viewport checks passed",
  );
} finally {
  server.kill();
  await browser.close();
}
