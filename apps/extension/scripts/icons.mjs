import { writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';

const SHIELD = [[32, 6], [53, 14], [53, 31], [50, 40], [44, 48], [32, 57], [20, 48], [14, 40], [11, 31], [11, 14]];
const WAVE = [[16, 32], [23, 32], [28, 23], [34, 40], [40, 29], [44, 32], [49, 32]];
const OUTLINE = [123, 246, 223];
const FILL = [15, 91, 86];
const PULSE = [239, 255, 251];
const SAMPLES = 6;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const content = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const size = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(content));
  return Buffer.concat([size, content, checksum]);
}

function insidePolygon(x, y, points) {
  let inside = false;
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index++) {
    const [x1, y1] = points[index];
    const [x2, y2] = points[previous];
    if ((y1 > y) !== (y2 > y) && x < x1 + (x2 - x1) * (y - y1) / (y2 - y1)) inside = !inside;
  }
  return inside;
}

function nearLine(x, y, points, radius, closed) {
  const end = closed ? points.length : points.length - 1;
  for (let index = 0; index < end; index++) {
    const [startX, startY] = points[index];
    const [endX, endY] = points[(index + 1) % points.length];
    const dx = endX - startX;
    const dy = endY - startY;
    const projection = ((x - startX) * dx + (y - startY) * dy) / (dx * dx + dy * dy);
    const t = Math.min(1, Math.max(0, projection));
    const px = x - (startX + t * dx);
    const py = y - (startY + t * dy);
    if (px * px + py * py <= radius * radius) return true;
  }
  return false;
}

function sample(x, y) {
  if (nearLine(x, y, WAVE, 2.3, false)) return PULSE;
  if (nearLine(x, y, SHIELD, 2.3, true)) return OUTLINE;
  return insidePolygon(x, y, SHIELD) ? FILL : null;
}

export async function writeIcon(path, size) {
  const stride = 1 + size * 4;
  const scanlines = Buffer.alloc(size * stride);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let covered = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const color = sample((x + (sx + 0.5) / SAMPLES) * 64 / size, (y + (sy + 0.5) / SAMPLES) * 64 / size);
          if (!color) continue;
          red += color[0];
          green += color[1];
          blue += color[2];
          covered++;
        }
      }
      if (!covered) continue;
      const index = y * stride + 1 + x * 4;
      scanlines[index] = Math.round(red / covered);
      scanlines[index + 1] = Math.round(green / covered);
      scanlines[index + 2] = Math.round(blue / covered);
      scanlines[index + 3] = Math.round(255 * covered / (SAMPLES * SAMPLES));
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6; // RGBA
  await writeFile(path, Buffer.concat([
    PNG_MAGIC, chunk('IHDR', header), chunk('IDAT', deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0)),
  ]));
}
