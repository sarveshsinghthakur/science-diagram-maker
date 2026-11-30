'use client';

export interface Approval {
  status: 'approved' | 'rejected';
  note: string;
}

export type Approvals = Record<number, Approval>;
export type Notes = Record<number, string>;

export interface ReviewState {
  approvals: Approvals;
  notes: Notes;
}

const STORAGE_KEY = 'science-diagram-maker:approvals';

const EMPTY: ReviewState = { approvals: {}, notes: {} };

let cachedRaw: string | null = null;
let cachedState: ReviewState = EMPTY;
let storageAvailable = true;
const listeners = new Set<() => void>();

function parse(raw: string | null): ReviewState {
  if (!raw) return EMPTY;

  try {
    const parsed = JSON.parse(raw) as { approvals?: Approvals; notes?: Notes };
    return { approvals: parsed.approvals ?? {}, notes: parsed.notes ?? {} };
  } catch {
    // A corrupt value should never break the page.
    return EMPTY;
  }
}

/**
 * Reads the reviewer's decisions out of `localStorage`.
 *
 * The parsed object is cached and only rebuilt when the raw string changes, so
 * the returned reference stays stable between renders - `useSyncExternalStore`
 * requires a cached snapshot, otherwise React re-renders in a loop.
 */
export function getReviewSnapshot(): ReviewState {
  if (typeof window === 'undefined') return EMPTY;
  if (!storageAvailable) return cachedState;

  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    // Blocked localStorage (private mode, cookies disabled) must not break the page.
    storageAvailable = false;
    return cachedState;
  }

  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedState = parse(raw);
  }

  return cachedState;
}

/**
 * The server has no `localStorage`, so the first (and hydrated) render always
 * shows an empty review board. React swaps in the real snapshot straight after
 * hydration, which is why the counts do not flicker.
 */
export function getServerReviewSnapshot(): ReviewState {
  return EMPTY;
}

/** Subscribes to changes made in this tab and in other open tabs. */
export function subscribeToReview(listener: () => void): () => void {
  listeners.add(listener);

  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) listener();
  };
  window.addEventListener('storage', onStorage);

  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** Persists the review state and tells every subscriber that it changed. */
export function writeReview(next: ReviewState): void {
  try {
    const serialized = JSON.stringify(next);
    window.localStorage.setItem(STORAGE_KEY, serialized);
    cachedRaw = serialized;
    cachedState = next;
  } catch {
    // Quota exceeded or storage blocked: keep the UI responsive in memory.
    storageAvailable = false;
    cachedState = next;
  }

  for (const listener of listeners) listener();
}
