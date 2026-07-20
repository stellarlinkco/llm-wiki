import { LLMDeadlineExceededError, LLMRequestAbortedError } from "../domain/errors.js";
import type { LLMProvider, LLMRequest, LLMResponse, LLMRuntimeControls } from "../domain/types.js";

export async function generateWithRuntime(provider: LLMProvider, request: LLMRequest): Promise<LLMResponse> {
  return await runWithRuntime(
    request.runtime,
    async (runtime) => await provider.generate({ ...request, ...(runtime === undefined ? {} : { runtime }) }),
  );
}

export async function runWithRuntime<T>(
  runtime: LLMRuntimeControls | undefined,
  operation: (runtime: LLMRuntimeControls | undefined) => Promise<T>,
): Promise<T> {
  validateRuntime(runtime);
  if (runtime === undefined) return await operation(undefined);

  const controller = new AbortController();
  let deadlineReached = false;
  const onAbort = () => {
    controller.abort();
  };
  runtime.signal?.addEventListener("abort", onAbort, { once: true });
  if (runtime.signal?.aborted === true) controller.abort();
  const timeout = deadlineTimeout(runtime, () => {
    deadlineReached = true;
    controller.abort();
  });

  try {
    return await Promise.race([
      operation({ ...runtime, signal: controller.signal }),
      abortOutcome(controller.signal, () => runtimeError(runtime, deadlineReached)),
    ]);
  } catch (error) {
    if (controller.signal.aborted) throw runtimeError(runtime, deadlineReached);
    throw error;
  } finally {
    runtime.signal?.removeEventListener("abort", onAbort);
    timeout?.();
  }
}

function validateRuntime(runtime: LLMRuntimeControls | undefined): void {
  if (runtime === undefined) return;
  validateAbortSignal(runtime.signal);
  validateDeadline(runtime.deadline);
  validateOutputBudget(runtime.maxOutputTokens);
}

function validateAbortSignal(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new LLMRequestAbortedError();
}

function validateDeadline(deadline: number | undefined): void {
  if (deadline === undefined) return;
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) throw new LLMDeadlineExceededError();
}

function validateOutputBudget(maxOutputTokens: number | undefined): void {
  if (maxOutputTokens === undefined) return;
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0) {
    throw new RangeError("LLM maxOutputTokens must be a positive safe integer.");
  }
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function deadlineTimeout(runtime: LLMRuntimeControls, onDeadline: () => void): (() => void) | undefined {
  const deadline = runtime.deadline;
  if (deadline === undefined) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (): void => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      onDeadline();
      return;
    }
    timer = setTimeout(remaining > MAX_TIMEOUT_MS ? schedule : onDeadline, Math.min(remaining, MAX_TIMEOUT_MS));
  };
  schedule();
  return () => {
    if (timer !== undefined) clearTimeout(timer);
  };
}

function abortOutcome(signal: AbortSignal, error: () => Error): Promise<never> {
  if (signal.aborted) return Promise.reject(error());
  return new Promise((_, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(error());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function runtimeError(runtime: LLMRuntimeControls, deadlineReached: boolean): Error {
  if (deadlineReached || (runtime.deadline !== undefined && runtime.deadline <= Date.now())) {
    return new LLMDeadlineExceededError();
  }
  return new LLMRequestAbortedError();
}
