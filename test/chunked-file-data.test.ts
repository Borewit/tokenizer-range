/**
 * Code based on: https://github.com/aadsm/jsmediatags/blob/386dc72f6fc96d15138c408956ca501e1b174fbd/src/__tests__/ChunkedFileData-test.js
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { ChunkedFileData, type IChunk } from '../lib/chunked-file-data.js';

function getByteAt(chunkedFileData: ChunkedFileData | PublicChunkedFileData, offset: number): number {
  const buf = new Uint8Array(1);
  const bytesRead = chunkedFileData.readToBuffer(buf, 0, offset, 1);

  if (bytesRead < 1) {
    throw new Error(`Offset ${offset} hasn't been loaded yet.`);
  }

  return buf[0];
}

function read(chunkedFileData: PublicChunkedFileData, position: number, length: number): Uint8Array {
  const buffer = new Uint8Array(length);
  expect(chunkedFileData.readToBuffer(buffer, 0, position, length)).to.eql(length);
  return buffer;
}

interface PublicChunkedFileData {
  _fileData: IChunk[];
  addData(offset: number, data: Uint8Array): void;
  hasDataRange(offsetStart: number, offsetEnd: number): boolean;
  firstMissingPosition(offsetStart: number, offsetEnd: number): number;
  readToBuffer(buffer: Uint8Array, offset: number, position: number, length: number): number;
}

describe('class ChunkedFileData', () => {
  let chunkedFileData: PublicChunkedFileData; // ToDo: currently required to access `._fileData`
  const someData = new Uint8Array(400);

  for (let i = 0; i < someData.byteLength; i++) {
    someData[i] = i;
  }

  function sliceData(offset: number, length: number) {
    return someData.slice(offset, offset + length);
  }

  beforeEach(() => {
    chunkedFileData = new ChunkedFileData() as unknown as PublicChunkedFileData;
  });

  describe('adding data', () => {
    it('should add a chunk when there are no chunks', () => {
      const offset = 100;
      const data = sliceData(offset, 50);
      chunkedFileData.addData(offset, data);

      expect(chunkedFileData._fileData.length).to.eql(1);
      const chunk = chunkedFileData._fileData[0];
      expect(chunk.offset).to.eql(offset);
      expect(chunk.data).to.eql(data);
    });

    it('should add data at the end of the list', () => {
      chunkedFileData.addData(100, sliceData(100, 50));

      const offset = 200;
      const data = sliceData(offset, 50);
      chunkedFileData.addData(offset, data);

      expect(chunkedFileData._fileData.length).to.eql(2);
      const chunk = chunkedFileData._fileData[1];
      expect(chunk.offset).to.eql(offset);
      expect(chunk.data).to.eql(data);
    });

    it('should add data at the start of the list', () => {
      chunkedFileData.addData(100, sliceData(100, 50));

      const offset = 20;
      const data = sliceData(offset, 50);
      chunkedFileData.addData(offset, data);

      expect(chunkedFileData._fileData.length).to.eql(2);
      const chunk = chunkedFileData._fileData[0];
      expect(chunk.offset).to.eql(offset);
      expect(chunk.data).to.eql(data);
    });

    it('should add data in the middle of the list', () => {
      chunkedFileData.addData(100, sliceData(100, 50));
      chunkedFileData.addData(200, sliceData(200, 50));

      const offset = 160;
      const data = sliceData(offset, 20);
      chunkedFileData.addData(offset, data);

      expect(chunkedFileData._fileData.length).to.eql(3);
      const chunk = chunkedFileData._fileData[1];
      expect(chunk.offset).to.eql(offset);
      expect(chunk.data).to.eql(data);
    });

    describe('overlapping and adjacent data', () => {
      beforeEach(() => {
        chunkedFileData.addData(100, someData.slice(100, 150));
        chunkedFileData.addData(200, someData.slice(200, 250));
        chunkedFileData.addData(300, someData.slice(300, 350));
      });

      it('should extend stored data when data has more data at the tail', () => {
        chunkedFileData.addData(120, sliceData(120, 50));

        expect(read(chunkedFileData, 100, 70)).to.eql(sliceData(100, 70));
        expect(chunkedFileData.hasDataRange(100, 169)).to.eql(true);
        expect(chunkedFileData.hasDataRange(100, 170)).to.eql(false);
      });

      it('should extend stored data when data coincides exactly with the end of a chunk', () => {
        chunkedFileData.addData(150, sliceData(150, 20));

        expect(read(chunkedFileData, 100, 70)).to.eql(sliceData(100, 70));
        expect(chunkedFileData.hasDataRange(100, 169)).to.eql(true);
      });

      it('should extend stored data when data has more data at the head', () => {
        chunkedFileData.addData(80, sliceData(80, 50));

        expect(read(chunkedFileData, 80, 70)).to.eql(sliceData(80, 70));
        expect(chunkedFileData.hasDataRange(80, 149)).to.eql(true);
        expect(chunkedFileData.hasDataRange(79, 149)).to.eql(false);
      });

      it('should extend stored data when data coincides exactly with the start of a chunk', () => {
        chunkedFileData.addData(180, sliceData(180, 20));

        expect(read(chunkedFileData, 180, 70)).to.eql(sliceData(180, 70));
        expect(chunkedFileData.hasDataRange(180, 249)).to.eql(true);
      });

      it('should join chunks when data overlaps one at the head and another at the tail', () => {
        chunkedFileData.addData(140, sliceData(140, 70));

        expect(read(chunkedFileData, 100, 150)).to.eql(sliceData(100, 150));
        expect(chunkedFileData.hasDataRange(100, 249)).to.eql(true);
      });

      it('should keep stored data when the same data is added again', () => {
        chunkedFileData.addData(100, sliceData(100, 50));

        expect(read(chunkedFileData, 100, 50)).to.eql(sliceData(100, 50));
        expect(chunkedFileData.hasDataRange(100, 150)).to.eql(false);
      });

      it('should replace chunks that are covered by new data', () => {
        chunkedFileData.addData(50, sliceData(50, 220));

        expect(read(chunkedFileData, 50, 220)).to.eql(sliceData(50, 220));
        expect(chunkedFileData._fileData.map(chunk => chunk.offset)).to.eql([50, 300]);
      });

      it('should add data that completely covers an existing chunk', () => {
        chunkedFileData.addData(100, sliceData(100, 70));

        expect(read(chunkedFileData, 100, 70)).to.eql(sliceData(100, 70));
        expect(chunkedFileData._fileData.map(chunk => chunk.offset)).to.eql([100, 200, 300]);
      });

      it('should not keep a replaced buffer alive through the bytes kept from it', () => {
        const stored = sliceData(0, 400);
        const fresh = new ChunkedFileData() as unknown as PublicChunkedFileData;
        fresh.addData(0, stored);
        fresh.addData(10, sliceData(10, 380));

        const [head, middle, tail] = fresh._fileData;
        expect(head.data.buffer).not.toBe(stored.buffer);
        expect(head.data.buffer.byteLength).toBe(10);
        expect(tail.data.buffer).not.toBe(stored.buffer);
        expect(tail.data.buffer.byteLength).toBe(10);
        expect(middle.data).toEqual(sliceData(10, 380));
        expect(read(fresh, 0, 400)).toEqual(stored);
      });

      it('should replace only the overlapped bytes of a stored chunk', () => {
        const replacement = new Uint8Array(10).fill(0xff);
        chunkedFileData.addData(120, replacement);

        expect(read(chunkedFileData, 100, 20)).to.eql(sliceData(100, 20));
        expect(read(chunkedFileData, 120, 10)).to.eql(replacement);
        expect(read(chunkedFileData, 130, 20)).to.eql(sliceData(130, 20));
        expect(chunkedFileData.hasDataRange(100, 149)).to.eql(true);
      });
    });

    describe('one-byte gaps', () => {
      it('should keep data separate when it starts one byte after a chunk', () => {
        chunkedFileData.addData(100, sliceData(100, 50));
        chunkedFileData.addData(151, sliceData(151, 10));

        expect(chunkedFileData._fileData.length).to.eql(2);
        expect(chunkedFileData._fileData[1].offset).to.eql(151);
        expect(getByteAt(chunkedFileData, 151)).to.eql(151);
        expect(() => getByteAt(chunkedFileData, 150)).toThrow(/hasn't been loaded/);
      });

      it('should keep data separate when it ends one byte before a chunk', () => {
        chunkedFileData.addData(100, sliceData(100, 50));
        chunkedFileData.addData(89, sliceData(89, 10));

        expect(chunkedFileData._fileData.length).to.eql(2);
        expect(getByteAt(chunkedFileData, 98)).to.eql(98);
        expect(() => getByteAt(chunkedFileData, 99)).toThrow(/hasn't been loaded/);
      });

      it('should join both neighbouring chunks when data fills a one-byte gap', () => {
        chunkedFileData.addData(151, sliceData(151, 10));
        chunkedFileData.addData(100, sliceData(100, 50));
        chunkedFileData.addData(150, sliceData(150, 1));

        expect(read(chunkedFileData, 100, 61)).to.eql(sliceData(100, 61));
        expect(chunkedFileData.hasDataRange(100, 160)).to.eql(true);
      });

      it('should read the bytes actually available up to a one-byte gap', () => {
        chunkedFileData.addData(100, sliceData(100, 50));
        chunkedFileData.addData(151, sliceData(151, 10));

        const buffer = new Uint8Array(20);
        expect(chunkedFileData.readToBuffer(buffer, 0, 140, 20)).to.eql(10);
        expect(buffer.subarray(0, 10)).to.eql(sliceData(140, 10));
      });
    });

    describe('sequential data', () => {
      it('should store appended data without copying stored data', () => {
        const chunks = Array.from({ length: 100 }, (_, index) => sliceData(index * 4, 4));
        chunks.forEach((chunk, index) => {
          chunkedFileData.addData(index * 4, chunk);
        });

        expect(chunkedFileData._fileData.map(chunk => chunk.data)).toEqual(chunks);
        chunkedFileData._fileData.forEach((stored, index) => {
          expect(stored.data).toBe(chunks[index]);
        });
      });

      it('should read across many adjacent chunks', () => {
        for (let offset = 0; offset < 400; offset += 4) {
          chunkedFileData.addData(offset, sliceData(offset, 4));
        }

        expect(chunkedFileData.hasDataRange(0, 399)).to.eql(true);
        expect(read(chunkedFileData, 0, 400)).to.eql(someData);
        expect(read(chunkedFileData, 13, 250)).to.eql(sliceData(13, 250));
      });

      it('should ignore empty data', () => {
        chunkedFileData.addData(100, new Uint8Array(0));

        expect(chunkedFileData._fileData.length).to.eql(0);
      });
    });
  });

  describe('chunk lookup', () => {
    beforeEach(() => {
      for (let offset = 0; offset < 400; offset += 20) {
        chunkedFileData.addData(offset, sliceData(offset, 10));
      }
    });

    it('should find data in any of many chunks', () => {
      for (let offset = 0; offset < 400; offset += 20) {
        expect(getByteAt(chunkedFileData, offset + 9)).to.eql((offset + 9) % 256);
        expect(() => getByteAt(chunkedFileData, offset + 10)).toThrow(/hasn't been loaded/);
      }
    });

    it('should report gaps between many chunks', () => {
      expect(chunkedFileData.hasDataRange(380, 389)).to.eql(true);
      expect(chunkedFileData.hasDataRange(380, 390)).to.eql(false);
      expect(chunkedFileData.hasDataRange(395, 399)).to.eql(false);
      expect(chunkedFileData.hasDataRange(500, 510)).to.eql(false);
    });

    it('should keep chunks sorted when data is added out of order', () => {
      chunkedFileData.addData(15, sliceData(15, 3));
      chunkedFileData.addData(395, sliceData(395, 5));

      const offsets = chunkedFileData._fileData.map(chunk => chunk.offset);
      expect(offsets).to.eql([...offsets].sort((a, b) => a - b));
      expect(getByteAt(chunkedFileData, 16)).to.eql(16);
      expect(getByteAt(chunkedFileData, 399)).to.eql(399 % 256);
    });
  });

  describe('firstMissingPosition', () => {
    beforeEach(() => {
      chunkedFileData.addData(100, someData.slice(100, 150));
      chunkedFileData.addData(150, someData.slice(150, 200));
      chunkedFileData.addData(300, someData.slice(300, 350));
    });

    it('should return the start when it is not stored', () => {
      expect(chunkedFileData.firstMissingPosition(50, 120)).to.eql(50);
      expect(chunkedFileData.firstMissingPosition(250, 320)).to.eql(250);
    });

    it('should skip stored bytes across adjacent chunks', () => {
      expect(chunkedFileData.firstMissingPosition(120, 260)).to.eql(200);
    });

    it('should return the end plus one when every byte is stored', () => {
      expect(chunkedFileData.firstMissingPosition(110, 199)).to.eql(200);
      expect(chunkedFileData.firstMissingPosition(300, 349)).to.eql(350);
    });
  });

  describe('hasDataRange', () => {
    beforeEach(() => {
      chunkedFileData.addData(100, someData.slice(100, 150));
      chunkedFileData.addData(200, someData.slice(200, 250));
      chunkedFileData.addData(300, someData.slice(300, 350));
    });

    it('should not have data range when offsets are after all chunks', () => {
      const hasRange = chunkedFileData.hasDataRange(400, 500);
      expect(hasRange).to.eql(false);
    });

    it('should not have data range when offsets are in between chunks', () => {
      const hasRange = chunkedFileData.hasDataRange(270, 290);
      expect(hasRange).to.eql(false);
    });

    it('should not have data range when offsets are partially overlapping a chunk', () => {
      const hasRange = chunkedFileData.hasDataRange(230, 270);
      expect(hasRange).to.eql(false);
    });

    it('should have data range when offsets are completely overlapping a chunk', () => {
      const hasRange = chunkedFileData.hasDataRange(210, 240);
      expect(hasRange).to.eql(true);
    });

    it('should have data range when offsets match a chunk', () => {
      const hasRange = chunkedFileData.hasDataRange(200, 249);
      expect(hasRange).to.eql(true);
    });

    it('should not have data range when offsets does not match a chunk by 1', () => {
      const hasRange = chunkedFileData.hasDataRange(200, 250);
      expect(hasRange).to.eql(false);
    });
  });

  it('should read data when offsets match', () => {
    chunkedFileData.addData(0, new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]));
    const iByte = getByteAt(chunkedFileData, 2);

    expect(iByte).to.eql(0x03);
  });

  it('should read data when offsets are mapped', () => {
    chunkedFileData.addData(100, new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]));
    const iByte = getByteAt(chunkedFileData, 102);

    expect(iByte).to.eql(0x03);
  });

  it('should read data from the right range', () => {
    chunkedFileData.addData(100, new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]));
    chunkedFileData.addData(200, new Uint8Array([0x11, 0x12, 0x13, 0x14, 0x15]));
    const iByte = getByteAt(chunkedFileData, 202);

    expect(iByte).to.eql(0x13);
  });

  it('should fail to read when data is not loaded before any chunks', () => {
    chunkedFileData.addData(100, new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]));

    expect(() => {
      getByteAt(chunkedFileData, 0);
    }).throw();
  });

  it('should fail to read when data is not loaded between chunks', () => {
    chunkedFileData.addData(0, new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]));
    chunkedFileData.addData(100, new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]));

    expect(() => {
      getByteAt(chunkedFileData, 50);
    }).throw();
  });

  it('should fail to read when data is not loaded after all chunks', () => {
    chunkedFileData.addData(0, new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]));

    expect(() => {
      getByteAt(chunkedFileData, 100);
    }).throw();
  });

  it('should add TypedArrays', () => {
    const intArray = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]);
    chunkedFileData.addData(5, intArray);

    expect(() => {
      // Append
      chunkedFileData.addData(6, intArray);
      // Prepend
      chunkedFileData.addData(1, intArray);
    }).not.throw();
  });
});
