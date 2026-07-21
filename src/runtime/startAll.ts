import { spawn } from "node:child_process";

const children = [
  spawn("node", ["dist/src/server/index.js"], { stdio: "inherit", env: process.env }),
  spawn("node", ["dist/src/worker/index.js"], { stdio: "inherit", env: process.env })
];

for (const child of children) {
  child.on("exit", (code, signal) => {
    if (signal) {
      console.error(`child exited from signal ${signal}`);
    } else if (code && code !== 0) {
      console.error(`child exited with code ${code}`);
    }

    shutdown(code ?? 1);
  });
}

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

function shutdown(code: number): void {
  for (const child of children) {
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  }

  setTimeout(() => process.exit(code), 500).unref();
}
