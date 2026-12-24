import test from 'node:test';
import assert from 'node:assert/strict';
import {crc32, deflateSync, inflateSync} from 'node:zlib';
import {sparseTexture} from '../src/sparse-textures.ts';

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

function png(width, height, rgba, colorType = 6) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = colorType;
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('sparse texture keeps every nonzero alpha in a tiled page table', () => {
  const width = 1024, height = 1024;
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const at = (y * width + x) * 4;
    rgba[at] = 255; rgba[at + 1] = 0; rgba[at + 2] = 0; rgba[at + 3] = 255;
  }
  const edge = (100 * width + 100) * 4;
  rgba[edge] = 10; rgba[edge + 1] = 20; rgba[edge + 2] = 30; rgba[edge + 3] = 1;

  const result = sparseTexture(png(width, height, rgba));
  assert.equal(result.width, width);
  assert.equal(result.height, height);
  assert.equal(result.count, 2);
  assert.equal(result.packedHeight, 64);

  const sheet = inflateSync(Buffer.from(result.encoded, 'base64'));
  assert.equal(sheet.length, 256 * 64 * 4);
  assert.equal(sheet[(0 * 256 + 0) * 4 + 3], 1);
  assert.equal(sheet[(3 * 256 + 3) * 4 + 3], 2);
  assert.deepEqual([...sheet.subarray((32 * 256 + 0) * 4, (32 * 256 + 0) * 4 + 4)], [255, 0, 0, 255]);
  assert.deepEqual([...sheet.subarray((36 * 256 + 36) * 4, (36 * 256 + 36) * 4 + 4)], [10, 20, 30, 1]);
});

test('sparse texture declines non-RGBA or undersized images', () => {
  const rgba = Buffer.alloc(1024 * 1024 * 4);
  assert.equal(sparseTexture(png(1024, 1024, rgba, 2)), null);
  assert.equal(sparseTexture(png(512, 512, Buffer.alloc(512 * 512 * 4))), null);
});

test('trim ignores near-transparent fringe that would widen the full canvas', () => {
  const width = 1024, height = 1024;
  const rgba = Buffer.alloc(width * height * 4);
  const put = (x, y, alpha) => {
    const at = (y * width + x) * 4;
    rgba[at] = 200; rgba[at + 1] = 40; rgba[at + 2] = 10; rgba[at + 3] = alpha;
  };
  for (let y = 400; y < 432; y++) for (let x = 500; x < 532; x++) put(x, y, 255);
  put(0, 0, 1);
  put(1023, 1023, 1);

  const full = sparseTexture(png(width, height, rgba), 1);
  assert.deepEqual(full.rect, {x: 0, y: 0, width: 1024, height: 1024});

  const trimmed = sparseTexture(png(width, height, rgba), 2);
  assert.deepEqual(trimmed.rect, {x: 500, y: 400, width: 32, height: 32});
  assert.equal(trimmed.count, 1);
  assert.equal(trimmed.pageRows, 1);
  assert.equal(trimmed.packedHeight, 33);
  assert.equal(trimmed.width, width);
  assert.equal(trimmed.height, height);

  const sheet = inflateSync(Buffer.from(trimmed.encoded, 'base64'));
  assert.equal(sheet.length, 256 * 33 * 4);
  assert.equal(sheet[(0 * 256 + 0) * 4 + 3], 1);
  assert.deepEqual([...sheet.subarray((32 * 256 + 0) * 4, (32 * 256 + 0) * 4 + 4)], [200, 40, 10, 255]);
});

