import {deflateSync} from 'node:zlib';
import {decodePng, trimBounds} from './texture-image.ts';

// Nearest-filter RGBA8 sprites. The top rows form a page table (alpha byte =
// one-based tile number). Everything else is a tight sheet of 32px squares,
// eight tiles across. Only the alpha bounding box is stored; the texture keeps
// its logical size so collision and bounds still see the original canvas.
const tile = 32, pitch = 256;

export function sparseTexture(png: Buffer, threshold = 1) {
  const raster = decodePng(png);
  if (!raster) return null;
  const {width, height} = raster;
  if (width*height < 1024*1024 || width*height > 16*1024*1024) return null;
  const box = threshold > 1 ? trimBounds(raster, threshold) : {x: 0, y: 0, width, height};
  if (!box.width || !box.height) return null;
  const rows = Math.ceil(box.height/tile);
  const sheet = Buffer.alloc(4*pitch*(rows+32*tile));
  let count = 0;
  for (let y = box.y; y < box.y+box.height; y++) {
    for (let x = box.x; x < box.x+box.width; x++) {
      if (!raster.rgba[(y*width+x)*4+3]) continue;
      const px = x-box.x, py = y-box.y;
      const page = ((py>>5)*pitch+(px>>5))*4+3;
      if (!sheet[page]) {
        if (++count > 255) return null;
        sheet[page] = count;
      }
      const slot = sheet[page]-1;
      const dest = ((rows+(slot>>3)*tile+(py&31))*pitch+(slot&7)*tile+(px&31))*4;
      sheet.writeUInt32LE(raster.rgba.readUInt32LE((y*width+x)*4), dest);
    }
  }
  const packedHeight = rows+Math.ceil(count/8)*tile;
  // Compare against the whole canvas, not the trimmed box: a small box still
  // pays for the 256px page-table row, but it replaces the full-size texture.
  if (!count || pitch*packedHeight*4 >= width*height*4) return null;
  const pixels = sheet.subarray(0, 4*pitch*packedHeight);
  return {
    width, height, packedHeight, count, pageRows: rows,
    rect: box,
    encoded: deflateSync(pixels).toString('base64'),
  };
}

