import { describe, expect, it } from "vitest";
import { parseBasicAuth } from "../src/server/auth.js";

describe("parseBasicAuth", () => {
  it("parses basic auth credentials", () => {
    const header = `Basic ${Buffer.from("admin:secret").toString("base64")}`;
    expect(parseBasicAuth(header)).toEqual({ username: "admin", password: "secret" });
  });

  it("rejects missing or malformed headers", () => {
    expect(parseBasicAuth(undefined)).toBeNull();
    expect(parseBasicAuth("Bearer token")).toBeNull();
    expect(parseBasicAuth(`Basic ${Buffer.from("not-a-pair").toString("base64")}`)).toBeNull();
  });
});
