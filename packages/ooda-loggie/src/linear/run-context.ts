export interface LinearRunContext {
  deliveryId: string;
  claimToken: string;
  connectionSlug: string;
  signal: AbortSignal;
}

const LINEAR_SESSION_KEY = /^loggie:[0-9a-f]{64}:linear:[0-9a-f]{64}$/;

/** True for any Loggie Linear session key, including ones from a previous runtime or credential. */
export const isLinearSessionKey = (sessionKey?: string): boolean => !!sessionKey && LINEAR_SESSION_KEY.test(sessionKey);

/** Live claims by session key, owned by one runtime: tools see only runs that runtime is executing. */
export class LinearRuns {
  readonly #runs = new Map<string, LinearRunContext>();

  get(sessionKey?: string): LinearRunContext | undefined {
    return sessionKey ? this.#runs.get(sessionKey) : undefined;
  }

  async with<T>(sessionKey: string, context: LinearRunContext, run: () => Promise<T>): Promise<T> {
    if (this.#runs.has(sessionKey)) throw new Error("Linear session already has an active run");
    this.#runs.set(sessionKey, context);
    try { return await run(); }
    finally { this.#runs.delete(sessionKey); }
  }
}
