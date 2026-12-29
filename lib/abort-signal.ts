import { AbortError } from 'strtok3';

/**
 * Throw the abort reason if the signal is aborted, as `AbortSignal.throwIfAborted()` does,
 * which Chrome 99, Firefox 96 and Safari 15.3 lack
 * @param signal - Abort signal, if any
 * @throws The reason of the abort signal, or AbortError if the signal provides no reason
 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    // Any reason given to abort(), null included, is thrown as is
    throw signal.reason === undefined ? new AbortError() : signal.reason;
  }
}
