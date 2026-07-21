import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { loadConfig } from "../config.js";

const config = loadConfig();
const client = new TelegramClient(
  new StringSession(config.telegram.session),
  config.telegram.api_id,
  config.telegram.api_hash,
  { connectionRetries: 5 }
);

await client.start({
  phoneNumber: async () => promptValue("Telegram phone number"),
  password: async () => promptValue("Telegram 2FA password"),
  phoneCode: async () => promptValue("Telegram login code"),
  onError: (error) => console.error(error)
});

const dialogs = await client.getDialogs({});
console.table(dialogs.map((dialog) => ({
  title: dialog.title,
  id: dialog.id?.toString(),
  entityClass: dialog.entity?.className
})));

await client.disconnect();

async function promptValue(label: string): Promise<string> {
  process.stdout.write(`${label}: `);
  return new Promise((resolve) => {
    process.stdin.once("data", (data) => resolve(data.toString().trim()));
  });
}
