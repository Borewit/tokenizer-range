import { getEventListeners } from 'node:events';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFromTokenizer } from 'music-metadata';
import {
  AbortError,
  BufferSizeError,
  createTokenizerView,
  EndOfStreamError,
  isRandomAccessTokenizer,
  TokenizerBoundaryError
} from 'strtok3';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';

import * as rangeRequestTokenizer from '../lib/index.js';
import type { IRangeRequestClient, IRangeRequestConfig, IRangeRequestResponse } from '../lib/types.js';
import { FsRangeRequestClient } from './FsRangeRequestClient.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type RangeTuple = [number, number];

type TokenizerWithLoadRange = {
  loadRange(range: RangeTuple): Promise<void>;
};

function trackSettled<T>(promise: Promise<T>) {
  const state = { promise, settled: false };
  promise.then(
    () => {
      state.settled = true;
    },
    () => {
      state.settled = true;
    }
  );
  return state;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function flushMicrotasks() {
  return new Promise<void>(resolve => setTimeout(resolve, 0));
}

describe('range-request-client', () => {
  const config = {
    avoidHeadRequests: false
  };

  it('Parse MP3 using range requests', async () => {
    const fixturePath = path.join(__dirname, 'fixture', '02 - Poxfil - Solid Ground.mp3');
    const rangeRequestClient = new FsRangeRequestClient(fixturePath);

    const tokenizer = await rangeRequestTokenizer.tokenizer(rangeRequestClient, config);
    try {
      const { format, common } = await parseFromTokenizer(tokenizer);

      assert.equal(format.container, 'MPEG', 'metadata.format.container');
      assert.equal(format.codec, 'MPEG 1 Layer 3', 'format.codec');
      assert.equal(format.codecProfile, 'V0', 'format.codecProfile');
      assert.deepEqual(format.tagTypes, ['ID3v2.4', 'ID3v1'], 'metadata.format.tagTypes');

      assert.equal(common.artist, 'Poxfil', 'common.artist');
      assert.equal(common.title, 'Solid Ground', 'common.title');
    } finally {
      await tokenizer.close();
    }
  });

  it('Parse empty PDF file', async () => {
    const fixturePath = path.join(__dirname, 'fixture', 'emptypage.pdf');
    const rangeRequestClient = new FsRangeRequestClient(fixturePath);

    const tokenizer = await rangeRequestTokenizer.tokenizer(rangeRequestClient, config);
    try {
      await expect(parseFromTokenizer(tokenizer)).rejects.toThrow(/Failed to determine audio format/);
    } finally {
      await tokenizer.close();
    }
  });

  it('Consumes the ranged GET body when HEAD omits the size', async () => {
    const contentRange = rangeRequestTokenizer.parseContentRange('bytes 0-4/8');
    const body = new Response(new Uint8Array(5));
    const arrayBuffer = vi.fn(async () => new Uint8Array(await body.arrayBuffer()));
    const getResponse = vi.fn(async () => ({
      size: 8,
      acceptPartialRequests: true,
      contentRange,
      arrayBuffer
    }));
    const abort = vi.fn();
    const tokenizer = await rangeRequestTokenizer.tokenizer(
      { getHeadInfo: async () => ({ size: 0, acceptPartialRequests: true }), getResponse, abort },
      { initialChunkSize: 4, minimumChunkSize: 4 }
    );
    try {
      expect(getResponse).toHaveBeenCalledWith('GET', [0, 3]);
      expect(arrayBuffer).toHaveBeenCalledTimes(1);
      expect(body.bodyUsed).toBe(true);
      expect(tokenizer.fileInfo.size).toBe(8);
      expect(tokenizer.fileInfo).not.toHaveProperty('arrayBuffer');
      expect(abort).not.toHaveBeenCalled();
    } finally {
      await tokenizer.close();
    }
  });

  it('Keeps HEAD metadata the GET probe does not provide when HEAD omits the size', async () => {
    const contentRange = rangeRequestTokenizer.parseContentRange('bytes 0-4/8');
    class HeadInfo {
      get size() {
        return 0;
      }
      get mimeType() {
        return 'audio/mpeg';
      }
      get path() {
        return '/file.mp3';
      }
      get url() {
        return 'https://example.com/file.mp3';
      }
      get acceptPartialRequests() {
        return true;
      }
    }
    const getResponse = async () => ({
      size: 8,
      url: 'https://cdn.example.com/file.mp3',
      mimeType: undefined,
      acceptPartialRequests: true,
      contentRange,
      arrayBuffer: async () => new Uint8Array(5)
    });
    const tokenizer = await rangeRequestTokenizer.tokenizer(
      { getHeadInfo: async () => new HeadInfo(), getResponse, abort: vi.fn() },
      { initialChunkSize: 4, minimumChunkSize: 4 }
    );
    try {
      expect(tokenizer.fileInfo.size).toBe(8);
      expect(tokenizer.fileInfo.mimeType).toBe('audio/mpeg');
      expect(tokenizer.fileInfo.path).toBe('/file.mp3');
      expect(tokenizer.fileInfo.url).toBe('https://cdn.example.com/file.mp3');
    } finally {
      await tokenizer.close();
    }
  });

  it('Rejects instead of keeping the HEAD size 0 when the GET probe reports no total size', async () => {
    const contentRange = rangeRequestTokenizer.parseContentRange('bytes 0-4/*');
    // An adapter derives the size from the total length, which `*` leaves unknown
    const getResponse = async () =>
      ({
        size: contentRange.instanceLength,
        acceptPartialRequests: true,
        contentRange,
        arrayBuffer: async () => new Uint8Array(5)
      }) as IRangeRequestResponse;
    await expect(
      rangeRequestTokenizer.tokenizer(
        {
          getHeadInfo: async () => ({ size: 0, mimeType: 'audio/mpeg', acceptPartialRequests: true }),
          getResponse,
          abort: vi.fn()
        },
        { initialChunkSize: 4, minimumChunkSize: 4 }
      )
    ).rejects.toThrow('File size is unknown');
  });

  it('Rejects a client which reports no size, without a HEAD request', async () => {
    const getResponse = vi.fn(
      async () =>
        ({
          acceptPartialRequests: true,
          contentRange: rangeRequestTokenizer.parseContentRange('bytes 0-4/*'),
          arrayBuffer: async () => new Uint8Array(5)
        }) as IRangeRequestResponse
    );
    await expect(
      rangeRequestTokenizer.tokenizer({ getResponse, abort: vi.fn() }, { initialChunkSize: 4, minimumChunkSize: 4 })
    ).rejects.toThrow('File size is unknown');
    expect(getResponse).toHaveBeenCalledTimes(1);
  });

  it('Takes the size from the Content-Range of the GET probe when the client reports none', async () => {
    const getResponse = async (): Promise<IRangeRequestResponse> => ({
      acceptPartialRequests: true,
      contentRange: rangeRequestTokenizer.parseContentRange('bytes 0-4/8'),
      arrayBuffer: async () => new Uint8Array(5)
    });
    const tokenizer = await rangeRequestTokenizer.tokenizer(
      { getResponse, abort: vi.fn() },
      { initialChunkSize: 4, minimumChunkSize: 4 }
    );
    try {
      expect(tokenizer.fileInfo.size).toBe(8);
    } finally {
      await tokenizer.close();
    }
  });

  it('Rejects a Content-Range of the GET probe whose file size does not cover its range', async () => {
    const getResponse = async (): Promise<IRangeRequestResponse> => ({
      acceptPartialRequests: true,
      contentRange: rangeRequestTokenizer.parseContentRange('bytes 0-4/3'),
      arrayBuffer: async () => new Uint8Array(5)
    });
    await expect(
      rangeRequestTokenizer.tokenizer({ getResponse, abort: vi.fn() }, { initialChunkSize: 4, minimumChunkSize: 4 })
    ).rejects.toThrow('File size 3 of Content-Range 0-4 does not cover the range');
  });

  it('Uses the GET probe metadata when the client has no HEAD request', async () => {
    const contentRange = rangeRequestTokenizer.parseContentRange('bytes 0-4/8');
    const getResponse = vi.fn(async () => ({
      size: 8,
      mimeType: 'audio/mpeg',
      acceptPartialRequests: true,
      contentRange,
      arrayBuffer: async () => new Uint8Array(5)
    }));
    const tokenizer = await rangeRequestTokenizer.tokenizer(
      { getResponse, abort: vi.fn() },
      { initialChunkSize: 4, minimumChunkSize: 4 }
    );
    try {
      expect(getResponse).toHaveBeenCalledWith('GET', [0, 3]);
      expect(tokenizer.fileInfo.size).toBe(8);
      expect(tokenizer.fileInfo.mimeType).toBe('audio/mpeg');
    } finally {
      await tokenizer.close();
    }
  });

  it('Preserves file info exposed through prototype getters on the GET probe response', async () => {
    const contentRange = rangeRequestTokenizer.parseContentRange('bytes 0-4/8');
    class GetterResponse {
      public readonly arrayBuffer = vi.fn(async () => new Uint8Array(5));
      get size() {
        return 8;
      }
      get mimeType() {
        return 'audio/mpeg';
      }
      get url() {
        return 'https://example.com/file.mp3';
      }
      get acceptPartialRequests() {
        return true;
      }
      get contentRange() {
        return contentRange;
      }
    }
    const tokenizer = await rangeRequestTokenizer.tokenizer(
      { getResponse: async () => new GetterResponse(), abort: vi.fn() },
      { avoidHeadRequests: true, initialChunkSize: 4, minimumChunkSize: 4 }
    );
    try {
      expect(tokenizer.fileInfo.size).toBe(8);
      expect(tokenizer.fileInfo.mimeType).toBe('audio/mpeg');
      expect(tokenizer.fileInfo.url).toBe('https://example.com/file.mp3');
      expect(tokenizer.fileInfo).not.toHaveProperty('arrayBuffer');
      expect(tokenizer.fileInfo).not.toHaveProperty('discardBody');
    } finally {
      await tokenizer.close();
    }
  });

  it('Discards an explicit GET probe without a Content-Range before rejecting', async () => {
    const getHeadInfo = vi.fn(async () => ({ size: 8, acceptPartialRequests: true }));
    const arrayBuffer = vi.fn();
    const discard = deferred();
    const discardBody = vi.fn(() => discard.promise);
    const abort = vi.fn();
    const getResponse = async () => ({
      size: 8,
      acceptPartialRequests: true,
      arrayBuffer,
      discardBody
    });
    const init = trackSettled(
      rangeRequestTokenizer.tokenizer({ getHeadInfo, getResponse, abort }, { avoidHeadRequests: true })
    );
    await vi.waitFor(() => expect(discardBody).toHaveBeenCalledTimes(1));
    await flushMicrotasks();
    expect(init.settled).toBe(false);

    discard.resolve();
    await expect(init.promise).rejects.toThrow('Failed to resolve content range');
    expect(getHeadInfo).not.toHaveBeenCalled();
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
  });

  it('Discards a GET probe with more bytes than requested, and waits for it before resolving', async () => {
    const contentRange = rangeRequestTokenizer.parseContentRange('bytes 0-7999/8000');
    const arrayBuffer = vi.fn();
    const discard = deferred();
    const discardBody = vi.fn(() => discard.promise);
    const getResponse = async () => ({
      size: 8000,
      acceptPartialRequests: true,
      contentRange,
      arrayBuffer,
      discardBody
    });
    const init = trackSettled(
      rangeRequestTokenizer.tokenizer({ getResponse, abort: vi.fn() }, { avoidHeadRequests: true })
    );
    await vi.waitFor(() => expect(discardBody).toHaveBeenCalledTimes(1));
    await flushMicrotasks();
    expect(init.settled).toBe(false);

    discard.resolve();
    const tokenizer = await init.promise;
    try {
      expect(tokenizer.fileInfo.size).toBe(8000);
      expect(arrayBuffer).not.toHaveBeenCalled();
    } finally {
      await tokenizer.close();
    }
  });

  it('Consumes a rejected probe body when the adapter only supports reading it', async () => {
    const arrayBuffer = vi.fn(async () => new Uint8Array(4));
    const getResponse = async () => ({ size: 8, acceptPartialRequests: true, arrayBuffer });
    await expect(rangeRequestTokenizer.tokenizer({ getResponse, abort: vi.fn() })).rejects.toThrow(
      'Failed to resolve content range'
    );
    expect(arrayBuffer).toHaveBeenCalledTimes(1);
  });

  describe('data of the GET probe', () => {
    const fileData = Uint8Array.from({ length: 10_000 }, (_, i) => i % 251);

    function createClient(size = fileData.length, truncateProbe = false) {
      const requests: RangeTuple[] = [];
      const discardBody = vi.fn(async () => undefined);
      const client: IRangeRequestClient = {
        getResponse: async (_method, range) => {
          const [start, end] = range as RangeTuple;
          requests.push([start, end]);
          const last = Math.min(end, size - 1);
          const length = last - start + 1 - (truncateProbe && requests.length === 1 ? 1 : 0);
          return {
            size,
            acceptPartialRequests: true,
            contentRange: rangeRequestTokenizer.parseContentRange(`bytes ${start}-${last}/${size}`),
            arrayBuffer: async () => fileData.slice(start, start + length),
            discardBody
          };
        },
        abort: vi.fn()
      };
      return { client, requests, discardBody };
    }

    it.each([
      ['avoiding HEAD requests', {}, { avoidHeadRequests: true }],
      ['the client has no HEAD request', {}, {}],
      ['HEAD omits the size', { getHeadInfo: async () => ({ size: 0, acceptPartialRequests: true }) }, {}]
    ])('Reads the start of the file without another request, when %s', async (_, head, config) => {
      const { client, requests, discardBody } = createClient();
      const tokenizer = await rangeRequestTokenizer.tokenizer({ ...client, ...head }, config);
      try {
        const buffer = new Uint8Array(4096);
        await tokenizer.readBuffer(buffer);
        expect(buffer).toEqual(fileData.slice(0, 4096));
        expect(requests).toEqual([[0, 4095]]);
        expect(discardBody).not.toHaveBeenCalled();
        expect(tokenizer.fileInfo).not.toHaveProperty('arrayBuffer');
      } finally {
        await tokenizer.close();
      }
    });

    it('Reads a file smaller than the probe with one request', async () => {
      const { client, requests } = createClient(100);
      const tokenizer = await rangeRequestTokenizer.tokenizer(client);
      try {
        const buffer = new Uint8Array(100);
        await tokenizer.readBuffer(buffer);
        expect(buffer).toEqual(fileData.slice(0, 100));
        expect(requests).toEqual([[0, 4095]]);
      } finally {
        await tokenizer.close();
      }
    });

    it('Requests only the bytes after the probe, as a sequential read', async () => {
      const { client, requests } = createClient();
      const tokenizer = await rangeRequestTokenizer.tokenizer(client);
      try {
        const buffer = new Uint8Array(4100);
        await tokenizer.readBuffer(buffer);
        expect(buffer).toEqual(fileData.slice(0, 4100));
        expect(requests).toEqual([
          [0, 4095],
          [4096, 6143]
        ]);
      } finally {
        await tokenizer.close();
      }
    });

    it('Requests the bytes again when the body does not match its Content-Range', async () => {
      const { client, requests } = createClient(fileData.length, true);
      const tokenizer = await rangeRequestTokenizer.tokenizer(client);
      try {
        const buffer = new Uint8Array(16);
        await tokenizer.readBuffer(buffer);
        expect(buffer).toEqual(fileData.slice(0, 16));
        expect(requests).toEqual([
          [0, 4095],
          [0, 1023]
        ]);
      } finally {
        await tokenizer.close();
      }
    });

    /** Let the body of the first response fail */
    function failProbeBody(client: IRangeRequestClient, fail: () => Promise<Uint8Array>): IRangeRequestClient {
      let first = true;
      return {
        ...client,
        getResponse: async (method, range) => {
          const response = await client.getResponse(method, range);
          if (!first) {
            return response;
          }
          first = false;
          return { ...response, arrayBuffer: fail };
        }
      };
    }

    it('Requests the bytes again when the body cannot be received', async () => {
      const { client, requests } = createClient();
      const tokenizer = await rangeRequestTokenizer.tokenizer(
        failProbeBody(client, () => Promise.reject(new Error('terminated')))
      );
      try {
        const buffer = new Uint8Array(16);
        await tokenizer.readBuffer(buffer);
        expect(buffer).toEqual(fileData.slice(0, 16));
        expect(requests).toEqual([
          [0, 4095],
          [0, 1023]
        ]);
      } finally {
        await tokenizer.close();
      }
    });

    it('Rejects with the abort reason when aborted while receiving the body', async () => {
      const { client, requests } = createClient();
      const controller = new AbortController();
      const reason = new Error('cancelled by the caller');
      const aborted = failProbeBody(client, async () => {
        controller.abort(reason);
        throw new Error('terminated');
      });
      await expect(rangeRequestTokenizer.tokenizer(aborted, { abortSignal: controller.signal })).rejects.toBe(reason);
      expect(requests).toEqual([[0, 4095]]);
    });
  });

  describe('range response integrity', () => {
    const fileData = Uint8Array.from({ length: 16 }, (_, i) => i + 1);

    function tokenizerFor(getResponse: IRangeRequestClient['getResponse']) {
      return rangeRequestTokenizer.tokenizer(
        {
          getHeadInfo: async () => ({ size: fileData.length, acceptPartialRequests: true }),
          getResponse,
          abort: vi.fn()
        },
        { minimumChunkSize: 4 }
      );
    }

    function response(data: Uint8Array, contentRange?: string): IRangeRequestResponse {
      return {
        size: fileData.length,
        acceptPartialRequests: true,
        contentRange: contentRange ? rangeRequestTokenizer.parseContentRange(contentRange) : undefined,
        arrayBuffer: async () => data
      };
    }

    it('Rejects a truncated response instead of returning unfilled bytes', async () => {
      const tokenizer = await tokenizerFor(async (_method, range) => {
        const [start] = range as RangeTuple;
        return response(fileData.slice(start, start + 2), `bytes ${start}-${start + 1}/16`);
      });
      try {
        const buffer = new Uint8Array(4);
        await expect(tokenizer.readBuffer(buffer, { position: 4 })).rejects.toThrow(/did not provide bytes 4-7/);
      } finally {
        await tokenizer.close();
      }
    });

    it('Rejects a response whose body length differs from its Content-Range', async () => {
      const tokenizer = await tokenizerFor(async () => response(fileData.slice(4, 6), 'bytes 4-7/16'));
      try {
        await expect(tokenizer.peekBuffer(new Uint8Array(4), { position: 4 })).rejects.toThrow(
          /body length 2 does not match Content-Range 4-7/
        );
      } finally {
        await tokenizer.close();
      }
    });

    it('Caches a response at its Content-Range offset', async () => {
      // The server returns a larger range, starting before the requested offset
      const getResponse = vi.fn(async () => response(fileData.slice(0, 8), 'bytes 0-7/16'));
      const tokenizer = await tokenizerFor(getResponse);
      try {
        const buffer = new Uint8Array(4);
        expect(await tokenizer.peekBuffer(buffer, { position: 4 })).toBe(4);
        expect(buffer).toEqual(fileData.slice(4, 8));
        expect(await tokenizer.peekBuffer(buffer, { position: 0 })).toBe(4);
        expect(buffer).toEqual(fileData.slice(0, 4));
        expect(getResponse).toHaveBeenCalledTimes(1);
      } finally {
        await tokenizer.close();
      }
    });

    it('Caches the whole file when a response without Content-Range contains it', async () => {
      const getResponse = vi.fn(async () => response(fileData.slice()));
      const tokenizer = await tokenizerFor(getResponse);
      try {
        const buffer = new Uint8Array(4);
        expect(await tokenizer.peekBuffer(buffer, { position: 8 })).toBe(4);
        expect(buffer).toEqual(fileData.slice(8, 12));
        expect(await tokenizer.peekBuffer(buffer, { position: 0 })).toBe(4);
        expect(buffer).toEqual(fileData.slice(0, 4));
        expect(getResponse).toHaveBeenCalledTimes(1);
      } finally {
        await tokenizer.close();
      }
    });

    it('Rejects a partial response without Content-Range instead of assuming its offset', async () => {
      const tokenizer = await tokenizerFor(async (_method, range) => {
        const [start, end] = range as RangeTuple;
        return response(fileData.slice(0, end - start + 1));
      });
      try {
        await expect(tokenizer.peekBuffer(new Uint8Array(4), { position: 8 })).rejects.toThrow(
          'Range response without Content-Range must contain the whole file (16 bytes), got 4 bytes'
        );
      } finally {
        await tokenizer.close();
      }
    });

    it('Caches a response at its Content-Range offset when the last byte position is omitted', async () => {
      const tokenizer = await tokenizerFor(async () => ({
        ...response(fileData.slice(2, 8)),
        contentRange: { firstBytePosition: 2 }
      }));
      try {
        const buffer = new Uint8Array(4);
        expect(await tokenizer.peekBuffer(buffer, { position: 4 })).toBe(4);
        expect(buffer).toEqual(fileData.slice(4, 8));
      } finally {
        await tokenizer.close();
      }
    });

    it('Rejects a response skipping the first byte not cached', async () => {
      const getResponse = vi
        .fn<IRangeRequestClient['getResponse']>()
        .mockResolvedValueOnce(response(fileData.slice(0, 6), 'bytes 0-5/16'))
        .mockResolvedValueOnce(response(fileData.slice(7, 11), 'bytes 7-10/16'));
      const tokenizer = await tokenizerFor(getResponse);
      try {
        const buffer = new Uint8Array(4);
        expect(await tokenizer.peekBuffer(buffer, { position: 0 })).toBe(4);
        await expect(tokenizer.peekBuffer(buffer, { position: 4 })).rejects.toThrow(/did not provide bytes 6-7/);
        expect(getResponse).toHaveBeenCalledTimes(2);
      } finally {
        await tokenizer.close();
      }
    });

    it('Rejects a response that does not cover the requested offset', async () => {
      const tokenizer = await tokenizerFor(async () => response(fileData.slice(0, 4), 'bytes 0-3/16'));
      try {
        await expect(tokenizer.peekBuffer(new Uint8Array(4), { position: 8 })).rejects.toThrow(
          /did not provide bytes 8-11/
        );
      } finally {
        await tokenizer.close();
      }
    });

    it('Reads correct bytes after a range starting one byte past cached data', async () => {
      const tokenizer = await tokenizerFor(async (_method, range) => {
        const [start, end] = range as RangeTuple;
        return response(fileData.slice(start, end + 1), `bytes ${start}-${end}/16`);
      });
      try {
        const buffer = new Uint8Array(4);
        await tokenizer.peekBuffer(buffer, { position: 0 });
        expect(await tokenizer.peekBuffer(buffer, { position: 5 })).toBe(4);
        expect(buffer).toEqual(fileData.slice(5, 9));
      } finally {
        await tokenizer.close();
      }
    });
  });

  describe('partly cached ranges', () => {
    const fileData = Uint8Array.from({ length: 64 }, (_, i) => i + 1);

    async function tokenizerWithRequests() {
      const requests: RangeTuple[] = [];
      const tokenizer = await rangeRequestTokenizer.tokenizer(
        {
          getHeadInfo: async () => ({ size: fileData.length, acceptPartialRequests: true }),
          getResponse: async (_method, range) => {
            const [start, end] = range as RangeTuple;
            requests.push([start, end]);
            return {
              size: fileData.length,
              acceptPartialRequests: true,
              contentRange: rangeRequestTokenizer.parseContentRange(`bytes ${start}-${end}/${fileData.length}`),
              arrayBuffer: async () => fileData.slice(start, end + 1)
            };
          },
          abort: vi.fn()
        },
        { minimumChunkSize: 8 }
      );
      return { tokenizer, requests };
    }

    it('Requests only the bytes after the cached start of a read', async () => {
      const { tokenizer, requests } = await tokenizerWithRequests();
      try {
        await tokenizer.peekBuffer(new Uint8Array(16), { position: 0 });
        const buffer = new Uint8Array(16);
        await tokenizer.peekBuffer(buffer, { position: 8 });

        expect(requests.map(([start]) => start)).toEqual([0, 16]);
        expect(buffer).toEqual(fileData.subarray(8, 24));
      } finally {
        await tokenizer.close();
      }
    });

    it('Requires the response to cover the first missing byte', async () => {
      const { tokenizer, requests } = await tokenizerWithRequests();
      try {
        await tokenizer.peekBuffer(new Uint8Array(8), { position: 0 });
        await tokenizer.peekBuffer(new Uint8Array(12), { position: 4 });

        expect(requests.map(([start]) => start)).toEqual([0, 8]);
      } finally {
        await tokenizer.close();
      }
    });
  });

  describe('request size', () => {
    const MiB = 1024 * 1024;

    async function tokenizerWithRequests(size: number, config?: IRangeRequestConfig) {
      const requests: RangeTuple[] = [];
      const tokenizer = await rangeRequestTokenizer.tokenizer(
        {
          getHeadInfo: async () => ({ size, acceptPartialRequests: true }),
          getResponse: async (_method, range) => {
            const [start, end] = range as RangeTuple;
            requests.push([start, end]);
            return {
              size,
              acceptPartialRequests: true,
              contentRange: rangeRequestTokenizer.parseContentRange(`bytes ${start}-${end}/${size}`),
              arrayBuffer: async () => new Uint8Array(end - start + 1)
            };
          },
          abort: vi.fn()
        },
        config
      );
      return { tokenizer, requests };
    }

    const lengths = (requests: RangeTuple[]) => requests.map(([start, end]) => end - start + 1);

    it('Doubles the request size while reading sequentially, up to 1 MiB', async () => {
      const { tokenizer, requests } = await tokenizerWithRequests(8 * MiB);
      try {
        const buffer = new Uint8Array(4);
        for (let position = 0; position < 4 * MiB; position += 4) {
          await tokenizer.readBuffer(buffer);
        }
        expect(lengths(requests).slice(0, 12)).toEqual([
          1024,
          2048,
          4096,
          8192,
          16384,
          32768,
          65536,
          131072,
          262144,
          524288,
          MiB,
          MiB
        ]);
        expect(requests.length).toBeLessThan(16);
      } finally {
        await tokenizer.close();
      }
    });

    it('Does not grow from the size of a read which exceeds the request size', async () => {
      const { tokenizer, requests } = await tokenizerWithRequests(8 * MiB);
      try {
        await tokenizer.peekBuffer(new Uint8Array(64 * 1024), { position: 0 });
        await tokenizer.peekBuffer(new Uint8Array(4), { position: 64 * 1024 });
        await tokenizer.peekBuffer(new Uint8Array(4), { position: 64 * 1024 + 2048 });

        expect(lengths(requests)).toEqual([64 * 1024, 2048, 4096]);
      } finally {
        await tokenizer.close();
      }
    });

    it('Resets the request size after a read elsewhere in the file', async () => {
      const { tokenizer, requests } = await tokenizerWithRequests(8 * MiB);
      try {
        const buffer = new Uint8Array(1024);
        await tokenizer.peekBuffer(buffer, { position: 0 });
        await tokenizer.peekBuffer(buffer, { position: 1024 });
        await tokenizer.peekBuffer(buffer, { position: 4 * MiB });
        await tokenizer.peekBuffer(buffer, { position: 4 * MiB + 1024 });

        expect(requests).toEqual([
          [0, 1023],
          [1024, 3071],
          [4 * MiB, 4 * MiB + 1023],
          [4 * MiB + 1024, 4 * MiB + 3071]
        ]);
      } finally {
        await tokenizer.close();
      }
    });

    it('Does not cap the request size below minimumChunkSize', async () => {
      const { tokenizer, requests } = await tokenizerWithRequests(8 * MiB, { minimumChunkSize: 2 * MiB });
      try {
        const buffer = new Uint8Array(4);
        await tokenizer.peekBuffer(buffer, { position: 0 });
        await tokenizer.peekBuffer(buffer, { position: 2 * MiB });

        expect(lengths(requests)).toEqual([2 * MiB, 2 * MiB]);
      } finally {
        await tokenizer.close();
      }
    });
  });

  describe('strtok3 tokenizer views', () => {
    const fixturePath = path.join(__dirname, 'fixture', '02 - Poxfil - Solid Ground.mp3');

    async function createTokenizer() {
      const client = new FsRangeRequestClient(fixturePath);
      const getResponse = vi.spyOn(client, 'getResponse');
      const tokenizer = await rangeRequestTokenizer.tokenizer(client, { minimumChunkSize: 16 });
      const fileData = new Uint8Array(await readFile(fixturePath));
      return { tokenizer, getResponse, fileData };
    }

    it('Reads and peeks through a view at a nonzero source position', async () => {
      const { tokenizer, getResponse, fileData } = await createTokenizer();
      try {
        expect(isRandomAccessTokenizer(tokenizer)).toBe(true);
        tokenizer.setPosition(10);
        const view = createTokenizerView(tokenizer, 20);
        expect(view.position).toBe(0);

        view.setPosition(5);
        expect(tokenizer.position).toBe(15);

        const buffer = new Uint8Array(4);
        expect(await view.peekBuffer(buffer)).toBe(4);
        expect(buffer).toEqual(fileData.slice(15, 19));
        expect(view.position).toBe(5);
        expect(tokenizer.position).toBe(15);

        expect(await view.readBuffer(buffer)).toBe(4);
        expect(buffer).toEqual(fileData.slice(15, 19));
        expect(view.position).toBe(9);
        expect(tokenizer.position).toBe(19);

        const requests = getResponse.mock.calls.length;
        await expect(view.readBuffer(new Uint8Array(4), { position: 18 })).rejects.toThrow(TokenizerBoundaryError);
        expect(getResponse).toHaveBeenCalledTimes(requests);
        expect(tokenizer.position).toBe(19);
      } finally {
        await tokenizer.close();
      }
    });

    it('Leaves the source usable at the consumed position after closing a partial view', async () => {
      const { tokenizer, fileData } = await createTokenizer();
      try {
        tokenizer.setPosition(10);
        const view = createTokenizerView(tokenizer, 20);
        await view.readBuffer(new Uint8Array(4));
        await view.close();
        expect(tokenizer.position).toBe(14);

        const buffer = new Uint8Array(3);
        expect(await tokenizer.readBuffer(buffer)).toBe(3);
        expect(buffer).toEqual(fileData.slice(14, 17));
        expect(tokenizer.position).toBe(17);
      } finally {
        await tokenizer.close();
      }
    });
  });

  describe('tokenizer options', () => {
    const fixturePath = path.join(__dirname, 'fixture', '02 - Poxfil - Solid Ground.mp3');
    const token = {
      len: 3,
      get: (bytes: Uint8Array, offset: number) => new TextDecoder().decode(bytes.subarray(offset, offset + 3))
    };

    it('Limits token allocations by maxBufferSize, not caller buffers', async () => {
      const tokenizer = await rangeRequestTokenizer.tokenizer(new FsRangeRequestClient(fixturePath), {
        maxBufferSize: 3
      });
      try {
        expect(await tokenizer.readToken(token)).toBe('ID3');
        await expect(tokenizer.readToken({ ...token, len: 4 })).rejects.toThrow(BufferSizeError);
        await expect(tokenizer.peekToken({ ...token, len: 4 }, 0)).rejects.toThrow(BufferSizeError);
        expect(tokenizer.position).toBe(3);
        expect(await tokenizer.peekBuffer(new Uint8Array(4), { position: 0 })).toBe(4);
      } finally {
        await tokenizer.close();
      }
    });

    it.each([0, -1, 1.5, Number.NaN])('Rejects maxBufferSize %s before requesting metadata', async maxBufferSize => {
      const client = new FsRangeRequestClient(fixturePath);
      const getHeadInfo = vi.spyOn(client, 'getHeadInfo');
      await expect(rangeRequestTokenizer.tokenizer(client, { maxBufferSize })).rejects.toThrow(RangeError);
      expect(getHeadInfo).not.toHaveBeenCalled();
    });

    it('Uses the options given when initialization started', async () => {
      const client = new FsRangeRequestClient(fixturePath);
      const config: IRangeRequestConfig = { maxBufferSize: 3 };
      const getHeadInfo = client.getHeadInfo.bind(client);
      vi.spyOn(client, 'getHeadInfo').mockImplementationOnce(async () => {
        config.maxBufferSize = -1;
        return getHeadInfo();
      });
      const tokenizer = await rangeRequestTokenizer.tokenizer(client, config);
      try {
        await expect(tokenizer.readToken({ ...token, len: 4 })).rejects.toThrow(BufferSizeError);
      } finally {
        await tokenizer.close();
      }
    });

    it('Accepts an unlimited maxBufferSize', async () => {
      const tokenizer = await rangeRequestTokenizer.tokenizer(new FsRangeRequestClient(fixturePath), {
        maxBufferSize: Number.POSITIVE_INFINITY
      });
      try {
        expect(await tokenizer.readToken({ ...token, len: 3 })).toBe('ID3');
      } finally {
        await tokenizer.close();
      }
    });

    it('Calls onClose once, after aborting the client', async () => {
      const client = new FsRangeRequestClient(fixturePath);
      const abort = vi.spyOn(client, 'abort');
      const onClose = vi.fn(async () => {
        expect(abort).toHaveBeenCalledTimes(1);
      });
      const tokenizer = await rangeRequestTokenizer.tokenizer(client, { onClose });

      await Promise.all([tokenizer.close(), tokenizer.close()]);
      await tokenizer.close();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('Shares an onClose failure across close calls', async () => {
      const failure = new Error('close failed');
      const onClose = vi.fn().mockRejectedValue(failure);
      const tokenizer = await rangeRequestTokenizer.tokenizer(new FsRangeRequestClient(fixturePath), { onClose });

      await expect(tokenizer.close()).rejects.toBe(failure);
      await expect(tokenizer.close()).rejects.toBe(failure);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('chunk size options', () => {
    const invalidSizes = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];

    function createClient() {
      const client = new FsRangeRequestClient(path.join(__dirname, 'fixture', '02 - Poxfil - Solid Ground.mp3'));
      return { client, getHeadInfo: vi.spyOn(client, 'getHeadInfo'), getResponse: vi.spyOn(client, 'getResponse') };
    }

    it.each(invalidSizes)('Rejects minimumChunkSize %s before requesting metadata', async minimumChunkSize => {
      const { client, getHeadInfo, getResponse } = createClient();
      await expect(rangeRequestTokenizer.tokenizer(client, { minimumChunkSize })).rejects.toThrow(RangeError);
      expect(getHeadInfo).not.toHaveBeenCalled();
      expect(getResponse).not.toHaveBeenCalled();
    });

    it.each(invalidSizes)('Rejects initialChunkSize %s before requesting metadata', async initialChunkSize => {
      const { client, getResponse } = createClient();
      await expect(
        rangeRequestTokenizer.tokenizer(client, { initialChunkSize, avoidHeadRequests: true })
      ).rejects.toThrow(RangeError);
      expect(getResponse).not.toHaveBeenCalled();
    });

    it('Probes exactly initialChunkSize bytes, 4 KiB by default', async () => {
      const { client, getResponse } = createClient();
      const tokenizer = await rangeRequestTokenizer.tokenizer(client, { avoidHeadRequests: true });
      try {
        expect(getResponse).toHaveBeenCalledWith('GET', [0, 4095]);
      } finally {
        await tokenizer.close();
      }
    });

    it('Uses the default chunk sizes for options passed as undefined', async () => {
      const { client, getResponse } = createClient();
      const tokenizer = await rangeRequestTokenizer.tokenizer(client, {
        minimumChunkSize: undefined,
        initialChunkSize: undefined
      });
      try {
        await tokenizer.peekBuffer(new Uint8Array(3));
        expect(getResponse).toHaveBeenCalledWith('GET', [0, 1023]);
      } finally {
        await tokenizer.close();
      }
    });
  });

  describe('cancellation', () => {
    function createClient() {
      const client = new FsRangeRequestClient(path.join(__dirname, 'fixture', '02 - Poxfil - Solid Ground.mp3'));
      return {
        client,
        getHeadInfo: vi.spyOn(client, 'getHeadInfo'),
        getResponse: vi.spyOn(client, 'getResponse'),
        abort: vi.spyOn(client, 'abort')
      };
    }

    const abortListeners = (signal: AbortSignal) => getEventListeners(signal, 'abort').length;

    it('Rejects a pre-aborted signal without requesting metadata', async () => {
      const { client, getHeadInfo, getResponse } = createClient();
      const controller = new AbortController();
      const reason = new Error('cancelled');
      controller.abort(reason);

      await expect(rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal })).rejects.toBe(reason);
      expect(getHeadInfo).not.toHaveBeenCalled();
      expect(getResponse).not.toHaveBeenCalled();
      expect(abortListeners(controller.signal)).toBe(0);
    });

    it('Aborts the client when cancelled during initialization', async () => {
      const { client, getHeadInfo, abort } = createClient();
      const controller = new AbortController();
      const reason = new Error('cancelled during metadata');
      getHeadInfo.mockImplementationOnce(async () => {
        controller.abort(reason);
        return { size: 100, acceptPartialRequests: true };
      });

      await expect(rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal })).rejects.toBe(reason);
      expect(abort).toHaveBeenCalledTimes(1);
      expect(abortListeners(controller.signal)).toBe(0);
    });

    it('Rejects with the abort reason when the aborted client rejects metadata', async () => {
      const { client, getHeadInfo } = createClient();
      const controller = new AbortController();
      const reason = new Error('cancelled during metadata');
      getHeadInfo.mockImplementationOnce(async () => {
        controller.abort(reason);
        throw new Error('client aborted');
      });

      await expect(rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal })).rejects.toBe(reason);
    });

    it('Rejects a metadata failure unchanged when not cancelled', async () => {
      const { client, getHeadInfo } = createClient();
      const failure = new Error('metadata failed');
      getHeadInfo.mockRejectedValueOnce(failure);

      await expect(rangeRequestTokenizer.tokenizer(client, { abortSignal: new AbortController().signal })).rejects.toBe(
        failure
      );
    });

    it('Skips the fallback GET request when cancelled during the HEAD request', async () => {
      const { client, getHeadInfo, getResponse } = createClient();
      const controller = new AbortController();
      const reason = new Error('cancelled during HEAD');
      getHeadInfo.mockImplementationOnce(async () => {
        controller.abort(reason);
        return { size: 0, acceptPartialRequests: true };
      });

      await expect(rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal })).rejects.toBe(reason);
      expect(getResponse).not.toHaveBeenCalled();
    });

    it('Removes its abort listener when initialization fails', async () => {
      const { client, getHeadInfo } = createClient();
      getHeadInfo.mockResolvedValueOnce({ size: 100, acceptPartialRequests: false });
      const controller = new AbortController();

      await expect(rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal })).rejects.toThrow(
        'Server does not accept partial requests'
      );
      expect(abortListeners(controller.signal)).toBe(0);
    });

    it('Forwards cancellation after initialization and detaches its listener', async () => {
      const { client, abort } = createClient();
      const controller = new AbortController();
      const tokenizer = await rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal });
      expect(abortListeners(controller.signal)).toBe(1);

      controller.abort();
      await vi.waitFor(() => expect(abort).toHaveBeenCalledTimes(1));
      expect(abortListeners(controller.signal)).toBe(0);
      await tokenizer.close();
    });

    it('Removes its abort listener on close and aborts the client once', async () => {
      const { client, abort } = createClient();
      const controller = new AbortController();
      const tokenizer = await rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal });

      await Promise.all([tokenizer.close(), tokenizer.close()]);
      await tokenizer.close();
      controller.abort();
      expect(abort).toHaveBeenCalledTimes(1);
      expect(abortListeners(controller.signal)).toBe(0);
    });

    it('Rejects reads after abort with the abort reason, including cached ranges', async () => {
      const { client, getResponse } = createClient();
      const controller = new AbortController();
      const reason = new Error('cancelled');
      const tokenizer = await rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal });
      try {
        await tokenizer.peekBuffer(new Uint8Array(4), { position: 0 });
        const requests = getResponse.mock.calls.length;
        controller.abort(reason);

        await expect(tokenizer.peekBuffer(new Uint8Array(4), { position: 0 })).rejects.toBe(reason);
        await expect(tokenizer.readBuffer(new Uint8Array(4), { position: 0 })).rejects.toBe(reason);
        expect(getResponse).toHaveBeenCalledTimes(requests);
        expect(tokenizer.position).toBe(0);
      } finally {
        await tokenizer.close();
      }
    });

    it('Rejects a pending read with the abort reason instead of the client error', async () => {
      const controller = new AbortController();
      const reason = new Error('cancelled during read');
      let rejectPending: ((error: Error) => void) | undefined;
      const tokenizer = await rangeRequestTokenizer.tokenizer(
        {
          getHeadInfo: async () => ({ size: 16, acceptPartialRequests: true }),
          getResponse: () =>
            new Promise<IRangeRequestResponse>((_resolve, reject) => {
              rejectPending = reject;
            }),
          abort: () => rejectPending?.(new Error('client aborted'))
        },
        { abortSignal: controller.signal, minimumChunkSize: 4 }
      );
      try {
        const read = tokenizer.readBuffer(new Uint8Array(4), { position: 4 });
        await vi.waitFor(() => expect(rejectPending).toBeDefined());
        controller.abort(reason);
        await expect(read).rejects.toBe(reason);
        expect(tokenizer.position).toBe(0);
      } finally {
        await tokenizer.close();
      }
    });

    // Chrome 99, Firefox 96 and Safari 15.3 lack AbortSignal.throwIfAborted()
    describe('without AbortSignal.throwIfAborted()', () => {
      const descriptor = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'throwIfAborted') as PropertyDescriptor;

      beforeEach(() => {
        Reflect.deleteProperty(AbortSignal.prototype, 'throwIfAborted');
        expect(new AbortController().signal).not.toHaveProperty('throwIfAborted');
      });

      afterEach(() => {
        Object.defineProperty(AbortSignal.prototype, 'throwIfAborted', descriptor);
      });

      it('Reads with a signal which is not aborted', async () => {
        const { client } = createClient();
        const tokenizer = await rangeRequestTokenizer.tokenizer(client, { abortSignal: new AbortController().signal });
        try {
          const buffer = new Uint8Array(3);
          await tokenizer.readBuffer(buffer);
          expect(new TextDecoder().decode(buffer)).toBe('ID3');
        } finally {
          await tokenizer.close();
        }
      });

      it('Rejects a pre-aborted signal with its reason', async () => {
        const { client, getHeadInfo } = createClient();
        const controller = new AbortController();
        const reason = new Error('cancelled');
        controller.abort(reason);
        await expect(rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal })).rejects.toBe(reason);
        expect(getHeadInfo).not.toHaveBeenCalled();
      });

      it('Rejects reads after the signal aborted with its reason', async () => {
        const { client } = createClient();
        const controller = new AbortController();
        const tokenizer = await rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal });
        try {
          const reason = new Error('cancelled');
          controller.abort(reason);
          await expect(tokenizer.readBuffer(new Uint8Array(4))).rejects.toBe(reason);
        } finally {
          await tokenizer.close();
        }
      });

      it('Rejects with a null reason unchanged', async () => {
        const { client } = createClient();
        const controller = new AbortController();
        const tokenizer = await rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal });
        try {
          controller.abort(null);
          await expect(tokenizer.readBuffer(new Uint8Array(4))).rejects.toBeNull();
        } finally {
          await tokenizer.close();
        }
      });

      it('Rejects with AbortError when the signal provides no reason', async () => {
        const { client } = createClient();
        const controller = new AbortController();
        const tokenizer = await rangeRequestTokenizer.tokenizer(client, { abortSignal: controller.signal });
        const reason = vi.spyOn(AbortSignal.prototype, 'reason', 'get').mockReturnValue(undefined);
        try {
          controller.abort();
          await expect(tokenizer.readBuffer(new Uint8Array(4))).rejects.toBeInstanceOf(AbortError);
        } finally {
          reason.mockRestore();
          await tokenizer.close();
        }
      });
    });
  });

  describe('cursor validation', () => {
    const fixturePath = path.join(__dirname, 'fixture', '02 - Poxfil - Solid Ground.mp3');

    function createClient() {
      const client = new FsRangeRequestClient(fixturePath);
      const getResponse = vi.spyOn(client, 'getResponse');
      return { client, getResponse };
    }

    it('Reads from an explicit position zero and advances the cursor from there', async () => {
      const tokenizer = await rangeRequestTokenizer.tokenizer(createClient().client);
      try {
        tokenizer.setPosition(10);
        const bytes = new Uint8Array(3);
        expect(await tokenizer.readBuffer(bytes, { position: 0 })).toBe(3);
        expect(new TextDecoder().decode(bytes)).toBe('ID3');
        expect(tokenizer.position).toBe(3);
      } finally {
        await tokenizer.close();
      }
    });

    it('Rejects invalid cursor input before moving the cursor or requesting data', async () => {
      const { client, getResponse } = createClient();
      const tokenizer = await rangeRequestTokenizer.tokenizer(client);
      try {
        tokenizer.setPosition(10);
        for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
          expect(() => tokenizer.setPosition(value)).toThrow(RangeError);
          await expect(tokenizer.ignore(value)).rejects.toThrow(RangeError);
          await expect(tokenizer.peekBuffer(new Uint8Array(3), { position: value })).rejects.toThrow(RangeError);
          await expect(tokenizer.readBuffer(new Uint8Array(3), { position: value })).rejects.toThrow(RangeError);
          await expect(tokenizer.readBuffer(new Uint8Array(3), { length: value })).rejects.toThrow(RangeError);
        }
        await expect(tokenizer.readBuffer(new Uint8Array(3), { position: 0, length: 4 })).rejects.toThrow(RangeError);
        expect(tokenizer.position).toBe(10);
        expect(getResponse).not.toHaveBeenCalled();
      } finally {
        await tokenizer.close();
      }
    });

    it('Leaves the cursor unchanged when a read fails', async () => {
      const getResponse = vi.fn().mockRejectedValue(new Error('network failure'));
      const tokenizer = await rangeRequestTokenizer.tokenizer({
        getHeadInfo: async () => ({ size: 16, acceptPartialRequests: true }),
        getResponse,
        abort: vi.fn()
      });
      try {
        await expect(tokenizer.readBuffer(new Uint8Array(4), { position: 8 })).rejects.toThrow('network failure');
        expect(tokenizer.position).toBe(0);
      } finally {
        await tokenizer.close();
      }
    });

    it('Does not move the cursor backwards when ignoring beyond EOF', async () => {
      const tokenizer = await rangeRequestTokenizer.tokenizer(createClient().client);
      try {
        const beyondEof = tokenizer.fileInfo.size + 10;
        tokenizer.setPosition(beyondEof);
        expect(await tokenizer.ignore(1)).toBe(0);
        expect(tokenizer.position).toBe(beyondEof);
      } finally {
        await tokenizer.close();
      }
    });
  });

  it('Rejects a server that does not support partial requests', async () => {
    const getResponse = vi.fn();
    await expect(
      rangeRequestTokenizer.tokenizer({
        getHeadInfo: async () => ({ size: 8, acceptPartialRequests: false }),
        getResponse,
        abort: vi.fn()
      })
    ).rejects.toThrow('Server does not accept partial requests');
    expect(getResponse).not.toHaveBeenCalled();
  });

  it('Handles explicit read lengths and bounds at EOF', async () => {
    const fixturePath = path.join(__dirname, 'fixture', 'emptypage.pdf');
    const tokenizer = await rangeRequestTokenizer.tokenizer(new FsRangeRequestClient(fixturePath));
    const size = tokenizer.fileInfo.size;
    const buffer = new Uint8Array(2);

    try {
      expect(await tokenizer.peekBuffer(buffer, { length: 0 })).toBe(0);
      await expect(tokenizer.peekBuffer(buffer, { position: size })).rejects.toThrow(EndOfStreamError);
      await expect(tokenizer.peekBuffer(buffer, { position: size - 1, length: 2 })).rejects.toThrow(EndOfStreamError);
      expect(await tokenizer.peekBuffer(buffer, { position: size - 1, mayBeLess: true })).toBe(1);
      expect(await tokenizer.ignore(size + 1)).toBe(size);
      expect(tokenizer.position).toBe(size);
    } finally {
      await tokenizer.close();
    }
  });

  it('Rejects an exact read beyond EOF with EndOfStreamError, without a request or moving the cursor', async () => {
    const size = 16;
    const token = { len: 2, get: (bytes: Uint8Array, offset: number) => (bytes[offset] << 8) | bytes[offset + 1] };
    const getResponse = vi.fn();
    const tokenizer = await rangeRequestTokenizer.tokenizer({
      getHeadInfo: async () => ({ size, acceptPartialRequests: true }),
      getResponse,
      abort: vi.fn()
    });
    try {
      for (const position of [size - 1, size, size + 10]) {
        tokenizer.setPosition(position);
        const buffer = new Uint8Array(2);
        await expect(tokenizer.readBuffer(buffer)).rejects.toThrow(EndOfStreamError);
        await expect(tokenizer.peekBuffer(buffer)).rejects.toThrow(EndOfStreamError);
        await expect(tokenizer.readNumber(token)).rejects.toThrow(EndOfStreamError);
        await expect(tokenizer.peekNumber(token)).rejects.toThrow(EndOfStreamError);
        await expect(tokenizer.readToken(token)).rejects.toThrow(EndOfStreamError);
        expect(tokenizer.position).toBe(position);
      }
      expect(getResponse).not.toHaveBeenCalled();
    } finally {
      await tokenizer.close();
    }
  });

  it('Parses Content-Range with an unknown total size and rejects invalid headers', () => {
    expect(rangeRequestTokenizer.parseContentRange('bytes 2-4/*')).toEqual({
      firstBytePosition: 2,
      lastBytePosition: 4,
      instanceLength: undefined
    });
    expect(() => rangeRequestTokenizer.parseContentRange('')).toThrow('Content range must be provided');
    expect(() => rangeRequestTokenizer.parseContentRange('items 2-4/10')).toThrow(/Unknown Content-Range syntax/);
  });

  it('Support random-access-read', async () => {
    const fixturePath = path.join(__dirname, 'fixture', '02 - Poxfil - Solid Ground.mp3');
    const rangeRequestClient = new FsRangeRequestClient(fixturePath);
    const tokenizer = await rangeRequestTokenizer.tokenizer(rangeRequestClient, config);

    const textDecoder = new TextDecoder('utf-8');

    try {
      assert.strictEqual(tokenizer.position, 0, 'tokenizer.position');
      assert.isTrue(tokenizer.supportsRandomAccess());
      // Read ID3v1 header at the end of the file
      const id3v1HeaderSize = 128;
      const id3v1Header = new Uint8Array(id3v1HeaderSize);
      await tokenizer.readBuffer(id3v1Header, { position: tokenizer.fileInfo.size - id3v1HeaderSize });
      const id3v1Tag = textDecoder.decode(id3v1Header.subarray(0, 3));
      assert.strictEqual(id3v1Tag, 'TAG');
      assert.strictEqual(
        tokenizer.position,
        tokenizer.fileInfo.size,
        'Tokenizer position should be at the end of the file'
      );
      tokenizer.setPosition(0);
      assert.strictEqual(tokenizer.position, 0, 'Tokenizer position should be at the beginning of the file');

      // Read ID3v2 header at the beginning of the file
      const id3v2Header = new Uint8Array(3);
      await tokenizer.readBuffer(id3v2Header);
      const id3v2Tag = textDecoder.decode(id3v2Header);
      assert.strictEqual(id3v2Tag, 'ID3', 'Read start tag of ID3v2 header at the beginning of the file');
    } finally {
      await tokenizer.close();
    }
  });

  it('RangeRequestTokenizer.peekBuffer should not call loadRange with inverted range when mayBeLess is true', async () => {
    const fixturePath = path.join(__dirname, 'fixture', '02 - Poxfil - Solid Ground.mp3');
    const rangeRequestClient = new FsRangeRequestClient(fixturePath);
    const tokenizer = await rangeRequestTokenizer.tokenizer(rangeRequestClient, config);

    try {
      const size = tokenizer.fileInfo.size as number;

      const seen: RangeTuple[] = [];

      const t = tokenizer as unknown as TokenizerWithLoadRange;

      const originalLoadRange = t.loadRange.bind(tokenizer);

      t.loadRange = async (range: RangeTuple) => {
        seen.push(range);
        return originalLoadRange(range);
      };

      const buf = new Uint8Array(1024);
      const bytesRead = await tokenizer.peekBuffer(buf, { position: size + 10, mayBeLess: true });

      assert.strictEqual(bytesRead, 0);

      for (const [start, end] of seen) {
        assert.isAtMost(start, end, `loadRange called with invalid range: [${start}, ${end}]`);
      }
    } finally {
      await tokenizer.close();
    }
  });
});
