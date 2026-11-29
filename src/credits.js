'use strict';

/**
 * OMEGA AI credits + pricing — pure computation, no I/O, no database.
 *
 * Rules decided by Steve (28 nov. 2026, frozen launch prices, 5 years):
 * - Free tiers PER MONTH, counters shared between songs and video:
 *   creations of 30 s or less = UNLIMITED free; 1 min = 50 free/month;
 *   2 min = 20 free/month; 3 min = 10 free/month.
 * - Beyond the tiers: songs 0.09 $/min, video 0.99 $/min (USD).
 * - Images JPG: free, no counter.
 * - Pro assistance (questions + help by profession): 1.99 $/month.
 * - Creator account (Steve): unlimited, free for life — never billed.
 * - Beta testers: 100 free places for 1 year, full access.
 *
 * Persistence: the Fly gateway restarts about every 5 minutes, so its
 * memory is volatile — usage counters MUST live in the app's localStorage
 * (see WIRING-FIGMA.md). The server only COMPUTES from the counts the
 * app sends: it never stores a balance, a history, or an account. The
 * app is the source of truth for "used this month"; the server is the
 * source of truth for the price.
 *
 * Billing unit: whole minutes, rounded UP (a 3 min 20 s song bills 4 min).
 * Creations longer than 3 minutes have NO free tier — the full duration
 * is billed.
 */

const TIERS = [
  { seconds: 30, freePerMonth: null }, // null = unlimited
  { seconds: 60, freePerMonth: 50 },
  { seconds: 120, freePerMonth: 20 },
  { seconds: 180, freePerMonth: 10 },
];

const PRICES = {
  songPerMinuteUsd: 0.09,
  videoPerMinuteUsd: 0.99,
  proMonthlyUsd: 1.99,
  currency: 'USD',
};

const KINDS = ['song', 'video'];
const MAX_SECONDS = 3600; // 60 minutes per creation

class CreditsError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

function tiers() {
  return TIERS.map((t) => ({ ...t }));
}

/** The free tier a creation of `seconds` falls into, or null (no tier). */
function tierFor(seconds) {
  for (const t of TIERS) {
    if (seconds <= t.seconds) return { ...t };
  }
  return null;
}

function rateFor(kind) {
  return kind === 'song' ? PRICES.songPerMinuteUsd : PRICES.videoPerMinuteUsd;
}

function validateUsed(used) {
  const out = { 60: 0, 120: 0, 180: 0 };
  if (used === undefined || used === null) return out;
  if (typeof used !== 'object' || Array.isArray(used)) {
    throw new CreditsError('INVALID_REQUEST', 'used must be an object {60, 120, 180}');
  }
  for (const k of ['60', '120', '180']) {
    const v = used[k];
    if (v === undefined) continue;
    if (!Number.isInteger(v) || v < 0) {
      throw new CreditsError('INVALID_REQUEST', 'used counts must be non-negative integers');
    }
    out[k] = v;
  }
  return out;
}

/**
 * Price one creation.
 * @param {object} opts — { kind: 'song'|'video', seconds: 1..3600,
 *   used: {60, 120, 180} counts already used this month (from the app),
 *   isCreator: bool (never billed), isBeta: bool (free for 1 year) }
 * Returns { kind, seconds, tierSeconds, free, freeRemaining, costUsd,
 * billableMinutes, currency, note }.
 * Throws CreditsError INVALID_REQUEST.
 */
function quote({ kind, seconds, used, isCreator = false, isBeta = false } = {}) {
  if (!KINDS.includes(kind)) {
    throw new CreditsError('INVALID_REQUEST', "kind must be 'song' or 'video'");
  }
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_SECONDS) {
    throw new CreditsError('INVALID_REQUEST', 'seconds must be an integer 1-3600');
  }
  const counts = validateUsed(used);
  const tier = tierFor(seconds);
  const billableMinutes = Math.ceil(seconds / 60);
  const rate = rateFor(kind);

  if (isCreator === true) {
    return {
      kind, seconds, tierSeconds: tier ? tier.seconds : null,
      free: true, freeRemaining: null, costUsd: 0, billableMinutes,
      currency: 'USD', note: 'Creator account — unlimited, free for life.',
    };
  }
  if (isBeta === true) {
    return {
      kind, seconds, tierSeconds: tier ? tier.seconds : null,
      free: true, freeRemaining: null, costUsd: 0, billableMinutes,
      currency: 'USD', note: 'Beta tester — full access free for 1 year.',
    };
  }
  if (tier && tier.freePerMonth === null) {
    return {
      kind, seconds, tierSeconds: tier.seconds,
      free: true, freeRemaining: null, costUsd: 0, billableMinutes,
      currency: 'USD', note: 'Creations of 30 seconds or less are free, unlimited.',
    };
  }
  if (tier) {
    const remaining = tier.freePerMonth - counts[String(tier.seconds)];
    if (remaining > 0) {
      return {
        kind, seconds, tierSeconds: tier.seconds,
        free: true, freeRemaining: remaining - 1, costUsd: 0, billableMinutes,
        currency: 'USD',
        note: `Free tier: ${remaining} of ${tier.freePerMonth} ${tier.seconds / 60}-minute creations left this month.`,
      };
    }
    return {
      kind, seconds, tierSeconds: tier.seconds,
      free: false, freeRemaining: 0, costUsd: +(billableMinutes * rate).toFixed(2),
      billableMinutes, currency: 'USD',
      note: `Free tier used up (${tier.freePerMonth}/${tier.freePerMonth} this month) — billed at ${rate} $/min.`,
    };
  }
  return {
    kind, seconds, tierSeconds: null,
    free: false, freeRemaining: null, costUsd: +(billableMinutes * rate).toFixed(2),
    billableMinutes, currency: 'USD',
    note: `No free tier above 3 minutes — full duration billed at ${rate} $/min.`,
  };
}

module.exports = {
  CreditsError,
  TIERS,
  PRICES,
  KINDS,
  MAX_SECONDS,
  tiers,
  tierFor,
  rateFor,
  quote,
};
