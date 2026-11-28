'use strict';

/**
 * Web search for OMEGA AI — no API key, no new dependency.
 *
 * searchWeb() queries the DuckDuckGo HTML endpoint and returns the top
 * results as [{title, url, snippet}]. fetchPageText() fetches a page and
 * returns its readable text (tags stripped, bounded).
 *
 * Design rules (same as the rest of the gateway):
 *  - fetch is injectable (fetchFn) so tests never touch the network.
 *  - Short timeouts, double protection (AbortSignal.timeout + Promise.race)
 *    for fetch implementations that ignore the signal.
 *  - Any failure (network error, non-2xx, timeout, unparsable HTML)
 *    resolves to [] / '' — never a thrown exception, never a partial
 *    crash of the caller.
 *  - Nothing is logged here, so no query, URL or page content can leak
 *    into a log line.
 */

const DDG_HTML_URL = 'https://html.duckduckgo.com/html/?q=';
const DEFAULT_SEARCH_TIMEOUT_MS = 6000;
const DEFAULT_PAGE_TIMEOUT_MS = 5000;
const DEFAULT_MAX_RESULTS = 5;
const DEFAULT_MAX_CHARS = 8000;
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

/** Run a fetch with a hard timeout, even if the fetch impl ignores signals. */
function fetchWithTimeout(fetchFn, url, options, timeoutMs) {
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    const err = new Error('web fetch timed out');
    err.name = 'TimeoutError';
    timeoutId = setTimeout(() => reject(err), timeoutMs);
  });
  const attempt = fetchFn(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return Promise.race([attempt, timeoutPromise]).finally(() => {
    clearTimeout(timeoutId);
  });
}

/** Decode the common HTML entities (no DOM, no dependency). */
function decodeEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Strip tags, decode entities, collapse whitespace. */
function cleanText(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * DuckDuckGo sometimes wraps the real URL in its own redirector:
 * //duckduckgo.com/l/?uddg=<url-encoded target>. Unwrap it; return null
 * for links that are not real web results (internal / relative links).
 */
function unwrapResultUrl(rawHref) {
  if (typeof rawHref !== 'string' || !rawHref) return null;
  const href = decodeEntities(rawHref).trim();
  if (href.startsWith('//duckduckgo.com/l/?') || href.startsWith('https://duckduckgo.com/l/?')) {
    try {
      const u = new URL(href.startsWith('//') ? 'https:' + href : href);
      const target = u.searchParams.get('uddg');
      if (target) return decodeURIComponent(target);
    } catch {
      return null;
    }
    return null;
  }
  if (href.startsWith('//')) return 'https:' + href;
  if (href.startsWith('http://') || href.startsWith('https://')) return href;
  return null;
}

/**
 * Parse a DuckDuckGo HTML results page.
 * Result links carry class "result__a", snippets class "result__snippet"
 * (anchor or div). Attribute order in the tags is not assumed.
 * Returns [{title, url, snippet}] in page order, capped at maxResults.
 */
function parseDuckDuckGo(html, maxResults = DEFAULT_MAX_RESULTS) {
  const results = [];
  if (typeof html !== 'string' || !html) return results;
  const limit = Number.isFinite(maxResults) && maxResults > 0 ? maxResults : DEFAULT_MAX_RESULTS;

  // All anchor tags, in order, with their full opening tag + inner HTML.
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const anchors = [];
  let m;
  while ((m = anchorRe.exec(html)) !== null) {
    anchors.push({ attrs: m[1], inner: m[2], index: m.index, end: m.index + m[0].length });
  }

  // Snippet elements (anchor or div) with class result__snippet.
  const snippetRe = /<(?:a|div)\b([^>]*)>([\s\S]*?)<\/(?:a|div)>/gi;
  const snippets = [];
  while ((m = snippetRe.exec(html)) !== null) {
    if (/\bresult__snippet\b/.test(m[1])) {
      snippets.push({ index: m.index, text: cleanText(m[2]) });
    }
  }

  // Only result links (class result__a) start a result — snippet anchors
  // are handled separately below.
  const resultLinks = anchors.filter((a) => /\bresult__a\b/.test(a.attrs));

  for (let i = 0; i < resultLinks.length && results.length < limit; i += 1) {
    const a = resultLinks[i];
    const hrefMatch = a.attrs.match(/href="([^"]*)"/) || a.attrs.match(/href='([^']*)'/);
    const url = unwrapResultUrl(hrefMatch ? hrefMatch[1] : '');
    if (!url) continue;
    const title = cleanText(a.inner);
    if (!title) continue;
    // Snippet: the first result__snippet after this link, before the next
    // result link.
    const nextLinkIndex = i + 1 < resultLinks.length ? resultLinks[i + 1].index : Infinity;
    const snippet = snippets.find((s) => s.index > a.end && s.index < nextLinkIndex);
    results.push({ title, url, snippet: snippet ? snippet.text : '' });
  }
  return results;
}

/**
 * Search the web (DuckDuckGo HTML, no API key).
 * Returns [{title, url, snippet}] (max `maxResults`, default 5).
 * Any failure resolves to [].
 */
async function searchWeb(query, { fetchFn, timeoutMs, maxResults } = {}) {
  const q = typeof query === 'string' ? query.trim() : '';
  if (!q) return [];
  const fetchImpl = fetchFn || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return [];
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_SEARCH_TIMEOUT_MS;
  const limit = Number.isFinite(maxResults) && maxResults > 0 ? maxResults : DEFAULT_MAX_RESULTS;
  let res;
  try {
    res = await fetchWithTimeout(
      fetchImpl,
      DDG_HTML_URL + encodeURIComponent(q),
      { method: 'GET', headers: { accept: 'text/html', 'user-agent': USER_AGENT } },
      timeout
    );
  } catch {
    return [];
  }
  if (!res || !res.ok) return [];
  let html;
  try {
    html = typeof res.text === 'function' ? await res.text() : '';
  } catch {
    return [];
  }
  try {
    return parseDuckDuckGo(html, limit);
  } catch {
    return [];
  }
}

/**
 * Fetch a page and return its readable text (tags stripped), bounded to
 * maxChars (default 8000). Scripts, styles and comments are removed.
 * Any failure resolves to ''.
 */
async function fetchPageText(url, { fetchFn, timeoutMs, maxChars } = {}) {
  if (typeof url !== 'string' || !url.trim()) return '';
  const fetchImpl = fetchFn || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return '';
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PAGE_TIMEOUT_MS;
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_CHARS;
  let res;
  try {
    res = await fetchWithTimeout(
      fetchImpl,
      url,
      { method: 'GET', headers: { accept: 'text/html,*/*', 'user-agent': USER_AGENT } },
      timeout
    );
  } catch {
    return '';
  }
  if (!res || !res.ok) return '';
  let html;
  try {
    html = typeof res.text === 'function' ? await res.text() : '';
  } catch {
    return '';
  }
  try {
    const text = decodeEntities(
      String(html)
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
    )
      .replace(/\s+/g, ' ')
      .trim();
    return text.slice(0, limit);
  } catch {
    return '';
  }
}

module.exports = {
  searchWeb,
  fetchPageText,
  parseDuckDuckGo,
  decodeEntities,
  cleanText,
  DDG_HTML_URL,
  DEFAULT_SEARCH_TIMEOUT_MS,
  DEFAULT_PAGE_TIMEOUT_MS,
  DEFAULT_MAX_RESULTS,
  DEFAULT_MAX_CHARS,
};
