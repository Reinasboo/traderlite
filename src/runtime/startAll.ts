import { spawn, type ChildProcess } from "node:child_process";

const { JUPITER_PRIVATE_KEY, HELIUS_RPC_URL, JUPITER_API_KEY, GMGN_PRIVATE_KEY, ...dashboardEnv } = process.env;
const dashboard = spawn("node", ["dist/src/server/index.js"], { stdio: "inherit", env: dashboardEnv });
let worker: ChildProcess | undefined;
let workerRestartTimer: NodeJS.Timeout | undefined;
let workerRestartDelayMs = 1_000;
let shuttingDown = false;

dashboard.on("error", (error) => console.error("dashboard process error", error));
dashboard.on("exit", (code, signal) => {
  if (signal) console.error(`dashboard exited from signal ${signal}`);
  else if (code && code !== 0) console.error(`dashboard exited with code ${code}`);
  shutdown(code ?? 1);
});

function spawnWorker(): void {
  if (shuttingDown) return;
  worker = spawn("node", ["dist/src/worker/index.js"], { stdio: "inherit", env: process.env });
  const current = worker;
  current.on("error", (error) => console.error("Telegram worker process error", error));
  current.on("exit", (code, signal) => {
    if (worker !== current) return;
    worker = undefined;
    if (signal) console.error(`Telegram worker exited from signal ${signal}`);
    else if (code && code !== 0) console.error(`Telegram worker exited with code ${code}`);
    if (shuttingDown) return;
    console.error(`Telegram worker stopped; restarting in ${workerRestartDelayMs}ms.`);
    const delay = workerRestartDelayMs;
    workerRestartDelayMs = Math.min(workerRestartDelayMs * 2, 60_000);
    workerRestartTimer = setTimeout(() => {
      workerRestartTimer = undefined;
      spawnWorker();
    }, delay);
  });
}

spawnWorker();

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

function shutdown(code: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  if (workerRestartTimer) clearTimeout(workerRestartTimer);
  for (const child of [dashboard, worker]) {
    if (child && !child.killed) child.kill("SIGTERM");
  }
  setTimeout(() => process.exit(code), 500).unref();
}
