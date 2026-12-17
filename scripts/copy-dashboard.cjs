const { cpSync } = require("node:fs");
cpSync("src/server/dashboard", "dist/src/server/dashboard", {
  recursive: true,
});
