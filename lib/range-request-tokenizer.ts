import { createDebug } from 'obug';
import {
  AbortError,
  AbstractRandomAccessTokenizer,
  EndOfStreamError,
  type IGetToken,
  type INormalizedReadChunkOptions,
  type IRandomAccessFileInfo
} from 'strtok3';
import { throwIfAborted } from './abort-signal.js';
import { ChunkedFileData, type IChunk } from './chunked-file-data.js';
import { discardResponseBody, readResponseBody } from './response-body.js';
import type { IContentRangeType, IHeadRequestInfo, IRangeRequestClient, IRangeRequestConfig } from './types.js';

const debug = createDebug('range-request-reader');

interface IRangeRequestTokenizerOptions extends Pick<IRangeRequestConfig, 'abortSignal' | 'maxBufferSize' | 'onClose'> {
  fileInfo: IHeadRequestInfo;
  minimumChunkSize: number;
  /** Bytes already received while determining the file information */
  initialData?: IChunk;
}

interface IPendingRequest {
  /** First and last byte requested */
  range: [number, number];
  /** Settles after the response is cached, or the request failed */
  done: Promise<void>;
  /** The tokenizer was aborted while the request was pending */
  aborted: boolean;
}

/**
 * Upper bound for growing the request size on sequential reads, unless `minimumChunkSize` is larger
 */
const maxSequentialChunkSize = 1024 * 1024;

/**
 * RangeRequestTokenizer is tokenizer which is an adapter for range-request clients.
 * Typically, HTTP clients implementing the HTTP Range Requests (https://tools.ietf.org/html/rfc7233)
 *
 * Inspired by "XHR Reader"  written by António Afonso
 * https://github.com/aadsm/jsmediatags/blob/master/src/XhrFileReader.js
 */
export class RangeRequestTokenizer extends AbstractRandomAccessTokenizer {
  private _fileData: ChunkedFileData;
  // Position after the last fetched byte, and the size of the next request when reading on from there
  private sequentialPosition = -1;
  private sequentialChunkSize: number;
  private readonly pendingRequests = new Set<IPendingRequest>();
  // Set by abort(), not by the abort which is part of close()
  private aborted = false;
  private closing = false;

  public readonly fileInfo: IRandomAccessFileInfo;

  constructor(
    private rangeRequestClient: IRangeRequestClient,
    private options: IRangeRequestTokenizerOptions
  ) {
    // The base class forwards the abort signal to abort() and detaches it on abort or close
    super({
      fileInfo: options.fileInfo,
      abortSignal: options.abortSignal,
      maxBufferSize: options.maxBufferSize,
      onClose: options.onClose
    });
    this.fileInfo = options.fileInfo;
    this._fileData = new ChunkedFileData();
    this.sequentialChunkSize = options.minimumChunkSize;
    if (options.initialData) {
      const { offset, data } = options.initialData;
      this._fileData.addData(offset, data);
      this.sequentialPosition = offset + data.byteLength;
    }
  }

  /**
   * Copy bytes from the cache, after requesting those not cached
   * @param target - Target `Uint8Array` to fill from index 0
   * @param options - Validated position, length and partial-read behavior
   * @returns Number of bytes copied
   * @throws EndOfStreamError if the range exceeds the file and `mayBeLess` is not set
   */
  protected async readAt(target: Uint8Array, options: INormalizedReadChunkOptions): Promise<number> {
    // After abort, reject also for cached ranges
    this.assertNotAborted();
    const { position, length: requested, mayBeLess } = options;
    const size = this.fileInfo.size;

    const available = Math.max(0, size - position);
    if (!mayBeLess && requested > available) {
      debug(`read of ${requested} bytes at position ${position} exceeds EOF ${size}`);
      throw new EndOfStreamError();
    }

    const length = Math.min(requested, available);
    if (length === 0) {
      return 0;
    }

    const lastPos = position + length - 1;

    try {
      await this.loadRange([position, lastPos]);
    } catch (error) {
      // An aborted client may reject with its own error: report the abort instead
      this.assertNotAborted();
      throw error;
    }
    // loadRange guarantees the requested bytes are cached
    return this._fileData.readToBuffer(target, 0, position, length);
  }

  // The token methods compare with the file size before reading: after abort, do not report the end of the file instead
  public async readToken<Value>(token: IGetToken<Value>, position?: number): Promise<Value> {
    this.assertNotAborted();
    return super.readToken(token, position);
  }

  public async peekToken<Value>(token: IGetToken<Value>, position?: number | null): Promise<Value> {
    this.assertNotAborted();
    return super.peekToken(token, position);
  }

  // Moves the position without reading
  public async ignore(length: number): Promise<number> {
    this.assertNotAborted();
    return super.ignore(length);
  }

  public async abort(): Promise<void> {
    this.aborted ||= !this.closing;
    for (const pending of this.pendingRequests) {
      pending.aborted = true;
    }
    await super.abort();
    this.rangeRequestClient.abort();
  }

  protected async closeOnce(): Promise<void> {
    this.closing = true;
    await super.closeOnce();
  }

  /**
   * @throws The reason of the abort signal, or AbortError after `abort()`
   */
  private assertNotAborted(): void {
    throwIfAborted(this.options.abortSignal);
    if (this.aborted) {
      throw new AbortError();
    }
  }

  private async loadRange(range: [number, number]): Promise<void> {
    debug(`request range ${range[0]}..${range[1]}`);

    if (range[0] > (this.fileInfo.size as number) - 1) {
      throw new Error('End-Of-File');
    }

    for (;;) {
      // Request only from the first byte not cached
      const requestedStart = this._fileData.firstMissingPosition(range[0], range[1]);
      if (requestedStart > range[1]) {
        debug('Read from cache');
        return;
      }
      const pending = this.findPendingRequest(requestedStart);
      if (!pending) {
        return this.requestRange(requestedStart, range[1]);
      }
      // Another read is already requesting these bytes
      debug(`wait for pending range ${pending.range[0]}..${pending.range[1]}`);
      let failure: unknown;
      try {
        await pending.done;
      } catch (error) {
        // The read which sent the request reports its failure, this read sends its own request unless aborted
        failure = error;
      }
      this.assertNotAborted();
      if (pending.aborted) {
        // The request may have succeeded nonetheless
        throw failure ?? new AbortError();
      }
    }
  }

  private findPendingRequest(position: number): IPendingRequest | undefined {
    for (const pending of this.pendingRequests) {
      if (position >= pending.range[0] && position <= pending.range[1]) {
        return pending;
      }
    }
    return undefined;
  }

  /**
   * Request and cache a range, which other reads can wait for
   * @param requestedStart - First byte required
   * @param requestedEnd - Last byte required; more bytes are requested up to the chunk size
   */
  private async requestRange(requestedStart: number, requestedEnd: number): Promise<void> {
    let range: [number, number] = [requestedStart, requestedEnd];
    debug(`missing range ${range[0]}..${range[1]}`);

    // Always download in multiples of CHUNK_SIZE. If we're going to make a
    // request might as well get a chunk that makes sense. The big cost is
    // establishing the connection so getting 10bytes or 1K doesn't really
    // make a difference.
    // Grow the request size while reading on from the previous request, to need fewer requests for a sequential scan
    const chunkSize =
      requestedStart === this.sequentialPosition
        ? Math.min(2 * this.sequentialChunkSize, Math.max(maxSequentialChunkSize, this.options.minimumChunkSize))
        : this.options.minimumChunkSize;
    range = roundRange(range, chunkSize);

    // Upper range should not be greater than max file size
    range[1] = Math.min((this.fileInfo.size as number) - 1, range[1]);

    debug(`blocked range: ${range[0]}..${range[1]}`);

    const pending: IPendingRequest = {
      range,
      done: this.fetchRange(range, requestedStart, requestedEnd, chunkSize),
      aborted: false
    };
    this.pendingRequests.add(pending);
    try {
      await pending.done;
    } finally {
      this.pendingRequests.delete(pending);
    }
  }

  private async fetchRange(
    range: [number, number],
    requestedStart: number,
    requestedEnd: number,
    chunkSize: number
  ): Promise<void> {
    const response = await this.rangeRequestClient.getResponse('GET', range);
    const fileSize = this.fileInfo.size as number;
    let maxLength: number;
    try {
      maxLength = maxBodyLength(response.contentRange, fileSize);
    } catch (error) {
      await discardResponseBody(response);
      throw error;
    }
    const data = await readResponseBody(response, maxLength);
    const responseStart = resolveResponseOffset(response.contentRange, fileSize, data);
    // Validate before caching, so an incomplete response neither relies on nor pollutes cached bytes
    if (responseStart > requestedStart || responseStart + data.byteLength - 1 < requestedEnd) {
      throw new Error(`Range response did not provide bytes ${requestedStart}-${requestedEnd}`);
    }
    this._fileData.addData(responseStart, data);
    this.sequentialPosition = responseStart + data.byteLength;
    // Grow from the chunk size, not from the request size: a single large read, such as embedded cover art,
    // should not inflate the request for the small reads which usually follow
    this.sequentialChunkSize = chunkSize;
  }
}

/**
 * Get the maximum length of a range response body: the length its Content-Range announces, which may exceed the
 * range requested, or the whole file without a Content-Range. Either way, never more than the file.
 * @param contentRange - Parsed Content-Range of the response, if provided
 * @param fileSize - File size
 * @return Maximum number of bytes to accept
 * @throws Error if the Content-Range does not lie within the file
 */
function maxBodyLength(contentRange: IContentRangeType | undefined, fileSize: number): number {
  const first = contentRange?.firstBytePosition;
  if (first === undefined) {
    // Without a Content-Range, only a body with the whole file is accepted (a server ignoring Range)
    return fileSize;
  }
  const last = contentRange?.lastBytePosition ?? fileSize - 1;
  if (first < 0 || first > last || last >= fileSize) {
    throw new Error(`Range response Content-Range ${first}-${last} lies outside the file of ${fileSize} bytes`);
  }
  return last - first + 1;
}

/**
 * Resolve the file offset of a range response body.
 * @param contentRange - Parsed Content-Range of the response, if provided
 * @param fileSize - File size, the length of a body without Content-Range
 * @param data - Response body
 * @returns File offset of the first byte of `data`
 */
function resolveResponseOffset(
  contentRange: IContentRangeType | undefined,
  fileSize: number,
  data: Uint8Array
): number {
  const first = contentRange?.firstBytePosition;
  if (first === undefined) {
    // Without a Content-Range, only a body with the whole file has a known offset (a server ignoring Range)
    if (data.byteLength !== fileSize) {
      throw new Error(
        `Range response without Content-Range must contain the whole file (${fileSize} bytes), got ${data.byteLength} bytes`
      );
    }
    return 0;
  }
  const last = contentRange?.lastBytePosition;
  if (last !== undefined && last - first + 1 !== data.byteLength) {
    throw new Error(`Range response body length ${data.byteLength} does not match Content-Range ${first}-${last}`);
  }
  return first;
}

export function roundRange(range: [number, number], minimumChunkSize: number): [number, number] {
  const length = range[1] - range[0] + 1;
  // const newLength = Math.ceil(length / minimum_chunk_size) * minimum_chunk_size;
  const newLength = Math.max(minimumChunkSize, length);
  return [range[0], range[0] + newLength - 1];
}

/**
 * Convert HTTP range header value to IContentRangeType
 * @param contentRange - content range
 */
export function parseContentRange(contentRange: string): IContentRangeType {
  if (!contentRange) {
    throw new Error('Content range must be provided');
  }
  debug(`parseContentRange response: contentRange=${contentRange}`);

  const parsedContentRange = contentRange.match(/bytes (\d+)-(\d+)\/(?:(\d+)|\*)/i);
  if (!parsedContentRange) {
    throw new Error(`FIXME: Unknown Content-Range syntax: ${contentRange}`);
  }

  return {
    firstBytePosition: Number.parseInt(parsedContentRange[1], 10),
    lastBytePosition: Number.parseInt(parsedContentRange[2], 10),
    instanceLength: parsedContentRange[3] ? Number.parseInt(parsedContentRange[3], 10) : undefined
  };
}
