import { performance } from "node:perf_hooks";
import { detectTokens } from "../parser/tokenDetector.js";

const iterations = Number.parseInt(process.env.LATENCY_PROBE_ITERATIONS ?? "10000", 10);
const sampleMessages = [
  "ape this 4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump",
  "https://pump.fun/4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump",
  "base 0x1111111111111111111111111111111111111111",
  "no contract here, just chatter",
  "gmgn https://gmgn.ai/sol/token/4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump"
];

const timings: number[] = [];
let tokensDetected = 0;
const totalStartedAt = performance.now();

for (let index = 0; index < iterations; index += 1) {
  const message = sampleMessages[index % sampleMessages.length];
  const startedAt = performance.now();
  tokensDetected += detectTokens(message).length;
  timings.push(performance.now() - startedAt);
}

const totalMs = performance.now() - totalStartedAt;
timings.sort((a, b) => a - b);

function percentile(percent: number): number {
  const offset = Math.min(timings.length - 1, Math.floor((percent / 100) * timings.length));
  return timings[offset] ?? 0;
}

console.log(JSON.stringify({
  iterations,
  totalMs: Number(totalMs.toFixed(3)),
  averageParseMs: Number((totalMs / iterations).toFixed(6)),
  p50ParseMs: Number(percentile(50).toFixed(6)),
  p95ParseMs: Number(percentile(95).toFixed(6)),
  p99ParseMs: Number(percentile(99).toFixed(6)),
  tokensDetected
}, null, 2));
