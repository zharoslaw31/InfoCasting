/**
 * Збирає стрічку InfoCasting: блоги (RSS/Atom), Telegram-канали (t.me/s) і Reddit,
 * перекладає англійські заголовки й анонси українською і пише готові дані в теку виводу:
 *
 *   feed.json      усі свіжі матеріали (заголовки, анонси, картинки, переклад)
 *   c/<id>.json    повний текст матеріалу (+ коментарі Reddit) — додаток вантажить, коли відкриваєш
 *   cache.json     пам'ять перекладів, щоб не перекладати те саме двічі
 *
 * Запуск: node scripts/build-feed.mjs <тека-виводу>
 * У GitHub Actions (Update feed) тека виводу — гілка `data`, звідки дані бере додаток.
 *
 * Reddit з серверів GitHub без ключа майже не відповідає. Надійний шлях — безкоштовний ключ Reddit
 * (застосунок типу «script»): секрети репозиторію REDDIT_CLIENT_ID і REDDIT_CLIENT_SECRET (див. README).
 * Локально: REDDIT_CLIENT_ID=… REDDIT_CLIENT_SECRET=… node scripts/build-feed.mjs data-out
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { XMLParser } from 'fast-xml-parser';
import { parse as parseHtml, NodeType } from 'node-html-parser';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';

const DIR = dirname(fileURLToPath(import.meta.url));
const OUT = process.argv[2] || join(DIR, '..', 'data-out');
const DAY = 86400e3;
const NOW = Date.now();
const KEEP_DAYS = { rss: 14, reddit: 7, tg: 4 };
const PER_SOURCE = { rss: 15, reddit: 20, tg: 40 };
const MAX_TRANSLATE = 1500; // рядків за запуск; решта — наступного разу
const MAX_COMMENT_FETCH = 120;
const MAX_FULLTEXT = 120; // скільки повних статей добирати з сайтів за запуск (коли стрічка дає лише анонс)
const UA = 'InfoCasting/1.0 (personal RSS reader; +https://github.com/zharoslaw31/InfoCasting)';
const REDDIT_UA = 'web:infocasting:1.0 (personal RSS reader; +https://github.com/zharoslaw31/InfoCasting)';

const sources = JSON.parse(readFileSync(join(DIR, 'sources.json'), 'utf8'));
mkdirSync(join(OUT, 'c'), { recursive: true });
const readJson = (f, def) => {
  try {
    return JSON.parse(readFileSync(join(OUT, f), 'utf8'));
  } catch {
    return def;
  }
};
const prevFeed = readJson('feed.json', { items: [], sources: [] });
const cache = readJson('cache.json', {});

const hash = (s, n = 10) => createHash('sha1').update(s).digest('hex').slice(0, n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────── мережа ─────────────────────────

async function get(url, { timeout = 20000, headers = {}, tries = 2 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeout);
    try {
      const res = await fetch(url, { headers: { 'user-agent': UA, accept: '*/*', ...headers }, signal: ctl.signal, redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      last = e;
      if (/HTTP 4\d\d/.test(String(e?.message)) && !/429/.test(String(e?.message))) break;
      await sleep(1500 * (i + 1));
    } finally {
      clearTimeout(t);
    }
  }
  throw last;
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

// ───────────────────────── текст ─────────────────────────

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', laquo: '«', raquo: '»', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', middot: '·', bull: '•' };
export function decode(s) {
  return String(s ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCp(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCp(+d))
    .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);
}
const safeCp = (n) => {
  try {
    return String.fromCodePoint(n);
  } catch {
    return '';
  }
};
const clean = (s) => decode(String(s ?? '').replace(/<[^>]+>/g, ' ')).replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();

function latinShare(text) {
  const lat = (String(text).match(/[A-Za-z]/g) || []).length;
  const cyr = (String(text).match(/[Ѐ-ӿ]/g) || []).length;
  return lat + cyr ? lat / (lat + cyr) : 0;
}
const isForeign = (text) => latinShare(text) > 0.6 && /[A-Za-z]{3}/.test(text);

const excerpt = (s, n = 420) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n);
  const dot = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return (dot > n * 0.5 ? cut.slice(0, dot + 1) : cut.replace(/\s+\S*$/, '') + '…').trim();
};

const absUrl = (u, base) => {
  if (!u) return '';
  try {
    return new URL(decode(u), base).href;
  } catch {
    return '';
  }
};

// ───────────────────────── HTML → блоки ─────────────────────────

const SKIP = new Set(['script', 'style', 'noscript', 'iframe', 'svg', 'form', 'button', 'nav', 'footer', 'header', 'aside', 'select', 'input', 'object', 'embed', 'video', 'audio', 'source', 'template']);
const HEAD = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'ul', 'ol', 'li', 'blockquote', 'pre', 'figure', 'figcaption', 'table', 'tr', 'td', 'th', 'tbody', 'thead', 'dl', 'dt', 'dd', 'hr', 'br', 'center', 'details', 'summary', ...HEAD]);
const JUNK = /appeared first on|the post .* appeared|continue reading|read more »|^read more$|^share this|^related posts?:|^advertisement$|subscribe to our newsletter|click here to subscribe|^\[link\]$|^\[comments\]$|submitted by \/u\//i;

/** Блоки: [тип, текст|адреса]. Типи: p — абзац, h — заголовок, li — пункт, q — цитата, pre — код, img — картинка. */
export function htmlToBlocks(html, base) {
  if (!html) return [];
  const root = parseHtml(String(html), { comment: false, blockTextElements: { pre: true } });
  const out = [];
  let buf = '';
  const flush = (type = 'p') => {
    const t = buf.replace(/[ \t ]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
    buf = '';
    if (!t || JUNK.test(t)) return;
    out.push([type, t]);
  };
  const inline = (node) => {
    if (node.nodeType === NodeType.TEXT_NODE) return decode(node.rawText);
    if (node.nodeType !== NodeType.ELEMENT_NODE) return '';
    const tag = node.rawTagName?.toLowerCase();
    if (SKIP.has(tag)) return '';
    if (tag === 'br') return '\n';
    if (tag === 'img') return '';
    return node.childNodes.map(inline).join('');
  };
  const walk = (node, ctx) => {
    if (node.nodeType === NodeType.TEXT_NODE) {
      buf += decode(node.rawText);
      return;
    }
    if (node.nodeType !== NodeType.ELEMENT_NODE) return;
    const tag = node.rawTagName?.toLowerCase();
    if (!tag) return node.childNodes.forEach((c) => walk(c, ctx));
    if (SKIP.has(tag)) return;
    if (tag === 'img') {
      const src = absUrl(node.getAttribute('src') || node.getAttribute('data-src') || node.getAttribute('data-lazy-src'), base);
      const w = +(node.getAttribute('width') || 0);
      const h = +(node.getAttribute('height') || 0);
      if (!src || /feedburner|pixel|tracking|gravatar|\.gif(\?|$)|emoji|wp-includes\/images|share|badge|1x1|spacer/i.test(src) || (w && w < 80) || (h && h < 60)) return;
      flush();
      out.push(['img', src]);
      return;
    }
    if (tag === 'br') {
      buf += '\n';
      return;
    }
    if (HEAD.has(tag)) {
      flush();
      buf = inline(node);
      flush('h');
      return;
    }
    if (tag === 'li') {
      flush();
      // вкладені картинки в пункті списку — окремо
      node.querySelectorAll('img').forEach(() => {});
      buf = inline(node);
      flush('li');
      return;
    }
    if (tag === 'blockquote') {
      flush();
      const before = out.length;
      node.childNodes.forEach((c) => walk(c, 'q'));
      flush();
      for (let i = before; i < out.length; i++) if (out[i][0] === 'p') out[i][0] = 'q';
      return;
    }
    if (tag === 'pre') {
      flush();
      buf = node.textContent;
      const t = buf.replace(/\s+$/, '');
      buf = '';
      if (t.trim()) out.push(['pre', decode(t)]);
      return;
    }
    if (BLOCK.has(tag)) {
      flush();
      node.childNodes.forEach((c) => walk(c, ctx));
      flush();
      return;
    }
    node.childNodes.forEach((c) => walk(c, ctx));
  };
  walk(root, '');
  flush();
  // склеюємо дублікати картинок і порожнечу
  const res = [];
  for (const b of out) {
    const prev = res[res.length - 1];
    if (prev && prev[0] === b[0] && prev[1] === b[1]) continue;
    res.push(b);
  }
  return res.slice(0, 400);
}

const blocksText = (blocks) => blocks.filter((b) => b[0] !== 'img').map((b) => b[1]).join('\n');
const wordsOf = (s) => (String(s).match(/[\p{L}\p{N}]+/gu) || []).length;

// ───────────────────────── RSS / Atom ─────────────────────────

const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', textNodeName: '#text', cdataPropName: false, processEntities: true, htmlEntities: true, trimValues: true, parseTagValue: false });
const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const txt = (x) => {
  if (x == null) return '';
  if (typeof x === 'string' || typeof x === 'number') return String(x);
  if (Array.isArray(x)) return txt(x[0]);
  return String(x['#text'] ?? x['@href'] ?? '');
};

function feedLink(e) {
  const links = arr(e.link);
  for (const l of links) {
    if (typeof l === 'string') return l;
    if (l?.['@rel'] === 'alternate' || !l?.['@rel']) if (l?.['@href']) return l['@href'];
  }
  return txt(e.guid?.['@isPermaLink'] !== 'false' ? e.guid : '') || txt(e.id) || '';
}

function mediaImage(e) {
  for (const key of ['media:content', 'media:thumbnail', 'media:group']) {
    for (const m of arr(e[key])) {
      if (key === 'media:group') {
        const r = mediaImage(m);
        if (r) return r;
        continue;
      }
      const url = m?.['@url'];
      if (url && (!m['@medium'] || m['@medium'] === 'image') && !/\.(mp4|mp3|webm)(\?|$)/i.test(url)) return url;
    }
  }
  for (const en of arr(e.enclosure)) if (/^image\//.test(en?.['@type'] ?? '') && en['@url']) return en['@url'];
  if (e.image) return txt(e.image.url ?? e.image);
  return '';
}

export function parseFeed(text, src) {
  const doc = xml.parse(text);
  const ch = doc.rss?.channel ?? doc['rdf:RDF']?.channel;
  const entries = doc.rss ? arr(doc.rss.channel?.item) : doc.feed ? arr(doc.feed.entry) : doc['rdf:RDF'] ? arr(doc['rdf:RDF'].item) : [];
  if (!entries.length && !ch && !doc.feed) throw new Error('не RSS');
  const base = feedLink(ch ?? doc.feed ?? {}) || src.url;
  return entries.map((e) => {
    const link = absUrl(feedLink(e), base);
    const html = txt(e['content:encoded']) || txt(e.content) || txt(e.description) || txt(e.summary);
    const blocks = htmlToBlocks(html, link || base);
    const date = Date.parse(txt(e.pubDate) || txt(e.published) || txt(e.updated) || txt(e['dc:date'])) || 0;
    const author = clean(txt(e['dc:creator']) || txt(e.author?.name ?? e.author));
    const img = absUrl(mediaImage(e), link) || blocks.find((b) => b[0] === 'img')?.[1] || '';
    const title = clean(txt(e.title)) || excerpt(blocksText(blocks), 90);
    return { link, title, date, author: author.length < 80 ? author : '', img, blocks };
  });
}

// ───────────────────────── Telegram ─────────────────────────

const TG_ALERT_RE = /(повітрян\S*\s+тривог|відбій\s+(повітряної\s+)?тривог|тривога\s+(в|у|на|по)\s|загроза\s+(застосування\s+)?(балісти|ракет|бпла|авіабомб|каб|ударн)|рух\s+(ракет|бпла|шахед)|швидкісн\S*\s+ціл|(шахед|бпла|ракет\S*)\s+(курсом|в напрямку)\s|уваг[аи]!?\s*(балісти|ракет|бпла)|в укриття|🚨|🔴\s*тривог|🟢\s*відбій)/i;
const isAlertPost = (text) => String(text || '').length < 400 && TG_ALERT_RE.test(text);

function tgText(html) {
  return decode(String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<img[^>]*alt="([^"]*)"[^>]*>/gi, '$1').replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseTgPage(html) {
  const out = [];
  const parts = String(html || '').split(/<div class="tgme_widget_message_wrap[^"]*"[^>]*>/).slice(1);
  for (const p of parts) {
    const post = p.match(/data-post="([^"]+)"/);
    if (!post) continue;
    const time = p.match(/<time[^>]*datetime="([^"]+)"/);
    const txtm = p.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    const photos = [...p.matchAll(/tgme_widget_message_(?:photo_wrap|video_thumb|link_preview_image)[^>]*background-image:url\('([^']+)'\)/g)].map((m) => m[1]);
    const media = /tgme_widget_message_(photo|video|document|poll|roundvideo)/.test(p);
    const text = txtm ? tgText(txtm[1]) : '';
    const views = p.match(/tgme_widget_message_views">([^<]+)</)?.[1] ?? '';
    const linkPrev = p.match(/<a class="tgme_widget_message_link_preview" href="([^"]+)"/)?.[1] ?? '';
    out.push({ id: post[1], url: 'https://t.me/' + post[1], date: time ? Date.parse(time[1]) : 0, text, photos, media, views, link: decode(linkPrev) });
  }
  return out.filter((x) => x.text || x.photos.length);
}

function tgTitle(text) {
  const first = String(text || '').split('\n').find((l) => l.trim()) || '';
  const t = first.replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
  const words = t.split(' ');
  return words.length > 14 ? words.slice(0, 14).join(' ') + '…' : t.slice(0, 140);
}

// ───────────────────────── Reddit ─────────────────────────

// Офіційний API за безкоштовним ключем (застосунок типу «script» на reddit.com/prefs/apps).
// Безкоштовний рівень — до 100 запитів на хвилину на один ключ; Reddit повідомляє залишок у
// заголовках X-Ratelimit-*, тож ми їх читаємо й чекаємо, коли ліміт майже вичерпано.
let redditToken = null;
let redditTokenExp = 0;
let redditKeyErr = ''; // чому ключ не спрацював — пишемо в лог, щоб було видно, що виправити
const redditRate = { remaining: Infinity, resetAt: 0, used: 0 };
async function redditAuth() {
  const id = process.env.REDDIT_CLIENT_ID?.trim();
  if (!id) {
    redditKeyErr = 'ключа немає: секрети REDDIT_CLIENT_ID і REDDIT_CLIENT_SECRET не задані (див. README → Reddit)';
    return null;
  }
  const secret = process.env.REDDIT_CLIENT_SECRET?.trim() ?? '';
  const body = secret ? 'grant_type=client_credentials' : `grant_type=${encodeURIComponent('https://oauth.reddit.com/grants/installed_client')}&device_id=${hash(id + 'infocasting', 24)}`;
  let last = '';
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch('https://www.reddit.com/api/v1/access_token', {
        method: 'POST',
        headers: { authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded', 'user-agent': REDDIT_UA },
        body,
        signal: AbortSignal.timeout(20000),
      });
      const text = await res.text();
      let j = {};
      try {
        j = JSON.parse(text);
      } catch {}
      if (res.ok && j.access_token) {
        redditTokenExp = Date.now() + ((j.expires_in ?? 3600) - 60) * 1000;
        return j.access_token;
      }
      last = `HTTP ${res.status}${j.error ? ' ' + j.error : ''}`;
      // 401 — неправильний id/secret, 403 — Reddit ще не погодив доступ до API: повтор не допоможе
      if (res.status === 401 || res.status === 403 || j.error === 'unauthorized_client' || j.error === 'invalid_grant') break;
    } catch (e) {
      last = String(e?.message ?? e);
    }
    await sleep(2000 * (i + 1));
  }
  redditKeyErr =
    /401|invalid_grant/.test(last)
      ? `Reddit не прийняв ключ (${last}): перевірте REDDIT_CLIENT_ID і REDDIT_CLIENT_SECRET`
      : /403|unauthorized_client/.test(last)
        ? `Reddit відмовив ключу (${last}): переконайтеся, що застосунок має тип «script» і доступ до API погоджено`
        : `Reddit OAuth не вдався (${last})`;
  throw new Error(redditKeyErr);
}

let redditMode = null; // 'oauth' — офіційний API за ключем; 'rss' — публічні RSS-стрічки
let redditBlocked = false; // Reddit відмовив — більше не смикаємо його в цьому запуску
const RD_MAX_WAIT = 90e3; // довше чекати на ліміт не варто — продовжимо наступного запуску

async function redditJson(path) {
  if (!redditToken) throw new Error('немає ключа Reddit');
  if (redditBlocked) throw new Error('Reddit тимчасово обмежив запити — продовжимо наступного разу');
  const sep = path.includes('?') ? '&' : '?';
  for (let attempt = 0; attempt < 3; attempt++) {
    if (Date.now() > redditTokenExp) redditToken = await redditAuth();
    // ліміт майже вичерпано — чекаємо нового вікна (або здаємося до наступного запуску)
    if (redditRate.remaining < 3 && redditRate.resetAt > Date.now()) {
      const wait = redditRate.resetAt - Date.now() + 1000;
      if (wait > RD_MAX_WAIT) {
        redditBlocked = true;
        throw new Error('вичерпано безкоштовний ліміт Reddit — продовжимо наступного разу');
      }
      await sleep(wait);
      redditRate.remaining = Infinity;
    }
    let res;
    try {
      res = await fetch(`https://oauth.reddit.com${path}${sep}raw_json=1`, {
        headers: { authorization: `Bearer ${redditToken}`, 'user-agent': REDDIT_UA, accept: 'application/json' },
        signal: AbortSignal.timeout(20000),
        redirect: 'follow',
      });
    } catch (e) {
      if (attempt === 2) throw e;
      await sleep(2000 * (attempt + 1));
      continue;
    }
    redditRate.used++;
    const rem = parseFloat(res.headers.get('x-ratelimit-remaining') ?? '');
    const reset = parseFloat(res.headers.get('x-ratelimit-reset') ?? '');
    if (Number.isFinite(rem)) redditRate.remaining = rem;
    if (Number.isFinite(reset)) redditRate.resetAt = Date.now() + reset * 1000;
    if (res.ok) {
      redditMode = 'oauth';
      return res.json();
    }
    if (res.status === 401 && attempt < 2) {
      redditTokenExp = 0; // токен прострочився — візьмемо новий
      continue;
    }
    if (res.status === 429 && attempt < 2) {
      const ra = parseFloat(res.headers.get('retry-after') ?? '') * 1000 || (Number.isFinite(reset) ? reset * 1000 : 10e3);
      if (ra > RD_MAX_WAIT) {
        redditBlocked = true;
        throw new Error('HTTP 429: ліміт Reddit — продовжимо наступного разу');
      }
      await sleep(ra + 500);
      continue;
    }
    if (res.status >= 500 && attempt < 2) {
      await sleep(3000 * (attempt + 1));
      continue;
    }
    throw new Error(`HTTP ${res.status}`);
  }
  throw new Error('Reddit не відповів');
}

// Сабреддіти, які закрили, забанили чи перейменували: через один такий Reddit віддає 404/403
// на всю групу. Пам'ятаємо їх тиждень і пропускаємо, а решту групи вантажимо як звичайно.
const RD_DEAD_DAYS = 7;
function liveSubs(src) {
  const dead = cache._rdead ?? {};
  return src.subs.filter((s) => !(NOW - (dead[s.toLowerCase()] ?? 0) < RD_DEAD_DAYS * DAY));
}
function markDead(sub) {
  (cache._rdead ??= {})[sub.toLowerCase()] = NOW;
  console.log(`  Reddit: r/${sub} недоступний — пропускаємо його ${RD_DEAD_DAYS} днів`);
}
const isGone = (e) => /HTTP (403|404|451)\b/.test(String(e?.message));

function redditPost(d) {
  const permalink = 'https://www.reddit.com' + d.permalink;
  const ext = d.is_self ? '' : d.url_overridden_by_dest || d.url || '';
  let img = d.preview?.images?.[0]?.source?.url ?? '';
  if (!img && d.media_metadata) {
    const first = Object.values(d.media_metadata)[0];
    img = first?.s?.u ?? '';
  }
  if (!img && /\.(jpe?g|png|webp)(\?|$)/i.test(ext)) img = ext;
  if (!img && /^https?:/.test(d.thumbnail ?? '')) img = d.thumbnail;
  const blocks = d.selftext_html ? htmlToBlocks(decode(d.selftext_html), permalink) : [];
  if (d.is_gallery && d.media_metadata) {
    for (const m of Object.values(d.media_metadata).slice(0, 10)) if (m?.s?.u) blocks.push(['img', decode(m.s.u)]);
  } else if (img && !blocks.some((b) => b[0] === 'img') && !d.is_self) blocks.unshift(['img', decode(img)]);
  return {
    rid: d.id,
    link: permalink,
    ext: ext && !ext.includes('reddit.com/r/') && !ext.includes('redd.it') ? ext : '',
    title: decode(d.title),
    date: d.created_utc * 1000,
    author: 'u/' + d.author,
    sub: 'r/' + d.subreddit,
    img: decode(img),
    blocks,
    score: d.score,
    nc: d.num_comments,
    nsfw: d.over_18,
  };
}

function flattenComments(children, depth = 0, out = []) {
  for (const c of children ?? []) {
    if (out.length >= 30) break;
    if (c.kind !== 't1') continue;
    const d = c.data;
    if (!d || d.stickied || d.author === 'AutoModerator' || /^\[(deleted|removed)\]$/.test(d.body)) continue;
    const text = d.body_html ? blocksText(htmlToBlocks(decode(d.body_html), 'https://www.reddit.com')) : d.body;
    if (!text?.trim()) continue;
    out.push({ a: d.author, s: d.score, t: text.slice(0, 3000), d: depth });
    if (depth < 2 && d.replies?.data?.children) flattenComments(d.replies.data.children.slice(0, depth ? 2 : 3), depth + 1, out);
  }
  return out;
}

async function fetchReddit(src) {
  const subs = liveSubs(src);
  if (!subs.length) throw new Error('усі сабреддіти групи недоступні');
  if (redditToken) {
    const listing = async (list) => {
      const data = await redditJson(`/r/${list.join('+')}/top?t=day&limit=40`);
      return (data?.data?.children ?? []).filter((c) => c.kind === 't3').map((c) => redditPost(c.data));
    };
    try {
      return await listing(subs);
    } catch (e) {
      if (!isGone(e) || subs.length < 2) {
        if (isGone(e) && subs.length === 1) markDead(subs[0]);
        throw e;
      }
      // шукаємо, який сабреддіт «отруїв» групу, і вантажимо решту поодинці
      const out = [];
      for (const s of subs) {
        try {
          out.push(...(await listing([s])));
        } catch (e2) {
          if (isGone(e2)) markDead(s);
          else if (redditBlocked) break;
        }
      }
      return out;
    }
  }
  // без ключа — публічна RSS-стрічка (без рейтингу й коментарів); якщо Reddit відмовив, чекаємо наступного запуску
  if (redditBlocked) throw new Error('Reddit тимчасово не відповідає (додайте ключ Reddit)');
  let text;
  try {
    text = await get(`https://www.reddit.com/r/${subs.join('+')}/top/.rss?t=day&limit=40`, { headers: { 'user-agent': REDDIT_UA }, tries: 1 });
  } catch (e) {
    if (!/HTTP 404/.test(String(e?.message))) redditBlocked = true; // 404 — проблема групи, а не блокування
    throw e;
  }
  redditMode = 'rss';
  return parseFeed(text, { url: 'https://www.reddit.com' }).map((x) => ({
    ...x,
    rid: x.link.match(/comments\/([a-z0-9]+)/)?.[1] ?? '',
    sub: x.link.match(/\/r\/([^/]+)/)?.[1] ? 'r/' + x.link.match(/\/r\/([^/]+)/)[1] : '',
    author: x.author.replace(/^\/?u\//, 'u/'),
    blocks: x.blocks.filter((b) => !/^submitted by|^\[link\]|^\[comments\]/i.test(b[1])),
  }));
}

// ───────────────────────── переклад ─────────────────────────

const SEP = '\n¶¶\n';
async function gtx(text) {
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch('https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=uk&dt=t', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8', 'user-agent': UA },
        body: 'q=' + encodeURIComponent(text),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      return (d?.[0] ?? []).map((s) => s?.[0] ?? '').join('');
    } catch (e) {
      if (i === 3) throw e;
      await sleep(1500 * 2 ** i);
    }
  }
}

async function translateAll(texts) {
  const todo = [...new Set(texts.filter((t) => t && !cache[hash(t, 16)]))].slice(0, MAX_TRANSLATE);
  const batches = [];
  let cur = [];
  let len = 0;
  for (const t of todo) {
    if (cur.length && len + t.length + SEP.length > 3500) {
      batches.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(t);
    len += t.length + SEP.length;
  }
  if (cur.length) batches.push(cur);
  let done = 0;
  let failed = 0;
  await pool(batches, 3, async (batch) => {
    try {
      let parts = null;
      if (batch.length > 1) {
        parts = (await gtx(batch.join(SEP))).split(/\s*¶\s*¶\s*/);
        if (parts.length !== batch.length) parts = null;
      }
      if (!parts) parts = await Promise.all(batch.map((t) => gtx(t)));
      batch.forEach((t, i) => {
        if (parts[i]?.trim()) cache[hash(t, 16)] = parts[i].trim();
      });
      done += batch.length;
    } catch {
      failed += batch.length;
    }
  });
  return { done, failed, left: Math.max(0, texts.filter((t) => t && !cache[hash(t, 16)]).length) };
}
const tr = (t) => (t ? cache[hash(t, 16)] : undefined);

// ───────────────────────── повний текст ─────────────────────────

/** Повний текст статті з її сторінки (як «режим читання» в браузері). */
export async function fullText(url) {
  const html = await get(url, { timeout: 15000, tries: 1, headers: { accept: 'text/html,application/xhtml+xml' } });
  const { document } = parseHTML(html);
  const art = new Readability(document, { charThreshold: 400 }).parse();
  if (!art?.content) return null;
  const blocks = htmlToBlocks(art.content, url);
  return wordsOf(blocksText(blocks)) >= 150 ? blocks : null;
}

// ───────────────────────── збирання ─────────────────────────

async function fetchSource(src) {
  if (src.kind === 'rss') return parseFeed(await get(src.url), src);
  if (src.kind === 'tg') {
    const posts = parseTgPage(await get(`https://t.me/s/${src.handle}`));
    return posts
      .filter((p) => !isAlertPost(p.text))
      .map((p) => {
        const blocks = [...p.text.split(/\n{2,}/).map((t) => ['p', t.trim()]).filter((b) => b[1]), ...p.photos.slice(1).map((u) => ['img', u])];
        return { link: p.url, title: tgTitle(p.text) || src.name, date: p.date, author: src.name, img: p.photos[0] ?? '', blocks, views: p.views, ext: p.link };
      });
  }
  if (src.kind === 'reddit') return fetchReddit(src);
  return [];
}

function toItem(src, raw) {
  const text = blocksText(raw.blocks);
  const w = wordsOf(text);
  const x = excerpt(text);
  const lang = isForeign(raw.title + ' ' + x) ? 'en' : 'uk';
  const id = src.kind[0] + hash(raw.link || raw.title);
  const it = { id, s: src.id, k: src.kind, t: raw.title, u: raw.link, d: raw.date || NOW, x, w, l: lang };
  if (raw.author) it.a = raw.author;
  if (raw.img) it.i = raw.img;
  if (raw.ext) it.e = raw.ext;
  if (raw.sub) it.r = raw.sub;
  if (raw.score != null) it.sc = raw.score;
  if (raw.nc != null) it.nc = raw.nc;
  if (raw.rid) it.rid = raw.rid;
  if (raw.views) it.v = raw.views;
  if (raw.nsfw) it.nsfw = 1;
  return { it, blocks: raw.blocks };
}

async function main() {
  const t0 = Date.now();
  try {
    redditToken = await redditAuth();
    if (redditToken) console.log('Reddit: вхід за ключем (офіційний API)');
  } catch {}
  if (!redditToken) console.log(`Reddit: ${redditKeyErr} — Reddit пропускаємо`);

  const prevBySource = new Map();
  for (const it of prevFeed.items ?? []) {
    if (!prevBySource.has(it.s)) prevBySource.set(it.s, []);
    prevBySource.get(it.s).push(it);
  }

  // Reddit — по черзі й з паузами, решта — паралельно
  // Reddit без ключа часто відповідає лише на кілька запитів — тож щоразу починаємо з іншої групи
  // без ключа Reddit не відповідає зовсім (нових ключів він більше не видає) — тоді Reddit не чіпаємо
  const redditAll = redditToken ? sources.filter((s) => s.kind === 'reddit') : [];
  const shift = redditToken ? 0 : Math.floor(NOW / 1800e3) % Math.max(1, redditAll.length);
  const reddit = [...redditAll.slice(shift), ...redditAll.slice(0, shift)];
  const other = sources.filter((s) => s.kind !== 'reddit');
  const active = redditToken ? sources : other;
  const results = new Map();
  const runOne = async (src) => {
    try {
      const raws = await fetchSource(src);
      const minDate = NOW - KEEP_DAYS[src.kind] * DAY;
      const fresh = raws
        .filter((r) => (r.link || r.title) && (!r.date || r.date >= minDate) && r.date <= NOW + DAY)
        .filter((r) => !r.nsfw)
        .sort((a, b) => (src.kind === 'reddit' ? (b.score ?? 0) - (a.score ?? 0) : b.date - a.date))
        .slice(0, PER_SOURCE[src.kind]);
      results.set(src.id, { ok: true, n: fresh.length, items: fresh.map((r) => toItem(src, r)) });
    } catch (e) {
      results.set(src.id, { ok: false, err: String(e?.message ?? e).slice(0, 120), items: null });
    }
  };
  await Promise.all([
    pool(other, 12, runOne),
    (async () => {
      for (const src of reddit) {
        await runOne(src);
        if (!redditBlocked) await sleep(redditToken ? 700 : 4000);
      }
    })(),
  ]);

  // зведення: якщо джерело не відповіло — лишаємо його попередні матеріали
  const items = [];
  const contents = new Map();
  const status = [];
  for (const src of active) {
    const r = results.get(src.id);
    const prevStatus = (prevFeed.sources ?? []).find((s) => s.id === src.id);
    if (r?.ok) {
      for (const { it, blocks } of r.items) {
        items.push(it);
        contents.set(it.id, blocks);
      }
      status.push({ id: src.id, ok: 1, n: r.n, at: NOW });
    } else {
      const minDate = NOW - KEEP_DAYS[src.kind] * DAY;
      for (const it of prevBySource.get(src.id) ?? []) if (it.d >= minDate) items.push(it);
      status.push({ id: src.id, ok: 0, err: r?.err ?? 'немає відповіді', at: prevStatus?.at ?? 0 });
    }
  }
  // без дублікатів (той самий матеріал у кількох стрічках)
  const seen = new Set();
  const uniq = items.filter((it) => (seen.has(it.id) ? false : (seen.add(it.id), true)));

  // коментарі Reddit: для найкращих дописів, яких ще немає в кеші
  let commentsFetched = 0;
  if (redditMode === 'oauth') {
    const need = uniq
      .filter((it) => it.k === 'reddit' && it.rid && (it.nc ?? 0) > 0)
      .filter((it) => {
        const f = join(OUT, 'c', it.id + '.json');
        if (!existsSync(f)) return true;
        try {
          const c = JSON.parse(readFileSync(f, 'utf8'));
          return !c.cm || NOW - (c.cmAt ?? 0) > 12 * 3600e3;
        } catch {
          return true;
        }
      })
      .sort((a, b) => (b.sc ?? 0) - (a.sc ?? 0))
      .slice(0, MAX_COMMENT_FETCH);
    for (const it of need) {
      try {
        const data = await redditJson(`/comments/${it.rid}?sort=top&limit=25&depth=3`);
        const cm = flattenComments(data?.[1]?.data?.children);
        const blocks = contents.get(it.id) ?? readJson(`c/${it.id}.json`, {}).b ?? [];
        contents.set(it.id, blocks);
        contents.set(it.id + ':cm', cm);
        commentsFetched++;
      } catch {
        if (redditBlocked) break; // вичерпано ліміт — продовжимо наступного разу
        continue;
      }
      await sleep(650);
    }
  }

  // повні тексти для статей, у яких у стрічці лише анонс (раз на статтю; невдачі пам'ятаємо)
  const ft = (cache._ft ??= {});
  const short = uniq
    .filter((it) => it.k === 'rss' && it.w < 150 && it.u && ft[it.id] == null)
    .filter((it) => {
      const prev = readJson(`c/${it.id}.json`, null);
      if (prev?.full) {
        contents.set(it.id, prev.b);
        it.w = wordsOf(blocksText(prev.b));
        return false;
      }
      return true;
    })
    .slice(0, MAX_FULLTEXT);
  let fullOk = 0;
  await pool(short, 6, async (it) => {
    try {
      const blocks = await fullText(it.u);
      if (blocks) {
        const lead = contents.get(it.id)?.find((b) => b[0] === 'img');
        contents.set(it.id, lead && !blocks.some((b) => b[0] === 'img') ? [lead, ...blocks] : blocks);
        contents.set(it.id + ':full', true);
        it.w = wordsOf(blocksText(blocks));
        fullOk++;
      }
      ft[it.id] = blocks ? 1 : 0;
    } catch {
      ft[it.id] = 0;
    }
  });
  // уже добрані раніше повні тексти — зберігаємо, щоб не губити
  for (const it of uniq) {
    if (it.k !== 'rss' || ft[it.id] !== 1 || contents.get(it.id + ':full')) continue;
    const prev = readJson(`c/${it.id}.json`, null);
    if (prev?.full) {
      contents.set(it.id, prev.b);
      contents.set(it.id + ':full', true);
      it.w = Math.max(it.w, wordsOf(blocksText(prev.b)));
    }
  }

  // переклад заголовків і анонсів
  const foreign = uniq.filter((it) => it.l === 'en');
  const trStat = await translateAll(foreign.flatMap((it) => [it.t, it.x]));
  for (const it of foreign) {
    const tt = tr(it.t);
    const tx = tr(it.x);
    if (tt) it.tu = tt;
    if (tx) it.xu = tx;
  }

  // повні тексти: пишемо нові й оновлені, прибираємо застарілі
  const keep = new Set(uniq.map((it) => it.id));
  for (const [key, blocks] of contents) {
    if (key.endsWith(':cm') || key.endsWith(':full')) continue;
    if (!keep.has(key)) continue;
    const f = join(OUT, 'c', key + '.json');
    const cm = contents.get(key + ':cm');
    const prev = existsSync(f) ? readJson(`c/${key}.json`, {}) : {};
    const next = { b: blocks?.length ? blocks : (prev.b ?? []) };
    if (contents.get(key + ':full')) next.full = 1;
    if (cm) Object.assign(next, { cm, cmAt: NOW });
    else if (prev.cm) Object.assign(next, { cm: prev.cm, cmAt: prev.cmAt });
    const s = JSON.stringify(next);
    if (!existsSync(f) || readFileSync(f, 'utf8') !== s) writeFileSync(f, s);
  }
  for (const f of readdirSync(join(OUT, 'c'))) if (!keep.has(f.replace(/\.json$/, ''))) rmSync(join(OUT, 'c', f));

  // пам'ять перекладів: лише те, що ще потрібне
  const used = new Set(foreign.flatMap((it) => [it.t, it.x]).filter(Boolean).map((t) => hash(t, 16)));
  for (const k of Object.keys(cache)) if (k !== '_ft' && k !== '_rdead' && !used.has(k)) delete cache[k];
  for (const [k, t] of Object.entries(cache._rdead ?? {})) if (NOW - t > RD_DEAD_DAYS * DAY) delete cache._rdead[k];
  for (const k of Object.keys(ft)) if (!keep.has(k)) delete ft[k];

  uniq.sort((a, b) => b.d - a.d);
  const feed = {
    v: 1,
    updated: NOW,
    reddit: redditMode ?? 'off',
    sources: status,
    items: uniq,
  };
  writeFileSync(join(OUT, 'feed.json'), JSON.stringify(feed));
  writeFileSync(join(OUT, 'cache.json'), JSON.stringify(cache));
  writeFileSync(join(OUT, 'sources.json'), JSON.stringify(sources));

  const bad = status.filter((s) => !s.ok);
  const by = (k) => uniq.filter((it) => it.k === k).length;
  console.log(`Матеріалів: ${uniq.length} (блоги ${by('rss')}, Telegram ${by('tg')}, Reddit ${by('reddit')})`);
  console.log(`Переклад: нових ${trStat.done}, помилок ${trStat.failed}, на потім ${trStat.left}. Коментарів Reddit: ${commentsFetched}. Reddit: ${redditMode ?? 'недоступний'}${redditRate.used ? ` (запитів до API: ${redditRate.used}, залишок ліміту: ${redditRate.remaining})` : ''}`);
  console.log(`Повних текстів добрано з сайтів: ${fullOk} з ${short.length}`);
  console.log(`Не відповіли ${bad.length} з ${active.length}:`);
  for (const s of bad) console.log(`  ${sources.find((x) => x.id === s.id)?.name}: ${s.err}`);
  console.log(`Готово за ${Math.round((Date.now() - t0) / 1000)} с`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
