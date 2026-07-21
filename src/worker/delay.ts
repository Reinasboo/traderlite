export function resolveDelay(delay: number | "random"): number {
  if (delay === "random") {
    return Math.floor(Math.random() * 1000);
  }

  return delay;
}

export async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}
