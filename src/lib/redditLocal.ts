/**
 * Reddit прямо з пристрою — коли в збирача немає ключа Reddit.
 *
 * Сервери GitHub Reddit без ключа блокує, а звичайному телефону чи комп’ютеру віддає публічні
 * сторінки, як і браузеру. Тож додаток сам бере «топ за добу» кожної групи сабреддітів
 * (www.reddit.com/r/a+b/top.json), по одній групі з паузою — щоб не впертися в ліміт Reddit
 * для запитів без входу. Результат зберігається на пристрої й оновлюється раз на 30 хвилин.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isForeign, translateMany } from './translate';
import { Block, Content, Item, Source } from './types';

const KEY = 'infocasting/reddit-local/v1';
const FRESH_MS = 30 * 60e3; // групу оновлюємо не частіше
const KEEP_MS = 7 * 86400e3;
const PER_SOURCE = 20;
const GAP_MS = 6500; // ~9 запитів на хвилину — нижче ліміту Reddit для запитів без входу
const MAX_PER_RUN = 25;

type Stored = { at: Record<string, number>; items: Item[]; blocks: Record<string, Block[]> };

let mem: Stored | null = null;
let running = false;

/** Що востаннє відповів Reddit — показуємо в Профілі, щоб було видно причину, якщо дописів немає. */
export const redditLocalStatus: { at: number; ok: number; fail: number; err: string; running: boolean } = { at: 0, ok: 0, fail: 0, err: '', running: false };
const listeners = new Set<() => void>();
export function onRedditLocalStatus(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
const emit = () => listeners.forEach((fn) => fn());

async function load(): Promise<Stored> {
  if (mem) return mem;
  try {
    const raw = await AsyncStorage.getItem(KEY);
    mem = raw ? (JSON.parse(raw) as Stored) : null;
  } catch {
    mem = null;
  }
  mem ??= { at: {}, items: [], blocks: {} };
  return mem;
}

function save(s: Stored) {
  AsyncStorage.setItem(KEY, JSON.stringify(s)).catch(() => {});
}

/** Повний текст допису, узятого з пристрою (на сервері його немає). */
export async function localRedditContent(id: string): Promise<Content | null> {
  const s = await load();
  const b = s.blocks[id];
  return b ? { b } : null;
}

/** Збережені на пристрої дописи Reddit (одразу, без мережі). */
export async function cachedRedditItems(): Promise<Item[]> {
  const s = await load();
  return s.items.filter((it) => Date.now() - it.d < KEEP_MS);
}

const decode = (s = '') =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

/** Markdown Reddit → блоки тексту. */
function mdBlocks(md: string): Block[] {
  const out: Block[] = [];
  for (const raw of md.split(/\n{2,}/)) {
    const t = raw
      .replace(/!\[[^\]]*\]\((https?:[^)]+)\)/g, '')
      .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/(^|\s)[*_]([^*_]+)[*_]/g, '$1$2')
      .replace(/&#x200B;/gi, '')
      .trim();
    if (!t) continue;
    if (/^#{1,6}\s/.test(t)) out.push(['h', t.replace(/^#+\s*/, '')]);
    else if (/^>/.test(t)) out.push(['q', t.replace(/^>\s?/gm, '')]);
    else if (/^\s*[-*+]\s/.test(t)) for (const li of t.split(/\n(?=\s*[-*+]\s)/)) out.push(['li', li.replace(/^\s*[-*+]\s+/, '')]);
    else out.push(['p', t.replace(/\n/g, ' ')]);
  }
  return out;
}

type RPost = {
  id: string;
  permalink: string;
  title: string;
  created_utc: number;
  author: string;
  subreddit: string;
  is_self: boolean;
  selftext?: string;
  url?: string;
  url_overridden_by_dest?: string;
  thumbnail?: string;
  preview?: { images?: { source?: { url?: string } }[] };
  media_metadata?: Record<string, { s?: { u?: string } }>;
  is_gallery?: boolean;
  score: number;
  num_comments: number;
  over_18?: boolean;
  stickied?: boolean;
};

function toItem(src: Source, d: RPost): { it: Item; blocks: Block[] } {
  const link = 'https://www.reddit.com' + d.permalink;
  const ext = d.is_self ? '' : d.url_overridden_by_dest || d.url || '';
  let img = d.preview?.images?.[0]?.source?.url ?? '';
  if (!img && d.media_metadata) img = Object.values(d.media_metadata)[0]?.s?.u ?? '';
  if (!img && /\.(jpe?g|png|webp)(\?|$)/i.test(ext)) img = ext;
  if (!img && /^https?:/.test(d.thumbnail ?? '')) img = d.thumbnail!;
  img = decode(img);
  const blocks = mdBlocks(decode(d.selftext ?? ''));
  if (d.is_gallery && d.media_metadata) {
    for (const m of Object.values(d.media_metadata).slice(0, 10)) if (m?.s?.u) blocks.push(['img', decode(m.s.u)]);
  } else if (img && !d.is_self) blocks.unshift(['img', img]);
  const text = blocks.filter((b) => b[0] !== 'img').map((b) => b[1]).join(' ');
  const words = text.split(/\s+/).filter(Boolean);
  const x = words.length > 40 ? words.slice(0, 40).join(' ') + '…' : words.join(' ');
  const title = decode(d.title);
  const it: Item = {
    id: 'rd' + d.id, // id допису Reddit — однаковий на всіх пристроях
    s: src.id,
    k: 'reddit',
    t: title,
    u: link,
    d: d.created_utc * 1000,
    a: 'u/' + d.author,
    x,
    w: words.length,
    l: isForeign(title + ' ' + x) ? 'en' : 'uk',
    r: 'r/' + d.subreddit,
    sc: d.score,
    nc: d.num_comments,
    rid: d.id,
  };
  if (img) it.i = img;
  if (ext && !ext.includes('reddit.com/r/') && !ext.includes('redd.it')) it.e = ext;
  return { it, blocks };
}

class Limited extends Error {}

async function fetchGroup(src: Source, subs: string[]): Promise<RPost[]> {
  const path = `https://www.reddit.com/r/${subs.join('+')}/top`;
  let res: Response;
  try {
    res = await fetch(`${path}.json?t=day&limit=40&raw_json=1`);
  } catch (e) {
    // браузер не пустив відповідь (немає дозволу CORS чи мережа) — пробуємо RSS
    return fetchRss(path, String((e as Error)?.message ?? e));
  }
  if (res.status === 429) throw new Limited('HTTP 429');
  if (!res.ok) {
    if (res.status === 404) throw new Error('HTTP 404');
    return fetchRss(path, `HTTP ${res.status}`);
  }
  const j = await res.json();
  return ((j?.data?.children ?? []) as { kind: string; data: RPost }[]).filter((c) => c.kind === 't3').map((c) => c.data);
}

/** Запасний шлях: публічна RSS-стрічка (без рейтингу й коментарів). Працює там, де є DOMParser (сайт). */
async function fetchRss(path: string, why: string): Promise<RPost[]> {
  if (typeof DOMParser === 'undefined') throw new Error(why);
  let res: Response;
  try {
    res = await fetch(`${path}/.rss?t=day&limit=40`);
  } catch (e) {
    throw new Error(`${why}; RSS: ${String((e as Error)?.message ?? e)}`);
  }
  if (res.status === 429) throw new Limited('HTTP 429');
  if (!res.ok) throw new Error(`${why}; RSS: HTTP ${res.status}`);
  const doc = new DOMParser().parseFromString(await res.text(), 'text/xml');
  const out: RPost[] = [];
  doc.querySelectorAll('entry').forEach((e) => {
    const link = e.querySelector('link')?.getAttribute('href') ?? '';
    const m = link.match(/\/r\/([^/]+)\/comments\/([a-z0-9]+)/i);
    if (!m) return;
    const html = e.querySelector('content')?.textContent ?? '';
    const body = new DOMParser().parseFromString(html, 'text/html');
    const md = body.querySelector('.md');
    const img = body.querySelector('img')?.getAttribute('src') ?? '';
    out.push({
      id: m[2],
      permalink: new URL(link).pathname,
      title: e.querySelector('title')?.textContent ?? '',
      created_utc: Date.parse(e.querySelector('published')?.textContent ?? e.querySelector('updated')?.textContent ?? '') / 1000 || Date.now() / 1000,
      author: (e.querySelector('author name')?.textContent ?? '').replace(/^\/?u\//, ''),
      subreddit: m[1],
      is_self: !img,
      selftext: md ? Array.from(md.querySelectorAll('p, li, blockquote, h1, h2, h3')).map((x) => x.textContent?.trim()).filter(Boolean).join('\n\n') : '',
      thumbnail: img,
      score: 0,
      num_comments: 1,
    });
  });
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Оновлює застарілі групи по черзі. Після кожної групи викликає onUpdate з усіма дописами,
 * щоб стрічка поповнювалась поступово. muted — вимкнені джерела (їх не вантажимо).
 */
export async function refreshRedditLocal(sources: Source[], muted: Set<string>, onUpdate: (items: Item[]) => void) {
  if (running) return;
  running = true;
  redditLocalStatus.running = true;
  emit();
  try {
    const s = await load();
    const now = Date.now();
    const todo = sources
      .filter((x) => x.kind === 'reddit' && x.subs?.length && !muted.has(x.id))
      .filter((x) => now - (s.at[x.id] ?? 0) > FRESH_MS)
      .sort((a, b) => (s.at[a.id] ?? 0) - (s.at[b.id] ?? 0))
      .slice(0, MAX_PER_RUN);
    let first = true;
    for (const src of todo) {
      if (!first) await sleep(GAP_MS);
      first = false;
      let posts: RPost[];
      try {
        posts = await fetchGroup(src, src.subs!);
      } catch (e) {
        redditLocalStatus.fail++;
        redditLocalStatus.err = String((e as Error)?.message ?? e).slice(0, 160);
        redditLocalStatus.at = Date.now();
        emit();
        if (e instanceof Limited) break; // Reddit просить зачекати — решту візьмемо наступного разу
        // закритий сабреддіт ламає всю групу — тоді беремо сабреддіти поодинці
        if (!/^HTTP 404/.test(String((e as Error)?.message)) || src.subs!.length < 2) continue;
        posts = [];
        for (const sub of src.subs!) {
          await sleep(GAP_MS);
          try {
            posts.push(...(await fetchGroup(src, [sub])));
          } catch (e2) {
            if (e2 instanceof Limited) break;
          }
        }
      }
      const fresh = posts
        .filter((p) => !p.over_18 && !p.stickied && now - p.created_utc * 1000 < KEEP_MS)
        .sort((a, b) => b.score - a.score)
        .slice(0, PER_SOURCE)
        .map((p) => toItem(src, p));
      // переклад заголовків і анонсів (як робить сервер)
      const foreign = fresh.filter((f) => f.it.l === 'en');
      if (foreign.length) {
        try {
          const tr = await translateMany(foreign.flatMap((f) => [f.it.t, f.it.x]));
          foreign.forEach((f, i) => {
            if (tr[2 * i] && tr[2 * i] !== f.it.t) f.it.tu = tr[2 * i];
            if (tr[2 * i + 1] && tr[2 * i + 1] !== f.it.x) f.it.xu = tr[2 * i + 1];
          });
        } catch {}
      }
      const old = s.items.filter((it) => it.s !== src.id);
      for (const f of fresh) s.blocks[f.it.id] = f.blocks;
      s.items = [...old, ...fresh.map((f) => f.it)].filter((it) => now - it.d < KEEP_MS);
      const keep = new Set(s.items.map((it) => it.id));
      for (const id of Object.keys(s.blocks)) if (!keep.has(id)) delete s.blocks[id];
      s.at[src.id] = Date.now();
      save(s);
      redditLocalStatus.ok++;
      redditLocalStatus.at = Date.now();
      emit();
      onUpdate(s.items);
    }
  } finally {
    running = false;
    redditLocalStatus.running = false;
    emit();
  }
}
