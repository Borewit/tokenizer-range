export interface IChunk {
  offset: number;
  data: Uint8Array;
}

/**
 * Keeps track of data chunks (partial downloaded file fragments).
 *
 * Chunks are sorted by offset and never overlap; adjacent chunks are kept apart, so adding data copies at most the stored bytes it partly overlaps.
 *
 * Based on "ChunkedFileData"  written by António Afonso
 * https://github.com/aadsm/jsmediatags/blob/master/src/ChunkedFileData.js
 */
export class ChunkedFileData {
  private readonly _fileData: IChunk[] = [];

  /**
   * Adds data to the file storage at a specific offset.
   * The new data replaces stored bytes it overlaps; the bytes kept from a partly overlapped chunk are copied,
   * so the replaced buffer is not kept alive.
   */
  public addData(offset: number, data: Uint8Array): void {
    if (data.byteLength === 0) {
      return;
    }
    const end = offset + data.byteLength;
    const first = this._firstChunkEndingAfter(offset);
    let last = first;
    while (last < this._fileData.length && this._fileData[last].offset < end) {
      last++;
    }

    const chunks: IChunk[] = [];
    if (first < last) {
      const head = this._fileData[first];
      if (head.offset < offset) {
        chunks.push({ offset: head.offset, data: head.data.slice(0, offset - head.offset) });
      }
    }
    chunks.push({ offset, data });
    if (first < last) {
      const tail = this._fileData[last - 1];
      if (tail.offset + tail.data.byteLength > end) {
        chunks.push({ offset: end, data: tail.data.slice(end - tail.offset) });
      }
    }
    this._fileData.splice(first, last - first, ...chunks);
  }

  /**
   * @param offsetStart - First byte position
   * @param offsetEnd - Last byte position (inclusive)
   * @return True if every byte in the range is stored
   */
  public hasDataRange(offsetStart: number, offsetEnd: number): boolean {
    return this.firstMissingPosition(offsetStart, offsetEnd) > offsetEnd;
  }

  /**
   * @param offsetStart - First byte position
   * @param offsetEnd - Last byte position (inclusive)
   * @return Position of the first byte in the range which is not stored, or `offsetEnd + 1` if every byte is stored
   */
  public firstMissingPosition(offsetStart: number, offsetEnd: number): number {
    let position = offsetStart;
    for (let i = this._firstChunkEndingAfter(offsetStart); i < this._fileData.length && position <= offsetEnd; i++) {
      const chunk = this._fileData[i];
      if (chunk.offset > position) {
        return position;
      }
      position = chunk.offset + chunk.data.byteLength;
    }
    return Math.min(position, offsetEnd + 1);
  }

  /**
   * Copy stored data into a buffer, up to the first byte not stored
   * @param buffer - Target buffer
   * @param offset - Offset in the target buffer
   * @param position - File position to read from
   * @param length - Number of bytes to read
   * @return Number of bytes copied
   */
  public readToBuffer(buffer: Uint8Array, offset: number, position: number, length: number): number {
    let copied = 0;
    for (let i = this._firstChunkEndingAfter(position); i < this._fileData.length && copied < length; i++) {
      const chunk = this._fileData[i];
      const filePosition = position + copied;
      if (chunk.offset > filePosition) {
        break;
      }
      const chunkOffset = filePosition - chunk.offset;
      const chunkLength = Math.min(length - copied, chunk.data.byteLength - chunkOffset);
      buffer.set(chunk.data.subarray(chunkOffset, chunkOffset + chunkLength), offset + copied);
      copied += chunkLength;
    }
    return copied;
  }

  /**
   * Binary search for the first chunk which ends after the given position
   * @param position - File position
   * @return Index of that chunk, or the number of chunks if all chunks end at or before the position
   */
  private _firstChunkEndingAfter(position: number): number {
    let low = 0;
    let high = this._fileData.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const chunk = this._fileData[middle];
      if (chunk.offset + chunk.data.byteLength > position) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    return low;
  }
}
