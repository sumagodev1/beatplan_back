import { AsyncLocalStorage } from 'node:async_hooks';

/** The state of every AsyncLocalStorage when the server loads its modules: no request, no transaction, no lock. */
const root = AsyncLocalStorage.snapshot();

/**
 * Starts background work that nobody waits for. Without it the work keeps the context of whoever happened to start it:
 * its audit rows would carry the IP address and browser of that request, also when it goes on with another organization.
 */
export const detached = <T>(fn: () => T): T => root(fn);
