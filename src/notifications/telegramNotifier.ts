import type { TelegramClient } from "telegram";
import type { AppConfig } from "../config.js";

export class TelegramNotifier {
  private client?: TelegramClient;

  constructor(private readonly config: AppConfig) {}

  setClient(client: TelegramClient): void {
    this.client = client;
  }

  async send(title: string, fields: Record<string, unknown> = {}): Promise<void> {
    const telegram = this.config.notifications.telegram;
    if (!telegram.enabled || !telegram.chat_id || !this.client) {
      return;
    }

    const lines = [`${title}`];
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || value === null || value === "") {
        continue;
      }
      lines.push(`${label(key)}: ${String(value)}`);
    }

    try {
      await this.client.sendMessage(telegram.chat_id, { message: lines.join("\n") });
    } catch (error) {
      console.error("telegram notification failed", error instanceof Error ? error.message : String(error));
    }
  }
}

function label(key: string): string {
  return key.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}
