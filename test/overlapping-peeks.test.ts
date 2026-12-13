import { AbortError, ReadAheadTokenizer } from 'strtok3';
import { describe, expect, it, vi } from 'vitest';

import { tokenizer as createTokenizer } from '../lib/index.js';
import type { IRangeRequestConfig, IRangeRequestResponse } from '../lib/types.js';

const size = 64 * 1024;
const file = Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8)) & 0xff);

interface IRequest {
  range: [number, number];
  /** Respond with the requested bytes, or only the first `length` */
  respond: (length?: number) => void;
  reject: (error: Error) => void;
}

/** Tokenizer of which each range request stays pending until the test settles it */
async function setup(config?: IRangeRequestConfig) {
  const requests: IRequest[] = [];
  const abort = vi.fn(() => {
    for (const request of requests) {
      request.reject(new Error('client aborted'));
    }
  });
  const tokenizer = await createTokenizer(
    {
      getHeadInfo: async () => ({ size, acceptPartialRequests: true }),
      getResponse: (_method, range) =>
        new Promise<IRangeRequestResponse>((resolve, reject) => {
          const [start, end] = range as [number, number];
          requests.push({
            range: [start, end],
            respond: (length = end - start + 1) =>
              resolve({
                size,
                acceptPartialRequests: true,
                contentRange: {
                  firstBytePosition: start,
                  lastBytePosition: start + length - 1,
                  instanceLength: size
                },
                arrayBuffer: async () => file.slice(start, start + length)
              }),
            reject
          });
        }),
      abort
    },
    config
  );
  const peek = async (position: number, length: number) => {
    const target = new Uint8Array(length);
    await tokenizer.peekBuffer(target, { position });
    return target;
  };
  const ranges = () => requests.map(({ range }) => range);
  return { tokenizer, requests, ranges, peek, abort };
}

const bytes = (position: number, length: number) => file.slice(position, position + length);

/** Let pending promise callbacks run */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('overlapping peeks', () => {
  it('Shares a pending request which covers the bytes of other peeks', async () => {
    const { tokenizer, requests, ranges, peek } = await setup();
    try {
      const peeks = [0, 100, 200, 960].map(position => peek(position, 64));
      await settle();
      expect(ranges()).toEqual([[0, 1023]]);

      requests[0].respond();
      expect(await Promise.all(peeks)).toEqual([0, 100, 200, 960].map(position => bytes(position, 64)));
      expect(requests).toHaveLength(1);
      expect(tokenizer.position).toBe(0);
    } finally {
      await tokenizer.close();
    }
  });

  it('Requests separate parts of the file in parallel', async () => {
    const { tokenizer, requests, ranges, peek } = await setup();
    try {
      const head = peek(0, 64);
      const tail = peek(size - 128, 128);
      await settle();
      expect(ranges()).toEqual([
        [0, 1023],
        [size - 128, size - 1]
      ]);

      requests[1].respond();
      expect(await tail).toEqual(bytes(size - 128, 128));
      requests[0].respond();
      expect(await head).toEqual(bytes(0, 64));
    } finally {
      await tokenizer.close();
    }
  });

  it('Requests only the bytes beyond a pending request', async () => {
    const { tokenizer, requests, ranges, peek } = await setup();
    try {
      const first = peek(0, 64);
      const second = peek(1000, 100);
      await settle();
      expect(ranges()).toEqual([[0, 1023]]);

      requests[0].respond();
      expect(await first).toEqual(bytes(0, 64));
      await settle();
      expect(requests).toHaveLength(2);
      expect(requests[1].range[0]).toBe(1024);

      requests[1].respond();
      expect(await second).toEqual(bytes(1000, 100));
    } finally {
      await tokenizer.close();
    }
  });

  it('Requests the bytes again when the shared response does not contain them', async () => {
    const { tokenizer, requests, ranges, peek } = await setup();
    try {
      const first = peek(0, 64);
      const second = peek(500, 64);
      await settle();
      requests[0].respond(100);
      expect(await first).toEqual(bytes(0, 64));
      await settle();
      expect(ranges()).toEqual([
        [0, 1023],
        [500, 1523]
      ]);

      requests[1].respond();
      expect(await second).toEqual(bytes(500, 64));
    } finally {
      await tokenizer.close();
    }
  });

  it('Rejects only the peek which sent a failing request', async () => {
    const { tokenizer, requests, peek } = await setup();
    try {
      const first = peek(0, 64);
      const others = [peek(100, 64), peek(200, 64)];
      const failure = new Error('network failure');
      await settle();
      requests[0].reject(failure);
      await expect(first).rejects.toBe(failure);

      // One of the other peeks repeats the request, which the remaining one shares
      await settle();
      expect(requests).toHaveLength(2);
      requests[1].respond();
      await settle();
      for (const request of requests.slice(2)) {
        request.respond();
      }
      expect(await Promise.all(others)).toEqual([bytes(100, 64), bytes(200, 64)]);
    } finally {
      await tokenizer.close();
    }
  });

  it('Rejects all peeks with the abort reason without new requests', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const { tokenizer, requests, peek } = await setup({ abortSignal: controller.signal });
    try {
      const peeks = Promise.allSettled([peek(0, 64), peek(100, 64)]);
      await settle();
      controller.abort(reason);
      expect(await peeks).toEqual([
        { status: 'rejected', reason },
        { status: 'rejected', reason }
      ]);
      expect(requests).toHaveLength(1);
    } finally {
      await tokenizer.close();
    }
  });

  it.each(['abort', 'close'] as const)('Rejects all peeks on %s() without new requests', async method => {
    const { tokenizer, requests, peek } = await setup();
    const peeks = Promise.allSettled([peek(0, 64), peek(100, 64)]);
    await settle();
    await tokenizer[method]();
    await settle();
    expect(requests).toHaveLength(1);
    const reason = new Error('client aborted');
    expect(await peeks).toEqual([
      { status: 'rejected', reason },
      { status: 'rejected', reason }
    ]);
    await tokenizer.close();
  });

  it.each(['abort', 'close'] as const)(
    'Rejects a waiting peek on %s() when the shared request succeeds',
    async method => {
      const { tokenizer, requests, peek } = await setup();
      const first = peek(0, 64);
      const waiting = Promise.allSettled([peek(1000, 100)]);
      await settle();
      // The response is available before the client is aborted
      requests[0].respond();
      await tokenizer[method]();
      expect(await first).toEqual(bytes(0, 64));
      await settle();
      expect(requests).toHaveLength(1);
      expect(await waiting).toEqual([{ status: 'rejected', reason: expect.any(AbortError) }]);
      await tokenizer.close();
    }
  );

  it('Serves a read from a range prefetched by ReadAheadTokenizer', async () => {
    const { tokenizer: source, requests, ranges } = await setup();
    const tokenizer = new ReadAheadTokenizer(source, { onClose: () => source.close() });
    try {
      tokenizer.prefetch(0, 4096);
      tokenizer.prefetch(size - 128, 128);
      await settle();
      expect(ranges()).toEqual([
        [0, 4095],
        [size - 128, size - 1]
      ]);

      const target = new Uint8Array(64);
      const read = tokenizer.readBuffer(target);
      for (const request of requests) {
        request.respond();
      }
      expect(await read).toBe(64);
      expect(target).toEqual(bytes(0, 64));
      expect(requests).toHaveLength(2);
    } finally {
      await tokenizer.close();
    }
  });
});
