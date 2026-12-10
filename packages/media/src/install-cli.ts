import { Effect } from "effect";

import { checkLibplaceboSupport, ensureToolchain } from "./toolchain.js";

async function main() {
  let lastPercent = -1;
  const program = Effect.gen(function* () {
    const paths = yield* ensureToolchain((progress) => {
      if (progress.stage === "downloading" && progress.percent !== undefined) {
        if (progress.percent - lastPercent >= 10 || progress.percent === 100) {
          lastPercent = progress.percent;
          console.log(`[postkit] ${progress.message}`);
        }
        return;
      }
      console.log(`[postkit] ${progress.message}`);
    });
    const hasLibplacebo = yield* checkLibplaceboSupport(paths.ffmpegPath);
    return { paths, hasLibplacebo };
  });

  const { paths, hasLibplacebo } = await Effect.runPromise(program);
  console.log(
    JSON.stringify(
      {
        status: "ok",
        source: paths.source,
        ffmpegPath: paths.ffmpegPath,
        ffprobePath: paths.ffprobePath,
        hasLibplacebo,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error("[postkit] FFmpeg installation failed:", err);
  process.exit(1);
});
