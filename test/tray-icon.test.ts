import assert from 'node:assert/strict';
import { test } from 'node:test';
import { queueIcon } from '../src/desktop/tray-icon.js';

test('Windows tray badges retain distinct digits at 16px and cap larger counts at 99+', () => {
  for (const blocked of [false, true]) {
    const labels = new Set<string>();
    for (let count = 1; count <= 100; count++) {
      const icon = queueIcon(count, blocked, 16);
      // Compare just the high-contrast numeral silhouettes, ignoring background shades.
      let mask = '';
      for (let i = 0; i < icon.length; i += 4) {
        const red = icon[i + 2];
        mask += icon[i + 3] === 255 && (blocked ? red < 135 : red > 175) ? '#' : '.';
      }
      assert.ok(mask.includes('#'), 'missing count ' + count);
      labels.add(mask);
    }
    assert.equal(labels.size, 100);
    assert.deepEqual(queueIcon(100, blocked, 16), queueIcon(1234, blocked, 16));
  }
});

test('tray bitmaps use premultiplied BGRA with blue or amber backgrounds at each display scale', () => {
  for (const size of [16, 20, 24, 28, 32, 48, 64]) {
    for (const blocked of [false, true]) {
      const icon = queueIcon(3, blocked, size);
      assert.equal(icon.length, size * size * 4);
      assert.equal(icon.readUInt32LE(0), 0);
      const top = 4 * (size / 2);
      assert.equal(icon[top + 3], 255);
      assert.equal(icon[top + 2] > icon[top], blocked);
      for (let i = 0; i < icon.length; i += 4) {
        assert.ok(Math.max(icon[i], icon[i + 1], icon[i + 2]) <= icon[i + 3]);
      }
    }
  }
  assert.throws(() => queueIcon(0, false, 16), RangeError);
  assert.throws(() => queueIcon(3, true, Infinity), RangeError);
});
