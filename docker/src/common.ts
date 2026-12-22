/** A problem the user can fix. Shown without a stack trace. */
export class SetupError extends Error {}

export function log(message: string): void {
  console.log(`[fivem-docker] ${message}`);
}

export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
  return error.message + cause;
}

/** Picks the advice that fits the place where the server runs. Kubernetes sets this variable in every pod. */
export function hint(compose: string, kubernetes: string): string {
  return process.env.KUBERNETES_SERVICE_HOST ? kubernetes : compose;
}

/** Returns a function that runs at most `max` jobs at the same time. */
export function createLimiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(job: () => Promise<T>): Promise<T> => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
