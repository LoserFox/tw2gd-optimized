import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
// Decode the mono Microsoft IMA ADPCM WAV format used by older Scratch assets.
// Godot imports PCM WAV, but rejects this compressed WAVE_FORMAT_DVI_ADPCM.
const STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73,
  80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494,
  544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499,
  2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487,
  12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
const ADJUST = [-1, -1, -1, -1, 2, 4, 6, 8];

function normalizeWav(bytes) {
  if (
    bytes.length < 12 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WAVE'
  )
    throw Error('Invalid WAV header');
  let fmt, data, fact;
  for (let p = 12; p + 8 <= bytes.length; ) {
    const size = bytes.readUInt32LE(p + 4);
    if (size > bytes.length - p - 8) throw Error('Truncated WAV chunk');
    const chunk = bytes.subarray(p + 8, p + 8 + size);
    switch (bytes.toString('ascii', p, p + 4)) {
      case 'fmt ':
        fmt = chunk;
        break;
      case 'data':
        data = chunk;
        break;
      case 'fact':
        if (size >= 4) fact = chunk.readUInt32LE(0);
        break;
    }
    p += 8 + size + (size & 1);
  }
  if (!fmt || fmt.length < 16 || !data) throw Error('Incomplete WAV');
  const tag = fmt.readUInt16LE(0);
  if (tag === 1 || tag === 3) return bytes;
  if (tag !== 17 || fmt.length < 20 || fmt.readUInt16LE(2) !== 1 || fmt.readUInt16LE(14) !== 4)
    throw Error('Unsupported WAV encoding (expected PCM or mono IMA ADPCM)');
  const rate = fmt.readUInt32LE(4),
    align = fmt.readUInt16LE(12),
    samples = fmt.readUInt16LE(18);
  if (align < 4 || samples !== 1 + (align - 4) * 2 || !rate || rate > 384000)
    throw Error('Invalid IMA ADPCM block format');
  const capacity = Math.ceil(data.length / align) * samples;
  if (capacity > 50_000_000) throw Error('Decoded WAV exceeds sample budget');
  const pcm = Buffer.alloc(capacity * 2);
  let count = 0;
  function push(v) {
    pcm.writeInt16LE(v, count++ * 2);
  }
  for (let p = 0; p < data.length; p += align) {
    const end = Math.min(p + align, data.length);
    if (end - p < 4) throw Error('Truncated IMA ADPCM block');
    let sample = data.readInt16LE(p),
      index = data[p + 2];
    if (index > 88) throw Error('Invalid ADPCM step index');
    push(sample);
    for (let i = p + 4; i < end; i++)
      for (const nibble of [data[i] & 15, data[i] >> 4]) {
        const step = STEPS[index];
        const diff = ((2 * (nibble & 7) + 1) * step) >> 3;
        sample = Math.max(-32768, Math.min(32767, sample + (nibble & 8 ? -diff : diff)));
        index = Math.max(0, Math.min(88, index + ADJUST[nibble & 7]));
        push(sample);
      }
  }
  if (fact !== undefined && fact > 0) count = Math.min(count, fact);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + count * 2, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(count * 2, 40);
  return Buffer.concat([header, pcm.subarray(0, count * 2)]);
}
// Scratch projects can contain media imported through tools that preserve a
// misleading extension. Godot's importers dispatch by real container.
function soundContainer(bytes, declared) {
  if (bytes.length >= 12 && bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WAVE') return 'wav';
  if (bytes.length >= 32 && bytes.toString('ascii',0,4)==='OggS' && bytes.subarray(0,128).includes(Buffer.from('vorbis'))) return 'ogg';
  if (bytes.length >= 12 && bytes.toString('ascii',4,8)==='ftyp') return 'mp4';
  if (bytes.length >= 3 && bytes.toString('ascii',0,3)==='ID3') return 'mp3';
  if (bytes.length >= 4 && bytes[0]===0xff && (bytes[1]&0xe0)===0xe0 && (bytes[1]&0x06)!==0 && (bytes[2]&0xf0)!==0xf0) return 'mp3';
  return declared;
}
// Godot cannot import AAC/MP4 as an audio resource. Decode the audio stream
// into PCM without changing channel count or sample rate; discard only video.
function decodeAudioContainer(bytes, container) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tw2gd-audio-'));
  try {
    const input=path.join(dir,'input.'+container), output=path.join(dir,'decoded.wav');
    fs.writeFileSync(input,bytes);
    const p=spawnSync(process.env.FFMPEG||'ffmpeg',['-nostdin','-v','error','-i',input,'-map','0:a:0','-c:a','pcm_s16le',output],{encoding:'utf8',timeout:120000});
    if(p.error)throw Error('FFmpeg required to decode '+container+': '+p.error.message);
    if(p.status!==0)throw Error('FFmpeg decode failed: '+p.stderr.slice(0,500));
    return normalizeWav(fs.readFileSync(output));
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
}
export { normalizeWav, soundContainer, decodeAudioContainer };
