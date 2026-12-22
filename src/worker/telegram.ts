import { TelegramClient, utils } from "telegram";
import { NewMessage } from "telegram/events/index.js";
import { StringSession } from "telegram/sessions/index.js";
import type { EntityLike } from "telegram/define.js";
import type { AppConfig } from "../config.js";

export type TelegramMessageHandler = (message: {
  id: string;
  chatId: string;
  text: string;
  messageAt?: number;
  sender: {
    username?: string;
    telegramId?: string;
    displayName?: string;
  };
  receivedAt: number;
}) => Promise<void>;

export type TelegramObservedMessage = Parameters<TelegramMessageHandler>[0];

export async function startTelegramListener(config: AppConfig, handler: TelegramMessageHandler): Promise<TelegramClient> {
  const client = new TelegramClient(
    new StringSession(config.telegram.session),
    config.telegram.api_id,
    config.telegram.api_hash,
    { connectionRetries: 10 }
  );

  await client.start({
    phoneNumber: async () => promptValue("Telegram phone number"),
    password: async () => promptValue("Telegram 2FA password"),
    phoneCode: async () => promptValue("Telegram login code"),
    onError: (error) => console.error(error)
  });

  if (config.telegram.session.trim()) {
    console.log("Telegram session loaded from environment.");
  } else {
    console.log("Telegram session:", client.session.save());
  }

  const enabledChatIds = await resolveEnabledChats(client, config);

  client.addEventHandler(async (event) => {
    try {
      const message = event.message;
      const chatId = String(message.chatId ?? "");
      if (!enabledChatIds.has(chatId)) return;
      await handler(await observedMessageFromTelegram(message));
    } catch (error) {
      console.error("Telegram message handler failed:", error);
    }
  }, new NewMessage({}));

  return client;
}

export async function resolveEnabledChats(client: TelegramClient, config: AppConfig): Promise<Set<string>> {
  const chatFilters = await resolveChatFilters(client, config);
  const enabledChatIds = new Set<string>();
  for (const chat of chatFilters) {
    if (/^-?\d+$/.test(String(chat))) enabledChatIds.add(normalizeChatId(String(chat)));
    else enabledChatIds.add(utils.getPeerId(await client.getEntity(chat)));
  }

  return enabledChatIds;
}

export async function readRecentGroupMessages(client: TelegramClient, config: AppConfig, limitPerGroup = 200): Promise<TelegramObservedMessage[]> {
  const chatFilters = await resolveEnabledChats(client, config);
  const messages: TelegramObservedMessage[] = [];

  for (const chat of chatFilters) {
    try {
      const recent = await client.getMessages(chat, { limit: limitPerGroup });
      for (const message of recent) {
        if (String(message.chatId) === chat) messages.push(await observedMessageFromTelegram(message));
      }
    } catch (error) {
      console.error("Telegram history read failed:", error instanceof Error ? error.message : String(error));
    }
  }

  return messages.sort((a, b) => Number(a.id) - Number(b.id));
}

async function observedMessageFromTelegram(message: {
  id?: unknown;
  chatId?: unknown;
  senderId?: { toString(): string };
  date?: unknown;
  message?: string;
  getSender(): Promise<unknown>;
}): Promise<TelegramObservedMessage> {
  const receivedAt = Date.now();
  const sender = (await message.getSender()) ?? {};
  const senderLike = sender as { username?: string; firstName?: string; lastName?: string; id?: { toString(): string } };

  return {
    id: String(message.id),
    chatId: String(message.chatId ?? ""),
    text: message.message ?? "",
    messageAt: messageDateMs(message.date),
    sender: {
      username: senderLike.username,
      telegramId: senderLike.id?.toString() ?? message.senderId?.toString(),
      displayName: [senderLike.firstName, senderLike.lastName].filter(Boolean).join(" ") || undefined
    },
    receivedAt
  };
}

function isResolvableChatFilter(id: string | number): boolean {
  if (typeof id === "number") return true;
  const trimmed = id.trim();
  return /^-?\d+$/.test(trimmed) || trimmed.startsWith("@") || trimmed.startsWith("https://t.me/") || trimmed.startsWith("t.me/");
}

async function resolveChatFilters(client: TelegramClient, config: AppConfig): Promise<EntityLike[]> {
  const enabledGroups = config.telegram.groups.filter((group) => group.enabled);
  const directFilters = enabledGroups.map((group) => group.id).filter(isResolvableChatFilter) as EntityLike[];
  const titleFilters = enabledGroups.filter((group) => !isResolvableChatFilter(group.id));

  if (titleFilters.length === 0) {
    return directFilters;
  }

  const dialogs = await client.getDialogs({});
  const resolvedByTitle = titleFilters.flatMap((group) => {
    const wanted = normalizeTitle(group.title ?? String(group.id));
    const matches = dialogs.filter((dialog) => normalizeTitle(dialog.title ?? "") === wanted);

    if (matches.length === 0) {
      console.warn(`Could not resolve private Telegram group "${group.title ?? group.id}" from dialogs. Run npm run telegram:dialogs and use its numeric id.`);
      return [];
    }

    if (matches.length > 1) {
      console.warn(`Multiple Telegram dialogs matched "${group.title ?? group.id}". Run npm run telegram:dialogs and use the numeric id.`);
      return [];
    }

    console.log(`Resolved private Telegram group "${matches[0].title}" for monitoring.`);
    return [(matches[0].entity ?? matches[0].id) as EntityLike];
  });

  return [...directFilters, ...resolvedByTitle];
}

function normalizeTitle(title: string): string {
  return title.replace(/[’‘]/g, "'").trim().toLowerCase();
}

function normalizeChatId(chatId: string): string {
  const trimmed = chatId.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("-100")) return trimmed;
  if (/^\d+$/.test(trimmed)) return `-100${trimmed}`;
  return trimmed.toLowerCase();
}

function messageDateMs(date: unknown): number | undefined {
  if (typeof date === "number") {
    return date > 1_000_000_000_000 ? date : date * 1000;
  }

  if (date instanceof Date) {
    return date.getTime();
  }

  return undefined;
}

async function promptValue(label: string): Promise<string> {
  process.stdout.write(`${label}: `);
  return new Promise((resolve) => {
    process.stdin.once("data", (data) => resolve(data.toString().trim()));
  });
}
