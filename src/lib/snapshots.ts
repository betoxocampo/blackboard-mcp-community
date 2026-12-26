import type { BlackboardClient } from '../client/index.js';
import { BlackboardError } from './errors.js';
import { checkSignal, operation, type Observation } from './operation.js';

interface Slot {
  controller: AbortController;
  promise: Promise<unknown>;
  users: number;
  complete: boolean;
  started: number;
  issues: Observation[];
}

interface Partition {
  jar: object;
  user?: string;
  epoch: number;
  slots: Map<string, Slot>;
}
const partitions = new WeakMap<BlackboardClient, Partition>();

/** Memory only. Share work, never a caller's cancellation or mutable result. */
export async function snapshot<T>(
  client: BlackboardClient,
  key: string,
  load: () => Promise<T>,
  ttl: number,
  accept: (value: T) => boolean,
  refresh = false,
): Promise<{ value: T; cached: boolean; observedAt: string; ageMs: number; issues: Observation[] }> {
  const { http } = client;
  await http.adoptStoredSession();
  const { jar } = http.session;
  const userId = http.session.user?.id;
  const epoch = http.generation;
  const parent = operation.getStore();
  checkSignal(parent?.signal);
  let scope = partitions.get(client);
  if (!scope || scope.jar !== jar || scope.user !== userId || scope.epoch !== epoch) {
    scope = { jar, user: userId, epoch, slots: new Map() };
    partitions.set(client, scope);
  }
  const { slots } = scope;
  let slot = slots.get(key);
  if (slot?.complete && (refresh || Date.now() < slot.started || Date.now() - slot.started >= ttl))
    slot = undefined;
  const cached = slot?.complete ?? false;
  if (!slot || slot.controller.signal.aborted) {
    const controller = new AbortController();
    const issues: Observation[] = [];
    const entry: Slot = {
      controller,
      users: 0,
      complete: false,
      started: Date.now(),
      issues,
      promise: Promise.resolve(),
    };
    const remove = () => {
      if (slots.get(key) === entry) slots.delete(key);
    };
    entry.promise = operation.run({ signal: controller.signal, issues }, async () => {
      try {
        const value = await load();
        if (
          issues.length ||
          !accept(value) ||
          !userId ||
          controller.signal.aborted ||
          http.session.jar !== jar ||
          http.generation !== epoch ||
          http.session.user?.id !== userId
        )
          remove();
        if (slots.get(key) === entry) {
          setTimeout(remove, Math.max(1, ttl - (Date.now() - entry.started))).unref();
        }
        entry.complete = true;
        return value;
      } catch (error) {
        remove();
        throw error;
      }
    });
    if (slots.size >= 32) slots.delete(slots.keys().next().value!);
    slots.set(key, entry);
    slot = entry;
  }
  slot.users++;
  const signal = parent?.signal;
  const onCancel = () => checkSignal(signal);
  let detach = () => {};
  try {
    const result = signal
      ? await Promise.race([
          slot.promise,
          new Promise<never>((_, reject) => {
            const cancel = () => {
              try {
                onCancel();
              } catch (error) {
                reject(error);
              }
            };
            signal.addEventListener('abort', cancel, { once: true });
            detach = () => signal.removeEventListener('abort', cancel);
            if (signal.aborted) cancel();
          }),
        ])
      : await slot.promise;
    await http.adoptStoredSession();
    checkSignal(signal);
    // Authentication can change between looking up an entry and handing it back.
    // Never serve a previous session's cache after observing a replacement.
    if (userId && http.session.user?.id !== userId) {
      throw new BlackboardError(
        'NOT_AUTHENTICATED',
        'Account changed while reading. Verify the current account.',
      );
    }
    if (cached && (http.generation !== epoch || http.session.jar !== jar)) {
      return await snapshot(client, key, load, ttl, accept, true);
    }
    parent?.issues.push(...slot.issues);
    return {
      value: structuredClone(result as T),
      cached,
      observedAt: new Date(slot.started).toISOString(),
      ageMs: Date.now() - slot.started,
      issues: slot.issues,
    };
  } finally {
    detach();
    if (--slot.users === 0 && !slot.complete) slot.controller.abort();
  }
}
