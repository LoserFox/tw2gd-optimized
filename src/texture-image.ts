import {crc32, deflateSync, inflateSync} from 'node:zlib';

// Shared PNG layer for texture packing. Only 8-bit non-interlaced RGBA is
// decoded: any other layout declines so callers keep the original asset
// instead of silently changing pixels.

export type Raster = {width: number; height: number; rgba: Buffer};
export type Box = {x: number; y: number; width: number; height: number};

const signature = '89504e470d0a1a0a';

function paeth(a: number, b: number, c: number) {
  const da = Math.abs(b-c), db = Math.abs(a-c), dc = Math.abs(a+b-2*c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([head, body, crc]);
}

export function decodePng(png: Buffer): Raster | null {
  if (png.length < 45 || png.toString('hex', 0, 8) !== signature ||
      png.toString('ascii', 12, 16) !== 'IHDR' || png.readUInt32BE(8) !== 13) return null;
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (!width || !height || width > 16384 || height > 16384) return null;
  if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) return null;
  const chunks: Buffer[] = [];
  let complete = false;
  for (let start = 8; start + 12 <= png.length;) {
    const end = start + 8 + png.readUInt32BE(start);
    if (end + 4 > png.length || crc32(png.subarray(start + 4, end)) !== png.readUInt32BE(end)) return null;
    const kind = png.toString('ascii', start + 4, start + 8);
    if (kind === 'acTL') return null;
    if (kind === 'IDAT') chunks.push(png.subarray(start + 8, end));
    if (kind === 'IEND') {complete = true; break;}
    start = end + 4;
  }
  if (!complete || !chunks.length) return null;
  const stride = 1 + 4*width;
  let data: Buffer;
  try { data = inflateSync(Buffer.concat(chunks), {maxOutputLength: stride*height}); }
  catch { return null; }
  if (data.length !== stride*height) return null;
  const rgba = Buffer.alloc(4*width*height);
  for (let y = 0; y < height; y++) {
    const base = y*stride, filter = data[base];
    if (filter > 4) return null;
    // Unfilter in place. Later predictors read earlier rows and columns.
    if (filter) for (let i = base+1; i < base+stride; i++) {
      const x = i-(base+1);
      const a = x >= 4 ? data[i-4] : 0, b = y ? data[i-stride] : 0;
      data[i] += filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a+b) >> 1 :
        paeth(a, b, x >= 4 && y ? data[i-stride-4] : 0);
    }
    data.copy(rgba, y*4*width, base+1, base+stride);
  }
  return {width, height, rgba};
}

export function encodePng(raster: Raster): Buffer {
  const {width, height, rgba} = raster;
  const stride = 1+4*width;
  const raw = Buffer.alloc(stride*height);
  for (let y = 0; y < height; y++) {
    raw[y*stride] = 0;
    rgba.copy(raw, y*stride+1, y*4*width, (y+1)*4*width);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 6;
  return Buffer.concat([
    Buffer.from(signature, 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, {level: 9})),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Bounding box of pixels at or above the alpha threshold. Scratch exports
// often carry alpha=1/255 fringe pixels that stretch the box to the full
// canvas, so the threshold is explicit and defaults to 2.
export function trimBounds(raster: Raster, threshold = 2): Box {
  const {width, height, rgba} = raster;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y*width+x)*4+3] < threshold) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return {x: 0, y: 0, width: 0, height: 0};
  return {x: minX, y: minY, width: maxX-minX+1, height: maxY-minY+1};
}

export function cropRaster(raster: Raster, box: Box): Raster {
  const rgba = Buffer.alloc(4*box.width*box.height);
  const row = 4*box.width;
  for (let y = 0; y < box.height; y++)
    raster.rgba.copy(rgba, y*row, ((box.y+y)*raster.width+box.x)*4, ((box.y+y)*raster.width+box.x+box.width)*4);
  return {width: box.width, height: box.height, rgba};
}

