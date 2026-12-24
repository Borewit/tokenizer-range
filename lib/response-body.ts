import type { IRangeRequestResponse } from './types.js';

/**
 * Read the response body. A body provided as a stream is limited in size; `arrayBuffer()` cannot be limited.
 * @param response - Range response
 * @param maxLength - Maximum number of bytes to accept
 * @return Response body
 * @throws Error if the stream has more bytes, after releasing the response
 */
export async function readResponseBody(response: IRangeRequestResponse, maxLength: number): Promise<Uint8Array> {
  if (!response.body) {
    return response.arrayBuffer();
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
        throw new Error(`Range response body exceeds the maximum of ${maxLength} bytes`);
      }
      chunks.push(value);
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
    await (await response.body()).cancel();
  } else {
    await response.arrayBuffer();
  }
}
