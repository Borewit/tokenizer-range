[![Node.js CI](https://github.com/Borewit/tokenizer-range/actions/workflows/nodejs-ci.yml/badge.svg?branch=master)](https://github.com/Borewit/tokenizer-range/actions/workflows/nodejs-ci.yml)
[![CodeQL](https://github.com/Borewit/tokenizer-range/actions/workflows/codeql.yml/badge.svg?branch=master)](https://github.com/Borewit/tokenizer-range/actions/workflows/codeql.yml)
[![NPM version](https://badge.fury.io/js/%40tokenizer%2Frange.svg)](https://badge.fury.io/js/%40tokenizer%2Frange)
[![npm downloads](http://img.shields.io/npm/dm/@tokenizer/range.svg)](https://npmcharts.com/compare/@tokenizer/range?interval=30)
[![codecov](https://codecov.io/gh/Borewit/tokenizer-range/branch/master/graph/badge.svg)](https://codecov.io/gh/Borewit/tokenizer-range)
[![Known Vulnerabilities](https://snyk.io/test/github/Borewit/tokenizer-range/badge.svg?targetFile=package.json)](https://snyk.io/test/github/Borewit/tokenizer-range?targetFile=package.json)

# @tokenizer/range

Adapter which provides a [strtok3 _tokenizer_](https://github.com/Borewit/strtok3#tokenizer) on top of [RFC-7233](https://tools.ietf.org/html/rfc7233#section-2.3) [range requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Range_requests).

It is an **abstract** module which implements the range request mechanism, to be used by different implementations, like:
* [@tokenizer/http](https://github.com/Borewit/tokenizer-http): An HTTP(S) client
* [@tokenizer/s3](https://github.com/Borewit/tokenizer-s3): An S3 client

## Compatibility
This module can be used both in the browser and in [Node.js](https://nodejs.org) 18 or later.
The Node.js minimum matches the existing `strtok3` dependency; Node.js 16 is no longer advertised.

Development installs and builds use Node.js 24 and the Yarn version pinned in `package.json`.
Run `corepack enable yarn`, `yarn install --immutable`, then `yarn build` before `yarn test` or `yarn test-coverage`.
Vitest runs the compiled JavaScript on Node.js 22.12+, 24, and 26 in CI.
Coverage is collected in a separate Node.js 24 job and uploaded to Codecov.

## Installation

Install using [npm](https://www.npmjs.com/get-npm):
```shell script
npm install @tokenizer/range
```

or using [yarn](https://yarnpkg.com/):
```shell script
yarn add @tokenizer/range
```

## Usage

To read from a URL or from S3, use [@tokenizer/http](https://github.com/Borewit/tokenizer-http) or [@tokenizer/s3](https://github.com/Borewit/tokenizer-s3), which create the tokenizer for you.

For another source, pass your own [`IRangeRequestClient`](#range-request-client).
The client must report the size of the file, or a Content-Range with the file size; creating a tokenizer for a file of unknown size rejects.

```js
import { tokenizer } from '@tokenizer/range';

async function readPrefix(rangeRequestClient) {
  const reader = await tokenizer(rangeRequestClient);
  try {
    const prefix = new Uint8Array(16);
    const bytesRead = await reader.readBuffer(prefix, { mayBeLess: true });
    return prefix.subarray(0, bytesRead);
  } finally {
    await reader.close();
  }
}
```

The result is a random-access tokenizer: change the read position with `setPosition()`, or pass a `position` when reading.
A read beyond the end of the file rejects with the `EndOfStreamError` of strtok3, unless `mayBeLess` is set.

### Options

Pass options as second argument: `tokenizer(rangeRequestClient, options)`.

| Option              | Type                  | Default    | Description |
| ------------------- | --------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `avoidHeadRequests` | `boolean`             | `false`    | Determine the file size with a range request instead of a HEAD request. |
| `initialChunkSize`  | `number`              | `4096`     | Number of bytes requested to determine the file size without a HEAD request, at least `minimumChunkSize`. These bytes are kept, so reading them needs no other request. |
| `minimumChunkSize`  | `number`              | `1024`     | Minimum number of bytes to request at once. The request size grows up to 1 MiB while reading sequentially. |
| `abortSignal`       | `AbortSignal`         |            | Cancels the tokenizer, see [cancellation and timeouts](#cancellation-and-timeouts). |
| `maxBufferSize`     | `number`              | `Infinity` | Maximum length of a token read with `readToken()` or `peekToken()`. Does not limit buffers you provide, nor the fetched ranges. |
| `onClose`           | `() => Promise<void>` |            | Called once by `close()`, after the range client is aborted. |

Fetched ranges are kept in memory for the lifetime of the tokenizer.

### Overlapping reads

`peekBuffer()` and `peekToken()` calls with an explicit position may overlap each other, to read separate parts of a file in parallel.
A peek waits for a pending request which covers its first missing byte, instead of requesting it again.
The range client must support concurrent `getResponse()` calls.

### Prefetching

Wrap the tokenizer in the [`ReadAheadTokenizer`](https://github.com/Borewit/strtok3#readaheadtokenizer-class) of strtok3 10.9 or later to request parts of the file before they are read.
This saves round trips, for example when a parser needs both the start and the end of a file.

Install strtok3 as a dependency of your project:
```shell script
npm install strtok3
```

```js
import { tokenizer } from '@tokenizer/range';
import { ReadAheadTokenizer } from 'strtok3';

async function readHeadAndTail(rangeRequestClient) {
  const source = await tokenizer(rangeRequestClient);
  const reader = new ReadAheadTokenizer(source, {
    windowSize: 1024,
    onClose: () => source.close()
  });
  try {
    const { size } = reader.fileInfo;
    // Requested in parallel
    reader.prefetch(0, 4096);
    reader.prefetch(Math.max(0, size - 128), 128);

    const head = new Uint8Array(16);
    const tail = new Uint8Array(Math.min(128, size));
    const bytesRead = await reader.readBuffer(head, { mayBeLess: true });
    await reader.readBuffer(tail, { position: size - tail.length });
    return { head: head.subarray(0, bytesRead), tail };
  } finally {
    await reader.close();
  }
}
```

Set `windowSize` to the `minimumChunkSize` of the range tokenizer, 1024 by default.
With the larger default of `ReadAheadTokenizer`, each read elsewhere in the file downloads 16 KiB.
Leave `maxWindowSize` of strtok3 10.11 unset: the range tokenizer already grows its requests while reading sequentially.

### Cancellation and timeouts

Pass an `AbortSignal` as `abortSignal` to cancel the tokenizer.
When the signal fires, the range client's `abort()` is called; what that cancels depends on the client.
Reads started or failing after that, and calls of `ignore()`, reject with the abort reason.
Calling `abort()` on the tokenizer has the same effect, with the `AbortError` of strtok3 as the reason.

```js
const reader = await tokenizer(rangeRequestClient, {
  abortSignal: AbortSignal.timeout(10_000)
});
```

`timeoutInSec` is deprecated and has no effect; use `abortSignal` instead.

## Range-request-client

The `IRangeRequestClient` defines the interface to map, presumably an HTTP client, to the range request mechanism.

```ts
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
```

For further details of the interface see: [lib/types.ts](lib/types.ts)

Provide the response body as a stream with the optional `body()` of `IRangeRequestResponse`, if the client can.
A server which sends more bytes than its Content-Range announces, or than the file without a Content-Range, is then stopped, instead of loading everything it sends into memory:

```js
return {
  // size, contentRange, ...
  arrayBuffer: async () => new Uint8Array(await response.arrayBuffer()),
  body: response.body ? () => response.body : undefined
};
```

Without `body()`, `arrayBuffer()` is called, and such a body is rejected only once received: limiting what is received is up to the client.
A range larger than requested is accepted either way, if it lies within the file.

Example implementations of the `IRangeRequestClient` interface:
* [@tokenizer/s3](https://github.com/Borewit/tokenizer-s3/blob/master/lib/s3-request.ts)
* [@tokenizer/http](https://github.com/Borewit/tokenizer-http/blob/master/lib/http-client.ts)

<div align="center">
  <h2>Sponsors</h2>
  <br />
  <a href="https://coderabbit.link/borewit">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="image/coderabbit-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="image/coderabbit-light.svg" />
      <img src="image/coderabbit-light.svg" alt="CodeRabbit" width="360" />
    </picture>
  </a>
  <br />
  <p>Code reviews powered by CodeRabbit</p>
</div>

## Licence

[MIT License](LICENSE.txt)
