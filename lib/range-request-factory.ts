import initDebug from 'debug';
import { RangeRequestTokenizer, roundRange } from './range-request-tokenizer.js';
import type { IHeadRequestInfo, IRangeRequestClient, IRangeRequestConfig } from './types.js';

const debug = initDebug('range-request-reader');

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
    signal?.throwIfAborted();
    // Cancel pending metadata requests; the tokenizer takes over once constructed
    const abortInitialization = () => this.rangeRequestClient.abort();
    signal?.addEventListener('abort', abortInitialization, { once: true });
    try {
      let headRequestInfo: IHeadRequestInfo;
      try {
        headRequestInfo = await this.getHeadRequestInfo(signal);
      } catch (error) {
        // A client aborted by the signal may reject with its own error: report the abort reason instead
        signal?.throwIfAborted();
        throw error;
      }
      signal?.throwIfAborted();
      if (!headRequestInfo.acceptPartialRequests) {
        throw new Error('Server does not accept partial requests');
      }
      return new RangeRequestTokenizer(this.rangeRequestClient, {
        fileInfo: headRequestInfo,
        minimumChunkSize: this.config.minimumChunkSize,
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
    if (this.rangeRequestClient.getHeadInfo) {
      const info = await this.rangeRequestClient.getHeadInfo();
      if (info.size) {
        debug(
          `MIME-type=${info.mimeType}, content-length=${info.size}, accept-partial-requests=${info.acceptPartialRequests}`
        );
        return info;
      }
    }
    // Content-Length not provided by the server, fallback to
    // GET requests.
    debug('Content-Length not provided by the server, fallback to GET requests');
    signal?.throwIfAborted();
    return this.fetchFileInfoWithGetRequest();
  }

  private async fetchFileInfoWithGetRequest(): Promise<IHeadRequestInfo> {
    const range = roundRange([0, this.config.initialChunkSize], this.config.minimumChunkSize);

    const response = await this.rangeRequestClient.getResponse('GET', range);
    debug(
      `_fetchSizeWithGetRequest response: contentRange=[${response.contentRange?.firstBytePosition}-${response.contentRange?.lastBytePosition}/${response.contentRange?.instanceLength}]`
    );

    // Settle the probe body before returning or rejecting on its metadata.
    // The client may be shared, so release only this response.
    if (response.discardBody) {
      await response.discardBody();
    } else {
      await response.arrayBuffer();
    }

    if (!response.contentRange) {
      throw new Error('Failed to resolve content range (file size)');
    }
    // Read fields through property access, so getters defined on a response prototype are preserved
    const { arrayBuffer, discardBody, ...ownFields } = response;
    return {
      ...ownFields,
      size: response.size,
      mimeType: response.mimeType,
      path: response.path,
      url: response.url,
      acceptPartialRequests: response.acceptPartialRequests,
      contentRange: response.contentRange
    } as IHeadRequestInfo;
  }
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

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}
