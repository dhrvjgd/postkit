import { Data } from "effect";

export class ToolchainError extends Data.TaggedError("ToolchainError")<{
  readonly reason:
    | "unsupported-platform"
    | "not-found"
    | "download-failed"
    | "checksum-mismatch"
    | "extract-failed"
    | "verify-failed";
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class ProbeError extends Data.TaggedError("ProbeError")<{
  readonly filePath: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class ConversionError extends Data.TaggedError("ConversionError")<{
  readonly message: string;
  readonly cancelled?: boolean;
  readonly cause?: unknown;
}> {}
