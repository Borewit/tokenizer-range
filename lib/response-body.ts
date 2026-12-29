import { createDebug } from 'obug';
import type { IRangeRequestResponse } from './types.js';

const debug = createDebug('range-request-reader');

/**
 * Read the response body, of at most `maxLength` bytes.
 * A stream is cancelled once it exceeds the maximum; a body from `arrayBuffer()` can only be checked once received.
 * @param response - Range response
 * @param maxLength - Maximum number of bytes to accept
 * @return Response body
 * @throws Error if the body has more bytes, after releasing the response
 */
export async function readResponseBody(response: IRangeRequestResponse, maxLength: number): Promise<Uint8Array> {
  if (!response.body) {
    const data = await response.arrayBuffer();
    if (data.byteLength > maxLength) {
      throw exceedsError(maxLength);
    }
    return data;
  }
  const reader = (await response.body()).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      length += value.byteLength;
      if (length > maxLength) {
        throw exceedsError(maxLength);
      }
      // Empty chunks do not count for the limit
      if (value.byteLength > 0) {
        chunks.push(value);
      }
    }
  } catch (error) {
    // Release the response, without waiting for it or hiding the error
    reader.cancel(error).catch(() => undefined);
    throw error;
  }

  const data = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

/**
 * Release a response of which the body is of no use, if possible without receiving the body
 * @param response - Range response
 */
export async function discardResponseBody(response: IRangeRequestResponse): Promise<void> {
  if (response.discardBody) {
    await response.discardBody();
  } else if (response.body) {
    // Not awaited: cancelling one branch of a `tee()` waits for the other branch
    (await response.body()).cancel().catch(error => debug(`Failed to cancel the response body: ${error}`));
  } else {
    await response.arrayBuffer();
  }
}

function exceedsError(maxLength: number): Error {
  return new Error(`Range response body exceeds the maximum of ${maxLength} bytes`);
}
