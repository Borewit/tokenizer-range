import { createDebug } from 'obug';
import { throwIfAborted } from './abort-signal.js';
import type { IChunk } from './chunked-file-data.js';
import { RangeRequestTokenizer, roundRange } from './range-request-tokenizer.js';
import { discardResponseBody, readResponseBody } from './response-body.js';
import type {
  IContentRangeType,
  IHeadRequestInfo,
  IRangeRequestClient,
  IRangeRequestConfig,
  IRangeRequestResponse
} from './types.js';

const debug = createDebug('range-request-reader');

interface IInternalRangeRequestConfig extends IRangeRequestConfig {
  avoidHeadRequests: boolean;
  initialChunkSize: number;
  minimumChunkSize: number;
}

export class RangeRequestFactory {
  public config: IInternalRangeRequestConfig = {
    avoidHeadRequests: false,
    initialChunkSize: 4 * 1024,
    minimumChunkSize: 1024
  };

  /** Start of the file, received with the request which determined the file size */
  private initialData?: IChunk;

  constructor(private rangeRequestClient: IRangeRequestClient) {}

  public async initTokenizer(config?: IRangeRequestConfig): Promise<RangeRequestTokenizer> {
    // Read the options once, so the values validated are the values used after awaiting metadata
    const { abortSignal: signal, maxBufferSize, onClose } = config ?? {};
    if (config) {
      // Options passed as undefined keep their default
      const defined = Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
      const merged: IInternalRangeRequestConfig = { ...this.config, ...defined };
      validateChunkSize(merged.initialChunkSize, 'initialChunkSize');
      validateChunkSize(merged.minimumChunkSize, 'minimumChunkSize');
      if (
        maxBufferSize !== undefined &&
        maxBufferSize !== Number.POSITIVE_INFINITY &&
        !isPositiveSafeInteger(maxBufferSize)
      ) {
        throw new RangeError('maxBufferSize must be a positive safe integer or Infinity');
      }
      this.config = merged;
    }
    throwIfAborted(signal);
    // Cancel pending metadata requests; the tokenizer takes over once constructed
    const abortInitialization = () => this.rangeRequestClient.abort();
    signal?.addEventListener('abort', abortInitialization, { once: true });
    try {
      let headRequestInfo: IHeadRequestInfo;
      try {
        headRequestInfo = await this.getHeadRequestInfo(signal);
      } catch (error) {
        // A client aborted by the signal may reject with its own error: report the abort reason instead
        throwIfAborted(signal);
        throw error;
      }
      throwIfAborted(signal);
      if (!headRequestInfo.acceptPartialRequests) {
        throw new Error('Server does not accept partial requests');
      }
      if (!isFileSize(headRequestInfo.size)) {
        throw new Error('File size is unknown: the range-request client did not report it');
      }
      return new RangeRequestTokenizer(this.rangeRequestClient, {
        fileInfo: headRequestInfo,
        minimumChunkSize: this.config.minimumChunkSize,
        initialData: this.initialData,
        abortSignal: signal,
        maxBufferSize,
        onClose
      });
    } finally {
      signal?.removeEventListener('abort', abortInitialization);
    }
  }

  /**
   * Get file information, an HTTP-client may implement this doing a HEAD request
   * @param signal - Abort signal of the current initialization, checked before a fallback GET request
   * @return Promise with head-request-info, extending tokenizer file-info.
   */
  public getHeadRequestInfo(signal?: AbortSignal): Promise<IHeadRequestInfo> {
    return this.config.avoidHeadRequests
      ? this.fetchFileInfoWithGetRequest()
      : this.fetchFileInfoWithHeadRequest(signal);
  }

  private async fetchFileInfoWithHeadRequest(signal?: AbortSignal): Promise<IHeadRequestInfo> {
    debug('_fetchSizeWithHeadRequest()');
    let headInfo: IHeadRequestInfo | undefined;
    if (this.rangeRequestClient.getHeadInfo) {
      headInfo = await this.rangeRequestClient.getHeadInfo();
      if (headInfo.size) {
        debug(
          `MIME-type=${headInfo.mimeType}, content-length=${headInfo.size}, accept-partial-requests=${headInfo.acceptPartialRequests}`
        );
        return headInfo;
      }
    }
    // Content-Length not provided by the server, fallback to
    // GET requests.
    debug('Content-Length not provided by the server, fallback to GET requests');
    throwIfAborted(signal);
    const probeInfo = await this.fetchFileInfoWithGetRequest();
    if (!headInfo) {
      return probeInfo;
    }
    // Keep HEAD metadata the probe does not provide; defined probe values win
    const definedProbeInfo = Object.fromEntries(Object.entries(probeInfo).filter(([, value]) => value !== undefined));
    // A HEAD size of 0 triggered the fallback, so only the probe can set the size
    const { size, ...headFields } = toFileInfo(headInfo);
    return { ...headFields, ...definedProbeInfo } as IHeadRequestInfo;
  }

  private async fetchFileInfoWithGetRequest(): Promise<IHeadRequestInfo> {
    const range = roundRange([0, this.config.initialChunkSize - 1], this.config.minimumChunkSize);

    const response = await this.rangeRequestClient.getResponse('GET', range);
    debug(
      `_fetchSizeWithGetRequest response: contentRange=[${response.contentRange?.firstBytePosition}-${response.contentRange?.lastBytePosition}/${response.contentRange?.instanceLength}]`
    );

    // Settle the probe body before returning or rejecting on its metadata.
    // The client may be shared, so release only this response.
    this.initialData = await settleProbeBody(response, range[1]);

    if (!response.contentRange) {
      throw new Error('Failed to resolve content range (file size)');
    }
    const { arrayBuffer, body, discardBody, ...fileInfo } = toFileInfo(response);
    return { ...fileInfo, size: fileInfo.size ?? fileSizeOf(response.contentRange) } as IHeadRequestInfo;
  }
}

/**
 * Read the body of the probe, to not request the start of the file again, or discard it when it is of no use
 * @param response - Response to the probe
 * @param lastRequested - Last byte position requested; a longer range is not read, as it may be the entire file
 * @return Bytes received, or undefined if they cannot be used
 */
async function settleProbeBody(response: IRangeRequestResponse, lastRequested: number): Promise<IChunk | undefined> {
  const { firstBytePosition: offset, lastBytePosition: last } = response.contentRange ?? {};
  const usable = response.acceptPartialRequests && offset !== undefined && last !== undefined && last <= lastRequested;
  if (!usable) {
    await discardResponseBody(response);
    return undefined;
  }
  // Bytes which could not be received, or do not match the Content-Range, are requested again when they are read
  try {
    const length = last - offset + 1;
    const data = await readResponseBody(response, length);
    return data.byteLength === length ? { offset, data } : undefined;
  } catch (error) {
    debug(`Failed to read the body of the initial request: ${error}`);
    return undefined;
  }
}

/**
 * Copy file info into a plain object
 * @param info - Head request info or response, possibly exposing fields through prototype getters
 * @return Own fields, plus the file info fields read through property access
 */
function toFileInfo<T extends Omit<IHeadRequestInfo, 'size'> & { size?: number; contentRange?: IContentRangeType }>(
  info: T
): T {
  return {
    ...info,
    size: info.size,
    mimeType: info.mimeType,
    path: info.path,
    url: info.url,
    acceptPartialRequests: info.acceptPartialRequests,
    contentRange: info.contentRange
  };
}

/**
 * Get the file size of a Content-Range, for a client which does not report the size itself
 * @param contentRange - Content-Range of the response which determines the file size
 * @return File size, or undefined if unknown (*)
 * @throws Error if the file size does not cover the range of the response
 */
function fileSizeOf(contentRange: IContentRangeType): number | undefined {
  const { firstBytePosition, lastBytePosition, instanceLength } = contentRange;
  if (instanceLength !== undefined && lastBytePosition !== undefined && instanceLength <= lastBytePosition) {
    throw new Error(
      `File size ${instanceLength} of Content-Range ${firstBytePosition}-${lastBytePosition} does not cover the range`
    );
  }
  return instanceLength;
}

/**
 * Validate a chunk size option
 * @param value - Chunk size in bytes
 * @param name - Option name used in the error
 * @throws RangeError if the value is not a positive safe integer
 */
function validateChunkSize(value: number, name: string): void {
  if (!isPositiveSafeInteger(value)) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

function isFileSize(value: number | undefined): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}
