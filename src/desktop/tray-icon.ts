// Rounded, monoline digits on a 6 × 8 grid. Drawing the strokes directly keeps
// them legible at Windows tray sizes without relying on an installed font.
// Keep each stroke as coordinate pairs.
// prettier-ignore
const digits: Record<string, number[][]> = {
  0: [[3,0, 4.5,0.3, 5.5,1.3, 6,3, 6,5, 5.5,6.7, 4.5,7.7, 3,8, 1.5,7.7, 0.5,6.7, 0,5, 0,3, 0.5,1.3,
       1.5,0.3, 3,0]],
  1: [[1,2, 3.85,0, 3.85,8]],
  2: [[0,2, 0.5,0.9, 1.6,0.2, 3,0, 4.6,0.3, 5.6,1, 6,2.3, 5.7,3.5, 4.8,4.5, 0,8, 6,8]],
  3: [[0,1.4, 1,0.4, 2.5,0, 4,0.1, 5.3,0.8, 5.7,2, 5.3,3.1, 4.3,3.8, 2.8,3.8], [4.3,3.8, 5.6,4.5, 6,5.7,
       5.6,7, 4.3,7.8, 2.6,8, 0.9,7.6, 0,6.6]],
  4: [[4.6,8, 4.6,0, 0,5.5, 6,5.5]],
  5: [[5.6,0, 0.8,0, 0.4,3.8, 2,3.1, 3.7,3, 5.1,3.5, 5.9,4.5, 6,5.8, 5.5,7, 4.2,7.8, 2.6,8, 1,7.6,
       0,6.6]],
  6: [[5.4,0.9, 4.4,0.2, 3,0, 1.6,0.4, 0.5,1.7, 0,3.5, 0,5.4, 0.6,7, 1.7,7.8, 3,8, 4.6,7.6, 5.6,6.7,
       6,5.4, 5.6,4.2, 4.5,3.3, 3,3, 1.5,3.3, 0,4.6]],
  7: [[0,0, 6,0, 1.9,8]],
  8: [[3,3.9, 1.6,3.6, 0.7,3, 0.4,2, 0.8,0.8, 1.7,0.2, 3,0, 4.3,0.2, 5.2,0.8, 5.6,2, 5.3,3, 4.4,3.6,
       3,3.9, 1.3,4.2, 0.3,5, 0,6, 0.5,7.1, 1.5,7.8, 3,8, 4.5,7.8, 5.5,7.1, 6,6, 5.7,5, 4.7,4.2,
       3,3.9]],
  '+': [[0,1.5, 5,1.5], [2.5,0, 2.5,3]],
};
digits[9] = digits[6].map((stroke) => stroke.map((value, i) => (i % 2 ? 8 : 6) - value));

function clamp(value: number) {
  return Math.max(0, Math.min(1, value));
}

/** Premultiplied BGRA for Electron nativeImage.createFromBitmap. Use the app icon when empty. */
export function queueIcon(count: number, blocked: boolean, size: number): Buffer {
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isInteger(size) || size < 16 || size > 256)
    throw new RangeError('Invalid tray badge size or count');
  const label = count > 99 ? '99+' : String(count);
  const scale = size / 16;
  const [left, advance, width, height, stroke] =
    label.length === 1 ? [5, 0, 6, 8, 2] : label.length === 2 ? [2.5, 7, 4, 7.5, 1.6] : [1.5, 5, 3, 7, 1.35];
  const lines = [...label].flatMap((char, index) =>
    digits[char].flatMap((points) => {
      const segments = [];
      for (let i = 2; i < points.length; i += 2) {
        const x = left + index * advance + (points[i - 2] * width) / 6;
        const y = 8 - height / 2 + (points[i - 1] * height) / 8;
        const dx = ((points[i] - points[i - 2]) * width) / 6;
        const dy = ((points[i + 1] - points[i - 1]) * height) / 8;
        segments.push({ x, y, dx, dy, length2: dx * dx + dy * dy });
      }
      return segments;
    }),
  );

  const pixels = Buffer.alloc(size * size * 4);
  const top = blocked ? [104, 203, 255] : [255, 120, 80];
  const bottom = blocked ? [52, 164, 244] : [196, 57, 48];
  const ink = blocked ? [12, 26, 47] : [255, 255, 255];
  for (let i = 0; i < size * size; ++i) {
    const x = ((i % size) + 0.5) / scale;
    const y = (Math.floor(i / size) + 0.5) / scale;
    const corner = Math.hypot(Math.max(0, Math.abs(x - 8) - 4), Math.max(0, Math.abs(y - 8) - 4));
    const alpha = clamp((4 - corner) * scale + 0.5);
    if (!alpha) continue;
    // Find the nearest point on a stroke, fading its edge across one physical pixel.
    let distance2 = Infinity;
    for (const line of lines) {
      const u = x - line.x;
      const v = y - line.y;
      const t = clamp((u * line.dx + v * line.dy) / line.length2);
      distance2 = Math.min(distance2, (u - t * line.dx) ** 2 + (v - t * line.dy) ** 2);
    }
    const amount = clamp((stroke / 2 - Math.sqrt(distance2)) * scale + 0.5);
    const gradient = (x + y) / 32;
    for (let channel = 0; channel < 3; ++channel) {
      const base = top[channel] + (bottom[channel] - top[channel]) * gradient;
      pixels[i * 4 + channel] = Math.round(alpha * (base + (ink[channel] - base) * amount));
    }
    pixels[i * 4 + 3] = Math.round(alpha * 255);
  }
  return pixels;
}
