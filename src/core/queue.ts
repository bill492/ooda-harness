export { KeyedQueue } from "@unblocklabs/ooda-sdk";

export function trackPending<T, P extends Promise<T>>(pending: Set<Promise<T>>, promise: P): P {
  pending.add(promise);
  const settled = () => pending.delete(promise);
  void promise.then(settled, settled);
  return promise;
}
