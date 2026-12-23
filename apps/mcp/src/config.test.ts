import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assertDatabasePathConfigured, getHttpPort } from "./config.js";

const existingFile = fileURLToPath(import.meta.url);

describe("assertDatabasePathConfigured", () => {
  it.each([undefined, "", "data/demo.db", " /tmp/demo.db", "/tmp/demo.db "])(
    "DB_PATH=%sを拒否する",
    (databasePath) => {
      expect(() => assertDatabasePathConfigured({ DB_PATH: databasePath })).toThrow(
        "DB_PATH is required and must be an absolute path",
      );
    },
  );

  it.each([
    ["存在しないパス", `${existingFile}.missing`],
    ["ディレクトリ", fileURLToPath(new URL(".", import.meta.url))],
  ])("%sを拒否する", (_case, databasePath) => {
    expect(() => assertDatabasePathConfigured({ DB_PATH: databasePath })).toThrow(
      "DB_PATH must reference an existing file",
    );
  });

  it("既存の絶対ファイルパスを受け入れる", () => {
    expect(() => assertDatabasePathConfigured({ DB_PATH: existingFile })).not.toThrow();
  });
});

describe("getHttpPort", () => {
  it("MCP_PORTがない場合はundefinedを返す", () => {
    expect(getHttpPort({})).toBeUndefined();
  });

  it.each([
    ["1", 1],
    ["65535", 65535],
  ])("MCP_PORT=%sを受け入れる", (value, port) => {
    expect(getHttpPort({ MCP_PORT: value })).toBe(port);
  });

  it.each(["", "0", "65536", "-1", "80.5", "1e3", " 3000", "http"])(
    "MCP_PORT=%sを拒否する",
    (value) => {
      expect(() => getHttpPort({ MCP_PORT: value })).toThrow(
        "MCP_PORT must be an integer between 1 and 65535",
      );
    },
  );
});
