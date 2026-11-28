'use strict';

/**
 * Investissement automatique OMEGA AI — Mode OMEGA AI Auto-Ultimate Best
 * Gestion (MarketPulse + Business Ultimum).
 *
 * Ordre de Steve (28 nov. 2026) : « Oméga ai doit investir pour moi en
 * mode automatique quand on lui demande ». Le mode auto est donc
 * ENCLENCHABLE : OFF par défaut à chaque démarrage, activé explicitement
 * seulement (POST /api/invest/auto {enabled: true}). Le boss garde le
 * contrôle final : kill switch global, mode OFF par défaut.
 *
 * Un cycle (POST /api/invest/auto/run) :
 *  1. OMEGA AI évalue chaque actif configuré (app 'marketpulse', tâche
 *     'predict') avec le prix actuel, la valeur du portefeuille et la
 *     position actuelle. Le modèle répond ACHETER / VENDRE / ATTENDRE
 *     avec un score de confiance 0–100 (contrat MarketPulse).
 *  2. Signal retenu seulement si confiance >= 75 et direction ACHETER
 *     ou VENDRE. Sinon : aucun ordre, motif journalisé.
 *  3. Taille : la nouvelle position reste <= 10 % du portefeuille par
 *     actif. Un achat sans marge (position déjà à 10 %) est refusé.
 *  4. L'ordre PAPIER part via le connecteur NDAX (POST /signals/evaluate,
 *     execution_mode 'paper') — le connecteur revérifie chaque garde-fou
 *     (confiance, taille, perte journalière, kill switch, son propre
 *     interrupteur auto) avant tout remplissage.
 *
 * Sécurité (Bunkers OS) :
 *  - PAPIER SEULEMENT : toute tentative d'ordre live est refusée
 *    (403 live_not_unlocked). Aucun déverrouillage live n'existe ici.
 *  - Kill switch global : bloque tout ordre, y compris manuel (le
 *    proxy /api/ndax/* refuse les écritures quand il est actif).
 *  - Kill journalier -2 % : si le portefeuille a perdu 2 % ou plus
 *    depuis la première valeur vue aujourd'hui, plus aucun ordre.
 *  - Aucun prix n'est jamais deviné : le prix vient de l'appelant
 *    (l'app affiche les prix en direct) ou de la position détenue
 *    (market_value / qty). Sans prix : pas de trade, motif 'no_price'.
 *  - Journal et réponses : métadonnées seulement (actif, action,
 *    confiance, motif, orderId) — aucun montant, aucune adresse.
 *
 * Le gateway ne détient AUCUNE clé NDAX : il parle au connecteur via
 * son API HTTP (NDAX_BASE_URL en production, NDAX_LOCAL_URL sinon).
 * Activer l'auto côté gateway active aussi l'interrupteur auto du
 * connecteur (POST /auto/enable) ; le désactiver le désactive aussi.
 * Si le connecteur refuse l'activation, le gateway reste désactivé
 * (fail closed) ; la désactivation réussit toujours côté gateway.
 */

const MIN_CONFIDENCE = 75;
const MAX_POSITION_PCT = 10;
const DAILY_LOSS_KILL_PCT = 2;
const MAX_LOG_ENTRIES = 200;
const INVEST_APP = 'marketpulse';
const INVEST_TASK = 'predict';
const DEFAULT_ASSETS = ['BTC'];

class InvestError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

/** Floor to 8 decimals — a size is never rounded UP. */
function floorQty(qty) {
  return Math.floor(qty * 1e8) / 1e8;
}

/**
 * Direction from the model answer: the model is instructed to start its
 * answer with ACHETER / VENDRE / ATTENDRE (or BUY / SELL / HOLD).
 * Anything else is a hold — never trade on an ambiguous signal.
 */
function parseDirection(answer) {
  const text = String(answer || '').trim();
  const m = text.match(/^\s*(acheter|buy|vendre|sell|attendre|hold|wait)\b/i);
  if (!m) return 'hold';
  const w = m[1].toLowerCase();
  if (w === 'acheter' || w === 'buy') return 'buy';
  if (w === 'vendre' || w === 'sell') return 'sell';
  return 'hold';
}

/** Validate the assets list: 1–10 symbols, uppercase letters/digits. */
function normalizeAssets(assets) {
  if (assets === undefined) return null;
  if (!Array.isArray(assets) || assets.length === 0 || assets.length > 10) return null;
  const out = [];
  for (const a of assets) {
    if (typeof a !== 'string' || !a.trim()) return null;
    const s = a.trim().toUpperCase();
    if (!/^[A-Z0-9]{1,12}$/.test(s)) return null;
    if (!out.includes(s)) out.push(s);
  }
  return out.length > 0 ? out : null;
}

class InvestAuto {
  constructor({ omega, ndaxBaseUrl, fetchImpl, now } = {}) {
    this.omega = omega || null;
    this.ndaxBaseUrl = String(ndaxBaseUrl || '').replace(/\/+$/, '');
    this.fetchFn = fetchImpl || globalThis.fetch;
    this.now = now || Date.now;
    // Auto is OFF by default, at every start — explicit enable only.
    this.enabled = false;
    this.assets = [...DEFAULT_ASSETS];
    this.killSwitch = false;
    this.dayStart = null; // { date: 'YYYY-MM-DD', portfolioValue }
    this.counters = { runs: 0, orders: 0, blocked: 0, skipped: 0 };
    this.log = []; // ring buffer, metadata only
  }

  setKillSwitch(enabled) {
    this.killSwitch = enabled === true;
    return this.killSwitch;
  }

  status() {
    return {
      enabled: this.enabled,
      assets: [...this.assets],
      killSwitch: this.killSwitch,
      counters: { ...this.counters },
      dayStart: this.dayStart ? { ...this.dayStart } : null,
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

  /** One NDAX connector call. Throws InvestError('ndax_unreachable'). */
  async _ndax(path, { method = 'GET', body } = {}) {
    const url = this.ndaxBaseUrl + path;
    let res;
    try {
      res = await this.fetchFn(url, {
        method,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new InvestError('ndax_unreachable', 'ndax connector unreachable');
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  }

  /**
   * Sync the connector's own auto switch with the gateway switch.
   * Returns true when the connector confirms the requested state.
   */
  async _setConnectorAuto(on) {
    const path = on ? '/auto/enable' : '/auto/disable';
    const { status, json } = await this._ndax(path, {
      method: 'POST',
      body: { toggledBy: 'fame-gateway-invest' },
    });
    if (status < 200 || status >= 300) return false;
    if (json && typeof json.autoTradingEnabled === 'boolean') {
      return json.autoTradingEnabled === on;
    }
    return true; // 2xx without the flag: accept the connector's word
  }

  /**
   * Enable auto mode. The connector must agree FIRST — otherwise its
   * /signals/evaluate would refuse every order with 503 and the gateway
   * would claim to be on while nothing can trade (fail closed).
   */
  async enable(assets) {
    const list = normalizeAssets(assets);
    if (assets !== undefined && list === null) {
      throw new InvestError('invalid_assets', 'assets must be an array of 1-10 symbols');
    }
    const ok = await this._setConnectorAuto(true);
    if (!ok) {
      throw new InvestError('ndax_unreachable', 'ndax connector auto-enable failed');
    }
    this.enabled = true;
    if (list) this.assets = list;
    return this.status();
  }

  /**
   * Disable auto mode. The gateway flips OFF first and stays OFF even
   * if the connector cannot be reached — disabling must never fail.
   */
  async disable() {
    this.enabled = false;
    try {
      await this._setConnectorAuto(false);
    } catch {
      // Best effort only — the gateway is OFF regardless.
    }
    return this.status();
  }

  /** Model input for one asset: price, portfolio and position, no invention. */
  buildInvestInput(asset, price, portfolioValue, position) {
    const posText =
      position.qty > 0
        ? `Position actuelle : ${position.qty} ${asset}.`
        : 'Position actuelle : aucune.';
    return (
      `Évalue ${asset} pour un ordre PAPIER (simulation, aucun argent réel) : ` +
      `prix actuel ${price} CAD, valeur du portefeuille ${portfolioValue} CAD. ${posText} ` +
      'Recommande ACHETER, VENDRE ou ATTENDRE. ' +
      'Commence ta réponse par le mot ACHETER, VENDRE ou ATTENDRE, puis justifie en une phrase. ' +
      'Réponds en JSON {"answer": "...", "confidence": 85} avec un score de confiance entier entre 0 et 100 ' +
      'et la mention exacte « Pas un conseil financier ».'
    );
  }

  /**
   * One evaluation cycle over the configured assets.
   * Returns { enabled, killSwitch, ran, reason, results }.
   * Never throws for a single bad asset — it is recorded and skipped.
   */
  async run({ prices, executionMode, live } = {}) {
    if (live === true || executionMode === 'live') {
      throw new InvestError('live_not_unlocked', 'live orders are refused — paper only');
    }
    const base = {
      enabled: this.enabled,
      killSwitch: this.killSwitch,
      ran: false,
      reason: null,
      results: [],
    };
    if (!this.enabled) return { ...base, reason: 'auto_disabled' };
    if (this.killSwitch) return { ...base, reason: 'kill_switch_on' };

    // Account + positions first: without real numbers, no trade.
    let account;
    let positions;
    try {
      const [acc, pos] = await Promise.all([this._ndax('/account'), this._ndax('/positions')]);
      if (acc.status < 200 || acc.status >= 300) {
        throw new InvestError('ndax_unreachable', 'ndax /account failed');
      }
      if (pos.status < 200 || pos.status >= 300) {
        throw new InvestError('ndax_unreachable', 'ndax /positions failed');
      }
      account = acc.json || {};
      positions = Array.isArray(pos.json) ? pos.json : [];
    } catch (err) {
      if (err instanceof InvestError) throw err;
      throw new InvestError('ndax_unreachable', 'ndax connector unreachable');
    }
    const portfolioValue = Number(account.portfolio_value);
    if (!Number.isFinite(portfolioValue) || portfolioValue <= 0) {
      throw new InvestError('ndax_unreachable', 'ndax /account returned no usable portfolio value');
    }

    // Daily loss kill: first portfolio value seen today is the reference.
    // (The connector's own day P&L is 0 — it cannot trigger this kill
    // from live data — so the gateway enforces it from its own reads.)
    const today = this._today();
    if (!this.dayStart || this.dayStart.date !== today) {
      this.dayStart = { date: today, portfolioValue };
    }
    const dayPnlPct =
      ((portfolioValue - this.dayStart.portfolioValue) / this.dayStart.portfolioValue) * 100;
    if (dayPnlPct <= -DAILY_LOSS_KILL_PCT) {
      this.counters.blocked += 1;
      this._journal({ action: 'run_blocked', reason: 'daily_loss_limit' });
      return { ...base, ran: false, reason: 'daily_loss_limit' };
    }

    this.counters.runs += 1;
    const results = [];
    for (const asset of this.assets) {
      results.push(
        await this._evaluateAsset(asset, { prices, portfolioValue, positions, dayPnlPct })
      );
    }
    return { enabled: true, killSwitch: false, ran: true, reason: null, results };
  }

  async _evaluateAsset(asset, { prices, portfolioValue, positions, dayPnlPct }) {
    const position =
      positions.find((p) => String(p.symbol || '').toUpperCase() === asset) || null;
    const posQty =
      position && Number.isFinite(Number(position.qty)) ? Number(position.qty) : 0;
    const posValue =
      position && Number.isFinite(Number(position.market_value))
        ? Number(position.market_value)
        : 0;

    // Price: supplied by the caller (the app shows live prices), or
    // derived from the held position (market_value / qty). Never guessed.
    let price = null;
    if (prices && Number.isFinite(Number(prices[asset])) && Number(prices[asset]) > 0) {
      price = Number(prices[asset]);
    } else if (posQty > 0 && posValue > 0) {
      price = posValue / posQty;
    }
    if (price === null) {
      return this._record({ asset, action: 'skip', reason: 'no_price' });
    }
    if (!this.omega || typeof this.omega.ask !== 'function') {
      return this._record({ asset, action: 'error', reason: 'omega_unavailable' });
    }

    let reply;
    try {
      reply = await this.omega.ask({
        app: INVEST_APP,
        task: INVEST_TASK,
        input: this.buildInvestInput(asset, price, portfolioValue, {
          qty: posQty,
          value: posValue,
        }),
      });
    } catch {
      return this._record({ asset, action: 'error', reason: 'omega_error' });
    }
    const confidence =
      reply && Number.isFinite(Number(reply.confidence))
        ? Math.round(Number(reply.confidence))
        : NaN;
    const direction = parseDirection(reply && reply.answer);
    if (!Number.isFinite(confidence)) {
      return this._record({ asset, action: 'error', reason: 'omega_no_confidence' });
    }
    if (confidence < MIN_CONFIDENCE) {
      return this._record({
        asset,
        action: 'skip',
        reason: 'confidence_below_minimum',
        confidence,
      });
    }
    if (direction === 'hold') {
      return this._record({ asset, action: 'hold', confidence });
    }

    // Size: the position AFTER the order must stay <= 10 % of the
    // portfolio. A buy with no headroom left is refused, not shrunk
    // silently to a dust order — the caller sees the reason.
    let qty;
    if (direction === 'buy') {
      const headroom = (portfolioValue * MAX_POSITION_PCT) / 100 - posValue;
      qty = floorQty(headroom / price);
      if (qty <= 0) {
        return this._record({
          asset,
          action: 'skip',
          reason: 'position_exceeds_max_pct',
          confidence,
        });
      }
    } else {
      // Sell: the whole current position (a sell only shrinks it).
      if (posQty <= 0) {
        return this._record({ asset, action: 'skip', reason: 'no_position', confidence });
      }
      qty = posQty;
    }

    // Paper order via the connector's auto evaluation — it re-checks
    // every guardrail (confidence, size, daily loss, kill switch, its
    // own auto switch) before any fill.
    let evalRes;
    try {
      evalRes = await this._ndax('/signals/evaluate', {
        method: 'POST',
        body: {
          symbol: asset,
          direction: direction === 'buy' ? 'bullish' : 'bearish',
          confidence,
          qty,
          priceHint: price,
          execution_mode: 'paper',
          snapshot: {
            portfolioValue,
            dayPnlPct,
            currentPositionValue: posValue,
          },
        },
      });
    } catch {
      return this._record({ asset, action: 'error', reason: 'ndax_unreachable', confidence });
    }
    const json = evalRes.json || {};
    if (evalRes.status === 201 && json.allowed === true) {
      return this._record({
        asset,
        action: direction,
        confidence,
        allowed: true,
        orderId:
          typeof json.orderId === 'string' || typeof json.orderId === 'number'
            ? String(json.orderId)
            : null,
      });
    }
    return this._record({
      asset,
      action: direction,
      confidence,
      allowed: false,
      reason: typeof json.blockReason === 'string' ? json.blockReason : 'ndax_refused',
    });
  }

  _record(entry) {
    if (entry.allowed === true) this.counters.orders += 1;
    else if (entry.action === 'skip' || entry.action === 'hold' || entry.allowed === false) {
      this.counters.blocked += 1;
    } else {
      this.counters.skipped += 1;
    }
    this._journal(entry);
    return entry;
  }
}

module.exports = {
  InvestAuto,
  InvestError,
  MIN_CONFIDENCE,
  MAX_POSITION_PCT,
  DAILY_LOSS_KILL_PCT,
  INVEST_APP,
  INVEST_TASK,
  DEFAULT_ASSETS,
  parseDirection,
  normalizeAssets,
};
