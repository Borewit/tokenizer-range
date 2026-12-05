import initDebug from 'debug';
import {
  AbstractTokenizer,
  type IRandomAccessFileInfo,
  type IRandomAccessTokenizer,
  type IReadChunkOptions
} from 'strtok3';
import { ChunkedFileData } from './chunked-file-data.js';
import type { IContentRangeType, IHeadRequestInfo, IRangeRequestClient } from './types.js';

const debug = initDebug('range-request-reader');

interface IRangeRequestTokenizerOptions {
  fileInfo: IHeadRequestInfo;
  minimumChunkSize: number;
  abortSignal?: AbortSignal;
}

/**
 * RangeRequestTokenizer is tokenizer which is an adapter for range-request clients.
 * Typically, HTTP clients implementing the HTTP Range Requests (https://tools.ietf.org/html/rfc7233)
 *
 * Inspired by "XHR Reader"  written by António Afonso
 * https://github.com/aadsm/jsmediatags/blob/master/src/XhrFileReader.js
 */
export class RangeRequestTokenizer extends AbstractTokenizer implements IRandomAccessTokenizer {
  private _fileData: ChunkedFileData;

  public readonly fileInfo: IRandomAccessFileInfo;

  constructor(
    private rangeRequestClient: IRangeRequestClient,
    private options: IRangeRequestTokenizerOptions
  ) {
    super({ fileInfo: options.fileInfo });
    this.fileInfo = options.fileInfo;
    if (Number.isNaN(options.minimumChunkSize)) {
      throw new Error('minimumChunkSize must be a number');
    }
    this._fileData = new ChunkedFileData();
    this.options.abortSignal?.addEventListener('abort', () => {
      this.abort();
    });
  }

  setPosition(position: number): void {
    this.position = position;
  }

  /**
   * Read portion from stream
   * @param uint8array - Target `Uint8Array`
   * @param options - Additional read options
   * @returns Promise with number of bytes read
   */
  public async readBuffer(uint8array: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    if (options?.position) {
      this.position = options.position;
    }

    const length = await this.peekBuffer(uint8array, options);
    this.position += length;
    return length;
  }

  /**
   * Peek (read ahead) buffer from tokenizer
   * @param uint8array - Target `Uint8Array` to fill with data peek from the tokenizer-stream
   * @param options - Additional read options
   * @returns Promise with number of bytes read
   */
  public async peekBuffer(uint8array: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    const offset = 0;

    if (!this.fileInfo) {
      throw new Error('File-info missing');
    }
    const size = this.fileInfo.size as number;

    const position = options?.position !== undefined ? options.position : this.position;

    // requested length
    const requested = options?.length !== undefined ? (options.length as number) : uint8array.length - offset;
    if (requested <= 0) {
      return 0;
    }

    const available = size - position;

    // Past EOF
    if (available <= 0) {
      if (options?.mayBeLess) {
        return 0;
      }
      throw new RangeError(`peekBuffer position ${position} is beyond EOF ${size}`);
    }

    const length = options?.mayBeLess ? Math.min(requested, available) : requested;
    if (!options?.mayBeLess && length > available) {
      throw new RangeError(`peekBuffer length ${length} exceeds remaining ${available} at position ${position}`);
    }

    const lastPos = position + length - 1;

    await this.loadRange([position, lastPos]);
    // loadRange guarantees the requested bytes are cached
    return this._fileData.readToBuffer(uint8array, offset, position, length);
  }

  /**
   * Ignore number of bytes, advances the pointer in under tokenizer-stream.
   * @param length - Number of bytes to skip (ignore)
   * @return actual number of bytes ignored
   */
  public async ignore(length: number): Promise<number> {
    const bytesLeft = (this.fileInfo.size as number) - this.position;
    if (length <= bytesLeft) {
      this.position += length;
      return length;
    }
    this.position += bytesLeft;
    return bytesLeft;
  }

  public async abort(): Promise<void> {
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

    debug(`adjusted range ${range[0]}..${range[1]}`);
    if (this._fileData.hasDataRange(range[0], range[1])) {
      debug('Read from cache');
      return;
    }

    const [requestedStart, requestedEnd] = range;

    // Always download in multiples of CHUNK_SIZE. If we're going to make a
    // request might as well get a chunk that makes sense. The big cost is
    // establishing the connection so getting 10bytes or 1K doesn't really
    // make a difference.
    range = roundRange(range, this.options.minimumChunkSize);

    // Upper range should not be greater than max file size
    range[1] = Math.min((this.fileInfo.size as number) - 1, range[1]);

    debug(`blocked range: ${range[0]}..${range[1]}`);

    const response = await this.rangeRequestClient.getResponse('GET', range);
    const data = await response.arrayBuffer();
    const responseStart = resolveResponseOffset(response.contentRange, range[0], data);
    // Validate before caching, so an incomplete response neither relies on nor pollutes cached bytes
    if (responseStart > requestedStart || responseStart + data.byteLength - 1 < requestedEnd) {
      throw new Error(`Range response did not provide bytes ${requestedStart}-${requestedEnd}`);
    }
    this._fileData.addData(responseStart, data);
  }
}

/**
 * Resolve the file offset of a range response body.
 * @param contentRange - Parsed Content-Range of the response, if provided
 * @param requestedStart - First byte position requested
 * @param data - Response body
 * @returns File offset of the first byte of `data`
 */
function resolveResponseOffset(
  contentRange: IContentRangeType | undefined,
  requestedStart: number,
  data: Uint8Array
): number {
  const first = contentRange?.firstBytePosition;
  if (first === undefined) {
    // Without a Content-Range, assume the body starts at the requested offset
    return requestedStart;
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
