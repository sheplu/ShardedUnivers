import { type Cut, type Point, type Rect, cutRect } from '../common/geometry.ts';

export interface Leaf {
  kind: 'leaf';
  rect: Rect;
  /** Shard that owns this region; null until the first one exists. */
  shard: string | null;
  /** When the region last changed shape or owner. */
  changedAt: number;
  parent: Branch | null;
}

interface Branch {
  kind: 'branch';
  rect: Rect;
  cut: Cut;
  children: [Node, Node];
  parent: Branch | null;
}

type Node = Leaf | Branch;

/** Binary tree of rectangles. Its leaves always tile the world exactly. */
export class RegionTree {
  #root: Node;

  constructor(world: Rect, now: number) {
    this.#root = { kind: 'leaf', rect: world, shard: null, changedAt: now, parent: null };
  }

  /** Leaf that owns a point. The point must be inside the world. */
  find(p: Point): Leaf {
    let node = this.#root;
    while (node.kind === 'branch') {
      node = p[node.cut.axis] < node.cut.at ? node.children[0] : node.children[1];
    }
    return node;
  }

  leaves(): Leaf[] {
    const out: Leaf[] = [];
    const walk = (node: Node): void => {
      if (node.kind === 'leaf') out.push(node);
      else node.children.forEach(walk);
    };
    walk(this.#root);
    return out;
  }

  leafOf(shard: string): Leaf | undefined {
    return this.leaves().find((leaf) => leaf.shard === shard);
  }

  /** Pairs of leaves that came from the same cut, the only ones that can be merged back. */
  siblings(): [Leaf, Leaf][] {
    const out: [Leaf, Leaf][] = [];
    const walk = (node: Node): void => {
      if (node.kind === 'leaf') return;
      const [a, b] = node.children;
      if (a.kind === 'leaf' && b.kind === 'leaf') out.push([a, b]);
      else node.children.forEach(walk);
    };
    walk(this.#root);
    return out;
  }

  /** Whether this exact leaf is still part of the tree. */
  has(leaf: Leaf): boolean {
    return this.leaves().includes(leaf);
  }

  split(leaf: Leaf, cut: Cut, first: string, second: string, now: number): [Leaf, Leaf] {
    const [r1, r2] = cutRect(leaf.rect, cut);
    if (r1.w <= 0 || r1.h <= 0 || r2.w <= 0 || r2.h <= 0) throw new Error('cut outside the region');
    const branch: Branch = {
      kind: 'branch',
      rect: leaf.rect,
      cut,
      parent: leaf.parent,
      children: [
        { kind: 'leaf', rect: r1, shard: first, changedAt: now, parent: null },
        { kind: 'leaf', rect: r2, shard: second, changedAt: now, parent: null },
      ],
    };
    for (const child of branch.children) child.parent = branch;
    this.#replace(leaf, branch);
    return branch.children as [Leaf, Leaf];
  }

  merge(a: Leaf, b: Leaf, owner: string, now: number): Leaf {
    const branch = a.parent;
    if (!branch || branch !== b.parent) throw new Error('regions are not siblings');
    const leaf: Leaf = { kind: 'leaf', rect: branch.rect, shard: owner, changedAt: now, parent: branch.parent };
    this.#replace(branch, leaf);
    return leaf;
  }

  #replace(old: Node, next: Node): void {
    const parent = old.parent;
    if (parent) {
      const i = parent.children.indexOf(old);
      if (i < 0) throw new Error('region is no longer in the tree');
      parent.children[i] = next;
    } else {
      if (this.#root !== old) throw new Error('region is no longer in the tree');
      this.#root = next;
    }
  }
}
