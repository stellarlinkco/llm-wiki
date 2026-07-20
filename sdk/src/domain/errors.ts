export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export class RevisionConflictError extends Error {
  constructor(
    readonly expectedRevision: string,
    readonly currentRevision: string,
  ) {
    super(`Bundle revision conflict: expected '${expectedRevision}', current '${currentRevision}'.`);
    this.name = "RevisionConflictError";
  }
}

export class SearchCapabilityError extends Error {
  constructor(readonly missing: string[]) {
    super(`Search adapter does not support requested filters: ${missing.join(", ")}.`);
    this.name = "SearchCapabilityError";
  }
}

export class LLMRequestAbortedError extends Error {
  constructor() {
    super("LLM request was aborted.");
    this.name = "LLMRequestAbortedError";
  }
}

export class LLMDeadlineExceededError extends Error {
  constructor() {
    super("LLM request deadline was exceeded.");
    this.name = "LLMDeadlineExceededError";
  }
}

export class MaintenancePlanError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MaintenancePlanError";
  }
}

export class StaleIndexError extends Error {
  constructor(
    readonly bundleRevision: string,
    readonly activeRevision: string | undefined,
  ) {
    super(
      activeRevision === undefined
        ? `No active search index exists for Bundle revision '${bundleRevision}'.`
        : `Search index revision '${activeRevision}' is stale for Bundle revision '${bundleRevision}'.`,
    );
    this.name = "StaleIndexError";
  }
}

type ParserErrorCode =
  | "UNSUPPORTED_SOURCE"
  | "PARSE_FAILED"
  | "EMPTY_SOURCE"
  | "FETCH_FAILED"
  | "PDF_TEXT_LAYER_MISSING";

interface ParserErrorSource {
  path?: string;
  url?: string;
  contentType?: string;
}

export class ParserError extends Error {
  constructor(
    readonly code: ParserErrorCode,
    message: string,
    readonly source: ParserErrorSource = {},
  ) {
    super(`${code}: ${message}`);
    this.name = "ParserError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
