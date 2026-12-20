// Scope Playwright's native ref attribute, without interpreting roles or accessible names.
export function scopeRefs(snapshot: string, prefix: string) {
  const refs = new Set<string>();
  const text = snapshot.replace(/^([ \t]*- '?[\w-]+(?: "(?:[^"\\]|\\.)*")?(?: \[[^\]\n]*\])*? \[ref=)((?:f\d+)?e\d+)\]/gm,
    (_, key: string, ref: string) => {
      refs.add(ref);
      return `${key}${prefix}_${ref}]`;
    });
  return { text, refs };
}

export function lineDiff(before: string, after: string, maxDiffCells: number): string {
  if (before === after) return "(no changes — pass diff:false for full snapshot)";
  const old = before ? before.split("\n") : [];
  const next = after ? after.split("\n") : [];
  let start = 0;
  let end = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start++;
  while (end < old.length - start && end < next.length - start && old.at(-1 - end) === next.at(-1 - end)) end++;
  const removed = old.slice(start, old.length - end);
  const added = next.slice(start, next.length - end);
  if (!removed.length || !added.length) {
    return hunk(start, start, removed, added).join("\n");
  }
  const n = removed.length;
  const m = added.length;
  const maxEdits = n + m;
  // Myers O((N+M)D) search with O(D^2) compact frontier trace.
  // When maxDiffCells > 0, bound both work ((N+M)*D <= maxDiffCells) and trace size (D^2 <= maxDiffCells);
  // maxDiffCells === 0 is unlimited. Exceeding the budget falls back to one replacement hunk.
  const limitD = maxDiffCells > 0
    ? Math.min(maxEdits, Math.floor(maxDiffCells / maxEdits), Math.floor(Math.sqrt(maxDiffCells)))
    : maxEdits;
  const edits = myersEdits(removed, added, limitD);
  if (!edits) {
    return hunk(start, start, removed, added).join("\n");
  }

  const lines: string[] = [];
  for (let idx = 0; idx < edits.length; ) {
    const [oldStart, newStart] = edits[idx];
    let oldEnd = edits[idx][2];
    let newEnd = edits[idx][3];
    idx++;
    while (idx < edits.length && edits[idx][0] === oldEnd && edits[idx][1] === newEnd) {
      oldEnd = edits[idx][2];
      newEnd = edits[idx][3];
      idx++;
    }
    lines.push(...hunk(start + oldStart, start + newStart, removed.slice(oldStart, oldEnd), added.slice(newStart, newEnd)));
  }
  return lines.join("\n");
}

function myersEdits(a: string[], b: string[], maxD: number): Array<[number, number, number, number]> | null {
  if (maxD <= 0) return null;
  const n = a.length;
  const m = b.length;
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  // Compact trace: trace[d] stores only diagonals [-d..+d] from BEFORE step d+1 (length 2*d + 1).
  const trace: Int32Array[] = [];
  for (let d = 0; d <= maxD; d++) {
    if (d > 0) trace.push(v.slice(offset - (d - 1), offset + d));
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]))
        ? v[offset + k + 1]
        : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        const edits: Array<[number, number, number, number]> = [];
        let cx = n;
        let cy = m;
        for (let step = d; step > 0; step--) {
          const prev = trace[step - 1];
          const prevOffset = step - 1;
          const ck = cx - cy;
          const down = ck === -step || (ck !== step && prev[prevOffset + ck - 1] < prev[prevOffset + ck + 1]);
          const prevK = down ? ck + 1 : ck - 1;
          const prevX = prev[prevOffset + prevK];
          const prevY = prevX - prevK;
          const midX = down ? prevX : prevX + 1;
          const midY = down ? prevY + 1 : prevY;
          edits.push([prevX, prevY, midX, midY]);
          cx = prevX;
          cy = prevY;
        }
        edits.reverse();
        return edits;
      }
    }
  }
  return null;
}

function hunk(oldStart: number, newStart: number, removed: string[], added: string[]): string[] {
  return [`@@ -${oldStart + Number(removed.length > 0)},${removed.length} +${newStart + Number(added.length > 0)},${added.length} @@`,
    ...removed.map((line) => `-${line}`), ...added.map((line) => `+${line}`)];
}
