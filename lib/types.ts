import type { IRandomAccessFileInfo, ITokenizerOptions } from 'strtok3';

export interface IRangeRequestConfig extends Pick<ITokenizerOptions, 'maxBufferSize' | 'onClose'> {
  /**
   * Calls the range client's `abort()` when fired; use `AbortSignal.timeout(ms)` for a timeout.
   */
  abortSignal?: AbortSignal;
  /**
   * @deprecated Has no effect; use `abortSignal: AbortSignal.timeout(ms)` instead.
   */
  timeoutInSec?: number;
  avoidHeadRequests?: boolean;
  /**
   * Number of bytes requested to determine the file size without a HEAD request, at least `minimumChunkSize`; default 4096.
   * These bytes are kept, so reading them needs no other request.
   */
  initialChunkSize?: number;
  minimumChunkSize?: number;
}

export interface IContentRangeType {
  /**
   * Offset in fil, integer, indicating the first byte of the range
   */
  firstBytePosition?: number;
  /**
   * Offset in fil, integer, indicating the last byte of the range
   */
  lastBytePosition?: number;
  /**
   * Total file length
   */
  instanceLength?: number;
}

/**
 * Abstract interface to HTTP response information
 */
export interface IHeadRequestInfo extends IRandomAccessFileInfo {
  /**
   * Accept partial requests
   */
  acceptPartialRequests: boolean;
}

export interface IRangeRequestResponse extends Omit<IHeadRequestInfo, 'size'> {
  /** File size; may be left out when `contentRange` provides the file size. */
  size?: number;

  /** Byte range of the body; without it, a ranged read accepts only a body with the whole file. */
  contentRange?: IContentRangeType;

  /** Read the response body and release its resources. */
  arrayBuffer: () => Promise<Uint8Array>;

  /**
   * Optionally provide the response body as a stream, which is then read instead of calling `arrayBuffer()`.
   * It protects against a server sending too much: the stream is cancelled once it has more bytes than `contentRange`
   * announces, or than the file if there is no `contentRange`.
   */
  body?: () => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;

  /** Optionally release an unread body without buffering it or aborting the client. */
  discardBody?: () => Promise<void>;
}

/**
 * Implementation of the range-request-client
 */
export interface IRangeRequestClient {
  /**
   * Head request to determine the size and MIME-type of the file
   * @return HEAD-request information
   */
  getHeadInfo?(): Promise<IHeadRequestInfo>;

  /**
   *
   * @param method - HTTP method
   * @param range - Array of 2 numbers: The range-start and range-end. An integer indicating the beginning and the end of range request in bytes.
   * @return Range request response
   */
  getResponse(method: string, range?: [number, number]): Promise<IRangeRequestResponse>;

  /**
   * Abort pending asynchronous operations
   */
  abort(): void;
}
