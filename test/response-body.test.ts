import { describe, expect, it, vi } from 'vitest';
import { parseContentRange, tokenizer } from '../lib/index.js';
import { readResponseBody } from '../lib/response-body.js';
import type { IRangeRequestClient, IRangeRequestResponse } from '../lib/types.js';

const fileData = Uint8Array.from({ length: 10_000 }, (_, i) => i % 251);
const chunkSize = 100;

interface IServed {
  /** First and last byte announced, by default the range requested */
  announced?: [number, number];
  /** Send data without end after the bytes requested */
  endless?: boolean;
  /** Fail after the first chunk */
  error?: Error;
  /** Send the whole file, without Content-Range */
  wholeFile?: boolean;
}

/** Client which provides the body as a stream only */
function createClient(serve: (request: number) => IServed) {
  const requests: [number, number][] = [];
  const arrayBuffer = vi.fn(() => Promise.reject(new Error('Not to be called')));
  const cancel = vi.fn();
  let sent = 0;

  const getResponse = async (_method: string, range?: [number, number]): Promise<IRangeRequestResponse> => {
    const served = serve(requests.length);
    const [start, end] = range as [number, number];
    requests.push([start, end]);
    const [first, last] = served.announced ?? [start, Math.min(end, fileData.length - 1)];
    let position = served.wholeFile ? 0 : first;
    const stop = served.wholeFile ? fileData.length : last + 1;
    return {
      size: fileData.length,
      acceptPartialRequests: true,
      contentRange: served.wholeFile ? undefined : parseContentRange(`bytes ${first}-${last}/${fileData.length}`),
      arrayBuffer,
      body: () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (served.error && position > first) {
              controller.error(served.error);
            } else if (served.endless || position < stop) {
              const next = served.endless ? position + chunkSize : Math.min(position + chunkSize, stop);
              controller.enqueue(served.endless ? new Uint8Array(chunkSize) : fileData.slice(position, next));
              sent += next - position;
              position = next;
            } else {
              controller.close();
            }
          },
          cancel
        })
    };
  };
  const client: IRangeRequestClient = { getResponse, abort: vi.fn() };
  return { client, requests, arrayBuffer, cancel, sent: () => sent };
}

describe('response body provided as a stream', () => {
  it('is read instead of calling arrayBuffer()', async () => {
    const { client, requests, arrayBuffer, cancel } = createClient(() => ({}));
    const reader = await tokenizer(client);
    try {
      expect(reader.fileInfo).not.toHaveProperty('body');
      const buffer = new Uint8Array(fileData.length);
      await reader.readBuffer(buffer);
      expect(buffer).toEqual(fileData);
      expect(requests).toEqual([
        [0, 4095],
        [4096, 9999]
      ]);
      expect(arrayBuffer).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      await reader.close();
    }
  });

  it('is cancelled when the initial request sends more than announced, and requested again', async () => {
    const { client, requests, cancel, sent } = createClient(request => ({ endless: request === 0 }));
    const reader = await tokenizer(client);
    try {
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(sent()).toBeLessThan(4096 + 3 * chunkSize);
      const buffer = new Uint8Array(16);
      await reader.readBuffer(buffer);
      expect(buffer).toEqual(fileData.slice(0, 16));
      expect(requests).toEqual([
        [0, 4095],
        [0, 1023]
      ]);
    } finally {
      await reader.close();
    }
  });

  it('is cancelled unread when the initial response announces more than requested', async () => {
    const { client, cancel, sent } = createClient(() => ({ announced: [0, 9999] }));
    const reader = await tokenizer(client);
    try {
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(sent()).toBeLessThanOrEqual(chunkSize);
    } finally {
      await reader.close();
    }
  });

  it.each([
    ['is pending', () => new Promise<void>(() => undefined)],
    ['fails', () => Promise.reject(new Error('cancel failed'))]
  ])('does not hold up the tokenizer when cancelling it %s', async (_, cancelBody) => {
    const { client, cancel } = createClient(() => ({ announced: [0, 9999] }));
    cancel.mockImplementation(cancelBody);
    const reader = await tokenizer(client);
    expect(reader.fileInfo.size).toBe(fileData.length);
    expect(cancel).toHaveBeenCalledTimes(1);
    await reader.close();
  });

  it('may have empty chunks', async () => {
    const parts = [new Uint8Array(0), fileData.slice(0, 5), new Uint8Array(0), fileData.slice(5, 8)];
    const body = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of parts) {
            controller.enqueue(part);
          }
          controller.close();
        }
      });
    const response = { acceptPartialRequests: true, arrayBuffer: vi.fn(), body };
    expect(await readResponseBody(response, 8)).toEqual(fileData.slice(0, 8));
  });

  it.each([
    ['sends more than announced', { endless: true }],
    ['announces more than requested', { announced: [5000, 9999] as [number, number] }]
  ])('is cancelled when a server %s, and rejects the read', async (_, served) => {
    const { client, cancel, sent } = createClient(request => (request === 0 ? {} : served));
    const reader = await tokenizer(client);
    try {
      const before = sent();
      await expect(reader.readBuffer(new Uint8Array(16), { position: 5000 })).rejects.toThrow(
        'Range response body exceeds the maximum of 1024 bytes'
      );
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(sent() - before).toBeLessThan(1024 + 3 * chunkSize);
    } finally {
      await reader.close();
    }
  });

  it('may contain the whole file without a Content-Range, but not more', async () => {
    const served: IServed[] = [{}, { wholeFile: true, endless: true }, { wholeFile: true }];
    const { client, requests, cancel } = createClient(request => served[request]);
    const reader = await tokenizer(client);
    try {
      const buffer = new Uint8Array(16);
      await expect(reader.readBuffer(buffer, { position: 5000 })).rejects.toThrow(
        'Range response body exceeds the maximum of 10000 bytes'
      );
      expect(cancel).toHaveBeenCalledTimes(1);
      await reader.readBuffer(buffer, { position: 5000 });
      expect(buffer).toEqual(fileData.slice(5000, 5016));
      expect(requests).toHaveLength(3);
    } finally {
      await reader.close();
    }
  });

  it('rejects the read with the error of the stream', async () => {
    const error = new Error('terminated');
    const { client } = createClient(request => (request === 0 ? {} : { error }));
    const reader = await tokenizer(client);
    try {
      await expect(reader.readBuffer(new Uint8Array(16), { position: 5000 })).rejects.toBe(error);
    } finally {
      await reader.close();
    }
  });
});
