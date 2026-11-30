/**
 * A tiny self-contained test for the review store (localStorage persistence).
 *
 * It proves the Part B requirement: an Approve / Reject decision and the
 * reviewer note survive a page refresh.
 *
 * Run with: npx tsx scripts/test-review-store.ts
 */

class MemoryStorage {
  private data = new Map<string, string>();

  get length(): number {
    return this.data.size;
  }

  clear(): void {
    this.data.clear();
  }

  getItem(key: string): string | null {
    return this.data.has(key) ? (this.data.get(key) as string) : null;
  }

  key(index: number): string | null {
    return Array.from(this.data.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }

  setItem(key: string, value: string): void {
    this.data.set(key, String(value));
  }
}

const storage = new MemoryStorage();
const listeners = new Map<string, Set<(event: StorageEvent) => void>>();

// Minimal `window` / `localStorage` stand-in.
(globalThis as unknown as { window: unknown }).window = {
  localStorage: storage,
  addEventListener: (type: string, listener: (event: StorageEvent) => void) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    (listeners.get(type) as Set<(event: StorageEvent) => void>).add(listener);
  },
  removeEventListener: (type: string, listener: (event: StorageEvent) => void) => {
    listeners.get(type)?.delete(listener);
  },
};

let failures = 0;

function check(label: string, condition: boolean): void {
  if (!condition) failures++;
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}`);
}

// A fresh module instance stands in for a page refresh: the module-level cache
// is empty again, so the state has to come back out of localStorage.
async function loadFreshStore() {
  return (await import(`../src/lib/review-store?refresh=${Math.random()}`)) as typeof import('../src/lib/review-store');
}

async function main(): Promise<void> {
  const store = await loadFreshStore();

  check('starts with an empty review board', Object.keys(store.getReviewSnapshot().approvals).length === 0);

  store.writeReview({
    approvals: { 1: { status: 'approved', note: 'Clear and correct' } },
    notes: { 2: 'Needs a label for the resistor' },
  });

  const afterWrite = store.getReviewSnapshot();
  check('an approval is stored', afterWrite.approvals[1]?.status === 'approved');
  check('the approval keeps its note', afterWrite.approvals[1]?.note === 'Clear and correct');
  check('a standalone note is stored', afterWrite.notes[2] === 'Needs a label for the resistor');
  check(
    'the raw value is written to localStorage',
    (storage.getItem('science-diagram-maker:approvals') ?? '').includes('Clear and correct')
  );

  const reloaded = await loadFreshStore();
  const afterReload = reloaded.getReviewSnapshot();
  check('the approval survives a page refresh', afterReload.approvals[1]?.status === 'approved');
  check('the note survives a page refresh', afterReload.notes[2] === 'Needs a label for the resistor');

  reloaded.writeReview({
    approvals: { 1: { status: 'rejected', note: 'Clear and correct' } },
    notes: { 2: 'Needs a label for the resistor' },
  });
  check(
    'a decision can be changed',
    reloaded.getReviewSnapshot().approvals[1]?.status === 'rejected'
  );

  storage.setItem('science-diagram-maker:approvals', '{ this is not json');
  const afterCorruption = await loadFreshStore();
  check(
    'a corrupt stored value does not break the board',
    Object.keys(afterCorruption.getReviewSnapshot().approvals).length === 0
  );

  console.log(
    `\n${failures === 0 ? 'All review-store tests passed.' : `${failures} review-store test(s) failed.`}`
  );
  if (failures > 0) process.exit(1);
}

void main();
