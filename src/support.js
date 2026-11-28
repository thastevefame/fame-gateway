'use strict';

/**
 * Support autoresponder — OMEGA AI answers questions and requests sent to
 * famesoftwaresupport@gmail.com automatically (Steve's decision, 28 nov 2026:
 * AUTOMATIC replies, no draft approval).
 *
 * Flow: checkInbox() lists unread mail, classifies each message, generates
 * a reply with OMEGA AI (app 'business_ultimum', task 'support_reply') and
 * sends ONE reply per thread per day, in the same thread.
 *
 * Safety (Bunkers OS):
 *  - Kill switch: when enabled, nothing is ever sent.
 *  - Never auto-replies to money/refund/password/banking requests or to
 *    suspected spam/phishing — those are flagged "for Steve" instead.
 *  - Never replies to mail from the support address itself (loop guard).
 *  - OMEGA AI only ever uses the frozen facts below (prices, links,
 *    PayPal.me only, 14-day trial) — no invented figures, no profit
 *    promise, no banking or password info, ever.
 *  - Logs and API responses never contain a full email address (masked)
 *    or message content — ids, actions and reasons only.
 *
 * Gmail client contract (injected): the real client (API Gmail + OAuth)
 * is wired later by Rio with Steve — for now the gateway ships with a
 * NULL client (createNullGmailClient): connected === false, no mail is
 * read, sendReply() always refuses. No Gmail credential lives here.
 *  - listUnread()      -> [{ id, threadId, from, subject, body? }]
 *  - getMessage(id)    -> { id, threadId, from, subject, body } | null
 *  - sendReply(threadId, text) -> sends the reply inside the thread
 *  - isConfigured()    -> boolean
 */

const { maskEmail } = require('./roles');
const { knowledgeBlock } = require('./knowledge');

const SUPPORT_APP = 'business_ultimum';
const SUPPORT_TASK = 'support_reply';
const SUPPORT_ADDRESS = 'famesoftwaresupport@gmail.com';

const MAX_LOG_ENTRIES = 200;
const MAX_BODY_CHARS = 4000; // bound on the text sent to the model

// Frozen facts OMEGA AI may use in support replies (same as the apps).
const SUPPORT_FACTS = [
  'Relay® : Free 0 $, Solo 4,99 $/mois, Pro 9,99 $/mois, Team 19,50 $/mois — https://front-sew-53158063.figma.site',
  'MarketPulse® : Free 0 $, Premium 14,50 $/mois, Business 39,50 $/mois — https://media-cable-98495173.figma.site',
  'Business Ultimum® : Executive 149 $ US/mois, Enterprise 499 $ US/mois — https://lint-people-27599348.figma.site',
  'Essai gratuit 14 jours sur les offres payantes. Paiement uniquement via PayPal.me/thastevefame.',
  'Ne promets jamais de profit. Ne demande et ne fournis jamais d\u2019info bancaire ni de mot de passe.',
].join('\n');

// Block-list: any match => flagged for Steve, never auto-answered.
// (Deliberately narrow: a plain "how do I pay?" is a legitimate question
// and IS answered — only refunds, credentials and money movement are blocked.)
const BLOCK_PATTERNS = [
  { reason: 'refund', re: /remboursement|rembourser|refund/i },
  { reason: 'password', re: /mot de passe|password/i },
  {
    reason: 'banking',
    re: /compte bancaire|bank account|carte bancaire|carte de cr.dit|credit card|num.ro de carte|iban|coordonn.es bancaires/i,
  },
  {
    reason: 'money_transfer',
    re: /virement|wire transfer|envoyer de l'argent|send money|western union|moneygram/i,
  },
  {
    reason: 'phishing',
    re: /v.rifiez votre compte|verify your account|compte.*suspendu|account.*suspended|vous avez gagn.|you (have )?won|claim.*prize|cliquez ici pour|click here to claim/i,
  },
];

class SupportError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

/** Null Gmail client: no credentials, reads nothing, never sends. */
function createNullGmailClient() {
  return {
    isConfigured() {
      return false;
    },
    async listUnread() {
      return [];
    },
    async getMessage() {
      return null;
    },
    async sendReply() {
      throw new SupportError('gmail_not_configured', 'gmail client not configured');
    },
  };
}

/**
 * Decide what to do with one message.
 * Returns { action: 'answer' } or { action: 'skip', reason }.
 */
function classifyMessage(msg) {
  const from = String((msg && msg.from) || '').toLowerCase();
  const subject = String((msg && msg.subject) || '');
  const body = String((msg && msg.body) || '');
  if (from.includes(SUPPORT_ADDRESS)) return { action: 'skip', reason: 'self' };
  if (!body.trim() && !subject.trim()) return { action: 'skip', reason: 'empty' };
  const haystack = subject + '\n' + body;
  for (const pattern of BLOCK_PATTERNS) {
    if (pattern.re.test(haystack)) return { action: 'skip', reason: pattern.reason };
  }
  return { action: 'answer' };
}

class SupportResponder {
  constructor({ gmail, omega, now } = {}) {
    this.gmail = gmail || createNullGmailClient();
    this.omega = omega || null;
    this.now = now || Date.now;
    this.killSwitch = false;
    this.counters = { checked: 0, replied: 0, skipped: 0, flagged: 0 };
    this.repliedThreads = new Map(); // threadId -> 'YYYY-MM-DD' of last reply
    this.log = []; // ring buffer, newest last, metadata only
  }

  setKillSwitch(enabled) {
    this.killSwitch = enabled === true;
    return this.killSwitch;
  }

  status() {
    return {
      connected:
        this.gmail && typeof this.gmail.isConfigured === 'function'
          ? this.gmail.isConfigured()
          : false,
      killSwitch: this.killSwitch,
      counters: { ...this.counters },
      log: this.log.slice(-20),
    };
  }

  _today() {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  _journal(entry) {
    this.log.push({ timestamp: new Date(this.now()).toISOString(), ...entry });
    if (this.log.length > MAX_LOG_ENTRIES) {
      this.log.splice(0, this.log.length - MAX_LOG_ENTRIES);
    }
  }

  /** Build the model input for one client message (facts + message). */
  buildReplyInput(msg) {
    const from = String(msg.from || '');
    const subject = String(msg.subject || '');
    const body = String(msg.body || '').slice(0, MAX_BODY_CHARS);
    // Frozen integration knowledge (Grok / Gemini / Rio, 28 nov. 2026):
    // appended when the message matches an integration topic, so the
    // autoresponder can answer Messenger / X questions from tagged facts.
    const kb = knowledgeBlock(subject + '\n' + body);
    return (
      'Tu es l\u2019assistant support de Fame Software. Réponds à ce message client ' +
      'en français, ou en anglais si le message est en anglais. Réponse courte et ' +
      'professionnelle, signée « L\u2019équipe Fame Software ».' + '\n\n' +
      'FAITS CONNUS (utilise uniquement ceux-ci, n\u2019invente aucun chiffre) :' + '\n' +
      SUPPORT_FACTS +
      '\n\nDe : ' +
      from +
      '\nSujet : ' +
      subject +
      '\nMessage :' + '\n' +
      body +
      (kb ? '\n\n' + kb : '')
    );
  }

  /**
   * One inbox check: read unread, answer what can be answered, flag the
   * rest for Steve. Returns { connected, killSwitch, checked, replied,
   * skipped, flagged, results: [{ messageId, threadId, action, reason? }] }.
   * Never throws for a single bad message — it is skipped and logged.
   */
  async checkInbox() {
    const result = {
      connected: this.status().connected,
      killSwitch: this.killSwitch,
      checked: 0,
      replied: 0,
      skipped: 0,
      flagged: 0,
      results: [],
    };
    if (this.killSwitch) return result;

    let unread;
    try {
      unread = await this.gmail.listUnread();
    } catch {
      return result; // unreadable inbox: nothing to do, never crash the route
    }
    if (!Array.isArray(unread)) return result;

    for (const summary of unread) {
      const msg =
        summary && typeof summary.body === 'string'
          ? summary
          : await this.gmail.getMessage(summary && summary.id);
      if (!msg || typeof msg !== 'object') {
        result.checked += 1;
        result.skipped += 1;
        this.counters.checked += 1;
        this.counters.skipped += 1;
        this._journal({ action: 'skipped', reason: 'unreadable', messageId: String((summary && summary.id) || '') });
        result.results.push({ messageId: String((summary && summary.id) || ''), threadId: '', action: 'skipped', reason: 'unreadable' });
        continue;
      }
      const messageId = String(msg.id || '');
      const threadId = String(msg.threadId || msg.id || '');
      result.checked += 1;
      this.counters.checked += 1;

      const decision = classifyMessage(msg);
      if (decision.action === 'skip') {
        result.skipped += 1;
        result.flagged += 1;
        this.counters.skipped += 1;
        this.counters.flagged += 1;
        this._journal({ action: 'flagged', reason: decision.reason, messageId, threadId, from: maskEmail(msg.from) });
        result.results.push({ messageId, threadId, action: 'flagged', reason: decision.reason });
        continue;
      }

      // One reply per thread per day — a same-day follow-up is not answered twice.
      const today = this._today();
      if (this.repliedThreads.get(threadId) === today) {
        result.skipped += 1;
        this.counters.skipped += 1;
        this._journal({ action: 'skipped', reason: 'already_replied_today', messageId, threadId, from: maskEmail(msg.from) });
        result.results.push({ messageId, threadId, action: 'skipped', reason: 'already_replied_today' });
        continue;
      }

      if (!this.omega || typeof this.omega.ask !== 'function') {
        result.skipped += 1;
        this.counters.skipped += 1;
        this._journal({ action: 'skipped', reason: 'omega_unavailable', messageId, threadId, from: maskEmail(msg.from) });
        result.results.push({ messageId, threadId, action: 'skipped', reason: 'omega_unavailable' });
        continue;
      }

      let answer;
      try {
        const reply = await this.omega.ask({
          app: SUPPORT_APP,
          task: SUPPORT_TASK,
          input: this.buildReplyInput(msg),
        });
        answer = reply && typeof reply.answer === 'string' ? reply.answer.trim() : '';
        if (!answer) throw new Error('empty answer');
      } catch {
        result.skipped += 1;
        this.counters.skipped += 1;
        this._journal({ action: 'skipped', reason: 'omega_error', messageId, threadId, from: maskEmail(msg.from) });
        result.results.push({ messageId, threadId, action: 'skipped', reason: 'omega_error' });
        continue;
      }

      try {
        await this.gmail.sendReply(threadId, answer);
      } catch {
        result.skipped += 1;
        this.counters.skipped += 1;
        this._journal({ action: 'skipped', reason: 'send_failed', messageId, threadId, from: maskEmail(msg.from) });
        result.results.push({ messageId, threadId, action: 'skipped', reason: 'send_failed' });
        continue;
      }

      this.repliedThreads.set(threadId, today);
      result.replied += 1;
      this.counters.replied += 1;
      this._journal({ action: 'replied', messageId, threadId, from: maskEmail(msg.from) });
      result.results.push({ messageId, threadId, action: 'replied' });
    }
    return result;
  }
}

module.exports = {
  SupportResponder,
  SupportError,
  createNullGmailClient,
  classifyMessage,
  SUPPORT_APP,
  SUPPORT_TASK,
  SUPPORT_ADDRESS,
  SUPPORT_FACTS,
  BLOCK_PATTERNS,
};
