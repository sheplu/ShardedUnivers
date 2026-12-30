export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Cut {
  axis: 'x' | 'y';
  at: number;
}

/** Half-open on the right and bottom, so two rectangles that share an edge never both own a point. */
export function contains(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.x < r.x + r.w && p.y >= r.y && p.y < r.y + r.h;
}

export function cutRect(r: Rect, cut: Cut): [Rect, Rect] {
  if (cut.axis === 'x') {
    return [
      { x: r.x, y: r.y, w: cut.at - r.x, h: r.h },
      { x: cut.at, y: r.y, w: r.x + r.w - cut.at, h: r.h },
    ];
  }
  return [
    { x: r.x, y: r.y, w: r.w, h: cut.at - r.y },
    { x: r.x, y: cut.at, w: r.w, h: r.y + r.h - cut.at },
  ];
}

/** Keeps a point inside the half-open world rectangle. */
export function clampToWorld(world: Rect, p: Point): Point {
  const edge = 0.01;
  return {
    x: Math.min(Math.max(p.x, world.x), world.x + world.w - edge),
    y: Math.min(Math.max(p.y, world.y), world.y + world.h - edge),
  };
}
