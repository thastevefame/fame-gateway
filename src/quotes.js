'use strict';

/**
 * Cotations en direct — sources gratuites, sans clé (Business Ultimum / OMEGA).
 *
 * Pourquoi deux sources :
 *
 *  - Stooq d'abord : CSV quotidien gratuit, sans clé. L'endpoint « q/l/ »
 *    cité dans la mission (stooq.com/q/l/?s=spy.us&f=sd2t2ohlcv&h&e=csv)
 *    retourne 404 depuis le 28 nov. 2026 — il semble retiré. Le CSV
 *    d'historique quotidien (stooq.com/q/d/l/?s=SYMBOLE&i=d) reste la
 *    voie Stooq documentée : dernière ligne = dernière clôture.
 *
 *  - Yahoo Finance ensuite : API chart v8 (query1.finance.yahoo.com),
 *    gratuite, sans clé, vérifiée le 28 nov. 2026 (^GSPC -> 7297,49).
 *    L'API quote v7, elle, exige un crumb (401 Unauthorized).
 *
 * Symboles Stooq vérifiés sur place le 28 nov. 2026 (stooq.com/q/?s=…) :
 *  - S&P 500 : ^SPX n'existe PAS chez Stooq ; ^USLC (CFD U.S. Large Cap,
 *    proxy du S&P 500) existe — 7295,67 le 27 nov. 2026.
 *  - NASDAQ Composite : ^NDQ existe — 24129,50 le 27 nov. 2026.
 *  - DAX : ^DAX existe — 25441,24 le 27 nov. 2026.
 *  - CAC 40 : ^CAC existe (lien « CAC40 (^CAC) » sur Stooq).
 *  - Dow Jones (^DJI), FTSE 100 (^UKX), Nikkei 225 (^N225), Euro Stoxx 50
 *    (^STOXX50E) et Shanghai (^SSEC) n'existent PAS sous ces symboles
 *    chez Stooq -> Yahoo Finance pour ces indices.
 *  - Devises : Stooq utilise eurusd / usdjpy / gbpusd ; or : xauusd
 *    (tous visibles dans les indices liés sur stooq.com).
 *
 * Règle d'or : on ne devine jamais un cours. Si les deux sources
 * échouent pour un indice, sa valeur reste `null` avec une `reason`.
 * Les valeurs Stooq sont des clôtures quotidiennes (pas du temps réel
 * intrajournalier) ; `timestamp` est la date de la cotation.
 */

const STOOQ_DAILY_URL = 'https://stooq.com/q/d/l/?s=';

const YAHOO_CHART_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/';

const USER_AGENT = 'fame-gateway/1.0 (+https://fame-gateway.fly.dev)';

const FETCH_TIMEOUT_MS = 8000;

const CACHE_TTL_MS = 60 * 1000;

// Les 15 indices macro de Business Ultimum, dans l'ordre affiché par BU.

const INDICES = [
  { id: 'sp500', label: 'S&P 500', stooq: '^uslc', yahoo: '^GSPC', currency: 'USD', unit: 'points' },
  { id: 'nasdaq', label: 'NASDAQ Composite', stooq: '^ndq', yahoo: '^IXIC', currency: 'USD', unit: 'points' },
  { id: 'dow', label: 'Dow Jones', stooq: null, yahoo: '^DJI', currency: 'USD', unit: 'points' },
  { id: 'eurostoxx50', label: 'Euro Stoxx 50', stooq: null, yahoo: '^STOXX50E', currency: 'EUR', unit: 'points' },
  { id: 'cac40', label: 'CAC 40', stooq: '^cac', yahoo: '^FCHI', currency: 'EUR', unit: 'points' },
  { id: 'dax', label: 'DAX', stooq: '^dax', yahoo: '^GDAXI', currency: 'EUR', unit: 'points' },
  { id: 'ftse100', label: 'FTSE 100', stooq: null, yahoo: '^FTSE', currency: 'GBP', unit: 'points' },
  { id: 'nikkei225', label: 'Nikkei 225', stooq: null, yahoo: '^N225', currency: 'JPY', unit: 'points' },
  { id: 'shanghai', label: 'Shanghai Composite', stooq: null, yahoo: '000001.SS', currency: 'CNY', unit: 'points' },
  { id: 'eurusd', label: 'EUR/USD', stooq: 'eurusd', yahoo: 'EURUSD=X', currency: 'USD', unit: 'taux' },
  { id: 'usdjpy', label: 'USD/JPY', stooq: 'usdjpy', yahoo: 'USDJPY=X', currency: 'JPY', unit: 'taux' },
  { id: 'gbpusd', label: 'GBP/USD', stooq: 'gbpusd', yahoo: 'GBPUSD=X', currency: 'USD', unit: 'taux' },
  { id: 'gold', label: 'Or', stooq: 'xauusd', yahoo: 'GC=F', currency: 'USD', unit: 'USD/oz' },
  { id: 'brent', label: 'Pétrole Brent', stooq: null, yahoo: 'BZ=F', currency: 'USD', unit: 'USD/baril' },
  { id: 'wti', label: 'Pétrole WTI', stooq: null, yahoo: 'CL=F', currency: 'USD', unit: 'USD/baril' },
];

const MACRO_RE =
  /(macro|cotation|bourse|s&p|nasdaq|dow\s*jones|euro\s*stoxx|cac\s*40|\bdax\b|ftse|nikkei|shanghai|eur\/usd|usd\/jpy|gbp\/usd|gold|brent|\bwti\b|p[eé]trole|march[ée]s?|indices?\s+boursiers?)/i;

function needsQuotes(text) {
  return MACRO_RE.test(String(text || ''));
}

async function fetchWithTimeout(fetchImpl, url, timeoutMs) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => { if (controller) controller.abort(); }, timeoutMs);
  try {
    return await fetchImpl(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'application/json, text/csv, */*' },
      signal: controller ? controller.signal : undefined,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(fetchImpl, url) {
  const res = await fetchWithTimeout(fetchImpl, url, FETCH_TIMEOUT_MS);
  if (!res.ok) throw new Error(`HTTP ${res.status} sur ${url}`);
  return res.text();
}

async function fetchJson(fetchImpl, url) {
  const res = await fetchWithTimeout(fetchImpl, url, FETCH_TIMEOUT_MS);
  if (!res.ok) throw new Error(`HTTP ${res.status} sur ${url}`);
  return res.json();
}

// Parse le CSV quotidien Stooq : « Date,Open,High,Low,Close,Volume ».
// Dernière ligne de données = dernière clôture ; l'avant-dernière sert
// à calculer la variation. Retourne null si le CSV est vide ou invalide.
function parseStooqCsv(text) {
  if (typeof text !== 'string') return null;
  const rows = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (rows.length < 2) return null;
  const data = rows.slice(1).map((line) => line.split(',')).filter((cols) => cols.length >= 5);
  if (data.length === 0) return null;
  const last = data[data.length - 1];
  const date = last[0];
  const value = Number(last[4]);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(value) || value <= 0) return null;
  let changePercent = null;
  let previousClose = null;
  if (data.length >= 2) {
    previousClose = Number(data[data.length - 2][4]);
    if (Number.isFinite(previousClose) && previousClose > 0) {
      changePercent = Math.round(((value - previousClose) / previousClose) * 10000) / 100;
    }
  }
  return { value, date, previousClose, changePercent };
}

// Parse la réponse Yahoo Finance chart v8.
function parseYahooChart(json) {
  const meta = json && json.chart && json.chart.result && json.chart.result[0] && json.chart.result[0].meta;
  if (!meta) return null;
  const value = Number(meta.regularMarketPrice);
  if (!Number.isFinite(value) || value <= 0) return null;
  const previousClose = Number(meta.previousClose !== undefined ? meta.previousClose : meta.chartPreviousClose);
  let changePercent = null;
  if (Number.isFinite(previousClose) && previousClose > 0) {
    changePercent = Math.round(((value - previousClose) / previousClose) * 10000) / 100;
  }
  const time = Number(meta.regularMarketTime);
  return {
    value,
    previousClose: Number.isFinite(previousClose) && previousClose > 0 ? previousClose : null,
    changePercent,
    timestamp: Number.isFinite(time) && time > 0 ? new Date(time * 1000).toISOString() : null,
    currency: meta.currency || null,
  };
}

function buildQuote(def, value, changePercent, previousClose, timestamp, source, symbol, reason) {
  return {
    id: def.id,
    label: def.label,
    value,
    changePercent,
    previousClose,
    currency: def.currency,
    unit: def.unit,
    source,
    symbol,
    timestamp,
    reason,
  };
}

async function fetchOne(def, fetchImpl) {
  if (def.stooq) {
    try {
      const parsed = parseStooqCsv(await fetchText(fetchImpl, `${STOOQ_DAILY_URL}${encodeURIComponent(def.stooq)}&i=d`));
      if (parsed) {
        return buildQuote(def, parsed.value, parsed.changePercent, parsed.previousClose, `${parsed.date}T00:00:00.000Z`, 'Stooq', def.stooq, null);
      }
    } catch (err) {
      // Repli Yahoo Finance ci-dessous.
    }
  }
  try {
    const parsed = parseYahooChart(await fetchJson(fetchImpl, `${YAHOO_CHART_URL}${encodeURIComponent(def.yahoo)}?range=5d&interval=1d`));
    if (parsed) {
      return buildQuote(def, parsed.value, parsed.changePercent, parsed.previousClose, parsed.timestamp, 'Yahoo Finance', def.yahoo, null);
    }
  } catch (err) {
    // Aucune source n'a répondu : valeur null avec raison (ci-dessous).
  }
  return buildQuote(def, null, null, null, null, null, def.stooq || def.yahoo, 'Aucune source gratuite sans clé n’a renvoyé de cotation vérifiable (Stooq puis Yahoo Finance).');
}

function createQuotesClient(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const cacheTtlMs = options.cacheTtlMs || CACHE_TTL_MS;
  let cached = null;
  let inFlight = null;

  async function getQuotes() {
    const now = Date.now();
    if (cached && now - cached.at < cacheTtlMs) return cached.data;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const fetchedAt = new Date().toISOString();
      const quotes = await Promise.all(INDICES.map((def) => fetchOne(def, fetchImpl)));
      const data = {
        fetchedAt,
        sources: 'Stooq (CSV quotidien, sans clé) puis Yahoo Finance (chart v8, sans clé)',
        quotes,
      };
      cached = { at: Date.now(), data };
      return data;
    })();
    try {
      return await inFlight;
    } finally {
      inFlight = null;
    }
  }

  return { getQuotes };
}

function getQuotes(options = {}) {
  return createQuotesClient(options).getQuotes();
}

// Bloc texte injecté dans le prompt OMEGA : les valeurs vérifiées,
// une par ligne, avec source et horodatage. Les null restent null.
function formatQuotesBlock(result) {
  if (!result || !Array.isArray(result.quotes)) return '';
  const lines = result.quotes.map((quote) => {
    if (quote.value === null || quote.value === undefined) {
      return `- ${quote.label} : null (${quote.reason || 'aucune cotation vérifiable'})`;
    }
    const change = quote.changePercent === null || quote.changePercent === undefined
      ? ''
      : `, variation ${quote.changePercent > 0 ? '+' : ''}${quote.changePercent} %`;
    const date = quote.timestamp ? String(quote.timestamp).slice(0, 10) : 'date inconnue';
    return `- ${quote.label} : ${quote.value} ${quote.currency || ''}${change} (source : ${quote.source}, symbole ${quote.symbol}, cotation du ${date}, récupéré le ${result.fetchedAt})`;
  });
  lines.unshift('[Cotations vérifiées en direct — reporte chaque valeur exactement, avec sa source et sa date. Valeur null = aucune cotation vérifiable, ne jamais inventer un cours :]');
  return lines.join('\n');
}

module.exports = {
  INDICES,
  CACHE_TTL_MS,
  createQuotesClient,
  getQuotes,
  parseStooqCsv,
  parseYahooChart,
  needsQuotes,
  formatQuotesBlock,
};
