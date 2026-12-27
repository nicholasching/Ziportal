import type { Rectangle } from 'electron';

/** Position in display-independent pixels. A secondary display can have a negative origin. */
export function panelBounds(
  anchor: Rectangle,
  area: Rectangle,
  desiredWidth: number,
  desiredHeight: number,
): Rectangle {
  const inset = 6;
  const width = Math.min(desiredWidth, area.width - 2 * inset);
  const height = Math.min(Math.max(200, desiredHeight), area.height - 2 * inset);
  const below = anchor.y < area.y + area.height / 2;
  const x = Math.max(
    area.x + inset,
    Math.min(anchor.x + (anchor.width - width) / 2, area.x + area.width - width - inset),
  );
  const y = Math.max(
    area.y + inset,
    Math.min(
      below ? anchor.y + anchor.height + 5 : anchor.y - height - 5,
      area.y + area.height - height - inset,
    ),
  );
  return { x: Math.round(x), y: Math.round(y), width, height };
}
