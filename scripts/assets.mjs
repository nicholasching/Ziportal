import { Resvg } from '@resvg/resvg-js';
import { readFileSync, writeFileSync } from 'node:fs';
const render = (file, width) =>
  new Resvg(readFileSync('assets/' + file + '.svg'), {
    fitTo: { mode: 'width', value: width },
  })
    .render()
    .asPng();
for (const scale of [1, 2])
  writeFileSync('assets/trayTemplate' + (scale === 2 ? '@2x' : '') + '.png', render('tray', 20 * scale));
writeFileSync('assets/icon.png', render('mark', 512));
const sizes = [16, 24, 32, 48, 64, 128, 256];
const pngs = sizes.map((s) => render('mark', s));
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
pngs.forEach((png, i) => {
  const base = 6 + i * 16;
  header[base] = header[base + 1] = sizes[i] % 256;
  header.writeUInt16LE(1, base + 4);
  header.writeUInt16LE(32, base + 6);
  header.writeUInt32LE(png.length, base + 8);
  header.writeUInt32LE(offset, base + 12);
  offset += png.length;
});
writeFileSync('assets/icon.ico', Buffer.concat([header, ...pngs]));
const parts = Object.entries({
  icp4: 16,
  icp5: 32,
  icp6: 64,
  ic07: 128,
  ic08: 256,
  ic09: 512,
  ic10: 1024,
  ic11: 32,
  ic12: 64,
  ic13: 256,
  ic14: 512,
}).map(([name, width]) => {
  const data = render('mark', width);
  const head = Buffer.alloc(8);
  head.write(name);
  head.writeUInt32BE(data.length + 8, 4);
  return Buffer.concat([head, data]);
});
const head = Buffer.alloc(8);
head.write('icns');
head.writeUInt32BE(8 + parts.reduce((s, p) => s + p.length, 0), 4);
writeFileSync('assets/icon.icns', Buffer.concat([head, ...parts]));
