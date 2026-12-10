import type { ElectrobunConfig } from "electrobun";

const isDev = Bun.env["ELECTROBUN_BUILD_ENV"] === "dev";
const releaseBaseUrl = Bun.env["POSTKIT_RELEASE_URL"]?.trim();
const appVersion = Bun.env["POSTKIT_APP_VERSION"]?.trim() || "0.1.0";

export default {
  app: {
    name: "PostKit",
    identifier: "postkit",
    version: appVersion,
  },
  ...(releaseBaseUrl
    ? {
        release: {
          baseUrl: releaseBaseUrl,
        },
      }
    : {}),
  build: {
    mainProcess: "bun",
    bun: {
      entrypoint: "src/index.ts",
    },
    copy: isDev
      ? {}
      : {
          dist: "views/main",
        },
    mac: {
      bundleCEF: false,
    },
    linux: {
      bundleCEF: false,
      icon: "assets/icon.png",
    },
    win: {
      bundleCEF: false,
      icon: "assets/icon.ico",
    },
  },
} satisfies ElectrobunConfig;
