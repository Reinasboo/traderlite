import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppConfig } from "../config.js";

export function requireDashboardAuth(config: AppConfig, request: IncomingMessage, response: ServerResponse): boolean {
  if (!config.dashboard.auth_enabled) {
    return true;
  }

  if (!config.dashboard.password) {
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "dashboard authentication is enabled but no password is configured" }));
    return false;
  }

  const expectedUser = config.dashboard.username || "admin";
  const expectedPassword = config.dashboard.password;
  const header = request.headers.authorization;
  const credentials = parseBasicAuth(header);

  if (!credentials || !safeEqual(credentials.username, expectedUser) || !safeEqual(credentials.password, expectedPassword)) {
    response.writeHead(401, {
      "content-type": "application/json",
      "www-authenticate": 'Basic realm="Trader Lite Monitor", charset="UTF-8"'
    });
    response.end(JSON.stringify({ error: "authentication required" }));
    return false;
  }

  return true;
}

export function parseBasicAuth(header: string | undefined): { username: string; password: string } | null {
  if (!header?.startsWith("Basic ")) {
    return null;
  }

  try {
    const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");
    const splitAt = decoded.indexOf(":");
    if (splitAt < 0) {
      return null;
    }

    return {
      username: decoded.slice(0, splitAt),
      password: decoded.slice(splitAt + 1)
    };
  } catch {
    return null;
  }
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}
