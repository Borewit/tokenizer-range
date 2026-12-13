[![Node.js CI](https://github.com/Borewit/tokenizer-range/actions/workflows/nodejs-ci.yml/badge.svg?branch=master)](https://github.com/Borewit/tokenizer-range/actions/workflows/nodejs-ci.yml)
[![CodeQL](https://github.com/Borewit/tokenizer-range/actions/workflows/codeql.yml/badge.svg?branch=master)](https://github.com/Borewit/tokenizer-range/actions/workflows/codeql.yml)
[![NPM version](https://badge.fury.io/js/%40tokenizer%2Frange.svg)](https://badge.fury.io/js/%40tokenizer%2Frange)
[![npm downloads](http://img.shields.io/npm/dm/@tokenizer/range.svg)](https://npmcharts.com/compare/@tokenizer/range?interval=30)
[![codecov](https://codecov.io/gh/Borewit/tokenizer-range/branch/master/graph/badge.svg)](https://codecov.io/gh/Borewit/tokenizer-range)
[![Known Vulnerabilities](https://snyk.io/test/github/Borewit/tokenizer-range/badge.svg?targetFile=package.json)](https://snyk.io/test/github/Borewit/tokenizer-range?targetFile=package.json)

# @tokenizer/range

Adapter to designed to convert [strtok3 _tokenizer_](https://github.com/Borewit/strtok3#tokenizer) to [RFC-7233](https://tools.ietf.org/html/rfc7233#section-2.3) [range requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Range_requests).

It is an **abstract** module which implements the range request mechanism which can be used by different implementations, like:
* [@tokenizer/http](https://github.com/Borewit/tokenizer-http): An HTTP(S) client
* [@tokenizer/s3](https://github.com/Borewit/tokenizer-s3): An Amazon S3 client

## Compatibility
This module can be used both in the browser and in [Node.js](https://nodejs.org) 18 or later.
The Node.js minimum matches the existing `strtok3` dependency; Node.js 16 is no longer advertised.

Development installs and builds use Node.js 24 and the Yarn version pinned in `package.json`.
Run `corepack enable yarn`, `yarn install --immutable`, then `yarn build` before `yarn test` or `yarn test-coverage`.
Vitest runs the compiled JavaScript on Node.js 22.12+, 24, and 26 in CI.
Coverage is collected in a separate Node.js 24 job and uploaded to Codecov.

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

```js
(async () => {
  const config = {
    avoidHeadRequests: false
  };

  let rangeRequestClient; // HTTP implementation, or HTTP cloud access adaptor

  const tokenizer = await rangeRequestTokenizer.tokenizer(rangeRequestClient, config);
})();
```

The configuration also accepts the strtok3 tokenizer options `maxBufferSize` and `onClose`.
Fetched ranges are kept in memory for the lifetime of the tokenizer; `maxBufferSize` does not limit this cache.

### Overlapping reads

`peekBuffer()` and `peekToken()` calls with an explicit position may overlap each other, to read separate parts of a file in parallel.
A peek waits for a pending request which covers its first missing byte, instead of requesting it again.
The range client must support concurrent `getResponse()` calls.

### Cancellation and timeouts

Pass an `AbortSignal` as `abortSignal` to cancel the tokenizer.
When the signal fires, the range client's `abort()` is called; what that cancels depends on the client.
Reads started or failing after that reject with the abort reason.

```js
const tokenizer = await rangeRequestTokenizer.tokenizer(rangeRequestClient, {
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
}
```

For further details of the interface see: [lib/types.ts](lib/types.ts)

Example implementations of the `IRangeRequestClient` interface:
* [@tokenizer/s3](https://github.com/Borewit/tokenizer-s3/blob/master/lib/s3-request.ts)
* [@tokenizer/http](https://github.com/Borewit/tokenizer-http/blob/master/lib/http-client.ts)

## Licence

[MIT License](LICENSE.txt)
