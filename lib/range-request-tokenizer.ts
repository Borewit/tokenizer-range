import initDebug from 'debug';
import {
  AbstractTokenizer,
  type IRandomAccessFileInfo,
  type IRandomAccessTokenizer,
  type IReadChunkOptions
} from 'strtok3';
import { ChunkedFileData } from './chunked-file-data.js';
import type { IContentRangeType, IHeadRequestInfo, IRangeRequestClient, IRangeRequestConfig } from './types.js';

const debug = initDebug('range-request-reader');

/** Read options with defaults applied and validated by `normalizeOptions` */
type INormalizedOptions = IReadChunkOptions & { position: number; length: number };

interface IRangeRequestTokenizerOptions extends Pick<IRangeRequestConfig, 'abortSignal' | 'maxBufferSize' | 'onClose'> {
  fileInfo: IHeadRequestInfo;
  minimumChunkSize: number;
}

/**
 * RangeRequestTokenizer is tokenizer which is an adapter for range-request clients.
 * Typically, HTTP clients implementing the HTTP Range Requests (https://tools.ietf.org/html/rfc7233)
 *
 * Inspired by "XHR Reader"  written by António Afonso
 * https://github.com/aadsm/jsmediatags/blob/master/src/XhrFileReader.js
 */
/**
 * Upper bound for growing the request size on sequential reads, unless `minimumChunkSize` is larger
 */
const maxSequentialChunkSize = 1024 * 1024;

export class RangeRequestTokenizer extends AbstractTokenizer implements IRandomAccessTokenizer {
  private _fileData: ChunkedFileData;
  // Position after the last fetched byte, and the size of the next request when reading on from there
  private sequentialPosition = -1;
  private sequentialChunkSize: number;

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
  }

  setPosition(position: number): void {
    this.validateLength(position, 'position');
    this.position = position;
  }

  /**
   * Read portion from stream
   * @param uint8array - Target `Uint8Array`
   * @param options - Additional read options
   * @returns Promise with number of bytes read
   */
  public async readBuffer(uint8array: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    const normalized = this.normalizeOptions(uint8array, options);
    const length = await this.peekNormalized(uint8array, normalized);
    // Move the cursor only after a successful read
    this.position = normalized.position + length;
    return length;
  }

  /**
   * Peek (read ahead) buffer from tokenizer
   * @param uint8array - Target `Uint8Array` to fill with data peek from the tokenizer-stream
   * @param options - Additional read options
   * @returns Promise with number of bytes read
   */
  public async peekBuffer(uint8array: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    return this.peekNormalized(uint8array, this.normalizeOptions(uint8array, options));
  }

  /**
   * Peek with validated options
   * @param uint8array - Target `Uint8Array` to fill with data peek from the tokenizer-stream
   * @param options - Options validated by `normalizeOptions`
   * @returns Promise with number of bytes read
   */
  private async peekNormalized(uint8array: Uint8Array, options: INormalizedOptions): Promise<number> {
    const offset = 0;
    // After abort, reject with the abort reason, also for cached ranges
    this.options.abortSignal?.throwIfAborted();
    const { position, length: requested, mayBeLess } = options;
    const size = this.fileInfo.size;

    if (requested === 0) {
      return 0;
    }

    const available = size - position;

    // Past EOF
    if (available <= 0) {
      if (mayBeLess) {
        return 0;
      }
      throw new RangeError(`peekBuffer position ${position} is beyond EOF ${size}`);
    }

    const length = mayBeLess ? Math.min(requested, available) : requested;
    if (!mayBeLess && length > available) {
      throw new RangeError(`peekBuffer length ${length} exceeds remaining ${available} at position ${position}`);
    }

    const lastPos = position + length - 1;

    try {
      await this.loadRange([position, lastPos]);
    } catch (error) {
      // A client aborted by the signal may reject with its own error: report the abort reason instead
      this.options.abortSignal?.throwIfAborted();
      throw error;
    }
    // loadRange guarantees the requested bytes are cached
    return this._fileData.readToBuffer(uint8array, offset, position, length);
  }

  public async abort(): Promise<void> {
    await super.abort();
    this.rangeRequestClient.abort();
  }

  supportsRandomAccess(): boolean {
    return true;
  }

  private async loadRange(range: [number, number]): Promise<void> {
    debug(`request range ${range[0]}..${range[1]}`);

    if (range[0] > (this.fileInfo.size as number) - 1) {
      throw new Error('End-Of-File');
    }

    // Request only from the first byte not cached
    const requestedStart = this._fileData.firstMissingPosition(range[0], range[1]);
    const requestedEnd = range[1];
    if (requestedStart > requestedEnd) {
      debug('Read from cache');
      return;
    }
    range = [requestedStart, requestedEnd];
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
    // A read larger than chunkSize sets the request size the next sequential request grows from
    const requestSize = range[1] - range[0] + 1;

    // Upper range should not be greater than max file size
    range[1] = Math.min((this.fileInfo.size as number) - 1, range[1]);

    debug(`blocked range: ${range[0]}..${range[1]}`);

    const response = await this.rangeRequestClient.getResponse('GET', range);
    const data = await response.arrayBuffer();
    const responseStart = resolveResponseOffset(response.contentRange, this.fileInfo.size as number, data);
    // Validate before caching, so an incomplete response neither relies on nor pollutes cached bytes
    if (responseStart > requestedStart || responseStart + data.byteLength - 1 < requestedEnd) {
      throw new Error(`Range response did not provide bytes ${requestedStart}-${requestedEnd}`);
    }
    this._fileData.addData(responseStart, data);
    this.sequentialPosition = responseStart + data.byteLength;
    this.sequentialChunkSize = requestSize;
  }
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
