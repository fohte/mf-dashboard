import type { KnipConfig } from "knip";

const config: KnipConfig = {
  workspaces: {
    "apps/crawler": {
      entry: ["hooks/**/*.ts"],
      ignore: ["src/hooks/helpers.ts"],
    },
    "apps/web": {
      entry: ["e2e/mock-crawler-server.ts"],
    },
    "packages/db": {
      entry: ["src/migrate.ts"],
    },
  },
};

export default config;
