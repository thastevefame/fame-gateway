'use strict';

/**
 * Role resolution (Bunkers OS / RBAC).
 *
 * Owner when EITHER:
 *  - assignedRole (from the DB / Access Grants) is "Owner", OR
 *  - the email is listed in OWNER_EMAILS (env, comma-separated, lowercased).
 *
 * No email is ever hardcoded. Comparison is case-insensitive.
 */

const KNOWN_ROLES = ['Owner', 'Admin', 'President', 'Member'];

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeRole(role) {
  const r = String(role || '').trim().toLowerCase();
  if (!r) return null;
  const found = KNOWN_ROLES.find((k) => k.toLowerCase() === r);
  return found || null;
}

/** Mask an email for logs: t***@gmail.com — never log a full address. */
function maskEmail(email) {
  const e = normalizeEmail(email);
  const at = e.indexOf('@');
  if (at <= 0) return '***';
  return e[0] + '***@' + e.slice(at + 1);
}

function resolveRole(email, assignedRole, ownerEmails) {
  const cleanEmail = normalizeEmail(email);
  const assigned = normalizeRole(assignedRole);
  const isOwner =
    assigned === 'Owner' || (cleanEmail !== '' && ownerEmails && ownerEmails.has(cleanEmail));
  const role = isOwner ? 'Owner' : assigned || 'Member';
  return {
    role,
    lifetimeFree: role === 'Owner',
    // Owner never sees a paywall; every other role does (trial / paid tiers).
    paywall: role !== 'Owner',
  };
}

module.exports = { resolveRole, normalizeEmail, normalizeRole, maskEmail, KNOWN_ROLES };
