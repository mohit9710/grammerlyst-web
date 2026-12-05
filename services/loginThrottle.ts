// Client-side login throttle: after MAX_ATTEMPTS wrong passwords for an email,
// that email is blocked on this device until the password is reset.
//
// NOTE: this is a UX safeguard only — it lives in localStorage and can be
// bypassed. Real brute-force protection must also be enforced by the backend.

export const MAX_LOGIN_ATTEMPTS = 3;

const STORAGE_KEY = "login_throttle";

interface ThrottleEntry {
  attempts: number;
  locked: boolean;
}

type ThrottleStore = Record<string, ThrottleEntry>;

const normalize = (email: string) => email.trim().toLowerCase();

function readStore(): ThrottleStore {
  if (typeof window === "undefined") return {};
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
  } catch {
    return {};
  }
}

function writeStore(store: ThrottleStore) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
}

export function getThrottle(email: string): ThrottleEntry {
  return readStore()[normalize(email)] ?? { attempts: 0, locked: false };
}

/** Records a failed attempt and returns the updated entry. */
export function recordFailedAttempt(email: string): ThrottleEntry {
  const store = readStore();
  const key = normalize(email);
  const attempts = (store[key]?.attempts ?? 0) + 1;
  const entry = { attempts, locked: attempts >= MAX_LOGIN_ATTEMPTS };
  store[key] = entry;
  writeStore(store);
  return entry;
}

/** Clears the counter for one email (e.g. after a successful login). */
export function clearThrottle(email: string) {
  const store = readStore();
  delete store[normalize(email)];
  writeStore(store);
}

/** Clears every lock on this device (after a successful password reset,
 *  since the reset token does not tell us which email it belongs to). */
export function clearAllThrottles() {
  if (typeof window === "undefined") return;
  localStorage.removeItem(STORAGE_KEY);
}
