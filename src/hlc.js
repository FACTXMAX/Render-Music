// Hybrid Logical Clock. The string format sorts lexicographically == chronologically:
//   <15-digit wall ms>-<4-hex counter>-<node id>
// The node id MUST be the device id issued at pairing (the server enforces this).
const RE = /^(\d{15})-([0-9a-f]{4})-([A-Za-z0-9_.:-]{1,64})$/;

export function parseHlc(s) {
  if (typeof s !== 'string') return null;
  const m = RE.exec(s);
  return m ? { wall: Number(m[1]), counter: parseInt(m[2], 16), node: m[3] } : null;
}

export function formatHlc(wall, counter, node) {
  return `${String(wall).padStart(15, '0')}-${counter.toString(16).padStart(4, '0')}-${node}`;
}

export class HlcClock {
  constructor(node, nowFn = () => Date.now()) {
    this.node = node;
    this.nowFn = nowFn;
    this.wall = 0;
    this.counter = 0;
  }

  now() {
    const t = this.nowFn();
    if (t > this.wall) {
      this.wall = t;
      this.counter = 0;
    } else {
      this.counter++;
      if (this.counter > 0xffff) {
        this.wall++;
        this.counter = 0;
      }
    }
    return formatHlc(this.wall, this.counter, this.node);
  }

  // Advance past any clock we have seen so generated clocks always sort after it.
  recv(hlc) {
    const p = parseHlc(hlc);
    if (!p) return;
    if (p.wall > this.wall || (p.wall === this.wall && p.counter > this.counter)) {
      this.wall = p.wall;
      this.counter = p.counter;
    }
  }
}
