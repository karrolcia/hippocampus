import { config } from '../../config.js';
import { getDatabase } from '../../db/index.js';
import { foldName, readLookups, type LookupEnd, type StoredLookup } from '../../db/lookups.js';
import { wordsOf } from '../../db/observations.js';

/** The lookup itself failed. */
type CertainMiss = Exclude<LookupEnd, 'found' | 'name_contains'>;
/** Only what came next suggests a miss. */
type PossibleMiss = 'searched_again' | 'opened_something_else' | 'opened_another_name';
/** Not counted as misses, and not proof that all went well. */
type Unclear = 'maybe_refused_for_size' | 'empty_with_a_filter' | 'name_saved_later' | 'then_other_words' | 'opened_then_searched_again';
type Verdict = CertainMiss | PossibleMiss | Unclear;

/**
 * Why `then_opened` is likely what was meant: its name shares a distinctive word
 * with the query, or this answer suggested it. null = it only came next.
 */
type Support = 'name' | 'suggested' | null;

interface Miss {
  tool: 'recall' | 'context';
  query: string;
  miss: CertainMiss | PossibleMiss;
  certain: boolean;
  times: number;
  last: string;
  then_opened: string | null;
  support: Support;
}

/**
 * A search, a later one in other words, and an entity only the later one
 * returned, which was then opened. The same question asked better, or a new
 * question: telling those apart takes language, so it is left to the reader.
 */
interface Rephrasing {
  query: string;
  then_searched: string;
  opened: string;
  times: number;
}

export interface MissesResult {
  success: boolean;
  /** false = HIPPO_LOOKUP_DAYS is 0, so no lookups says nothing about how well they went. */
  recording: boolean;
  days: number;
  lookups: number;
  without_sign_of_a_miss: number;
  /** Of the lookups that could be judged, so without the unclear ones. null = there were none, which is not 100%. */
  share_without_sign_of_a_miss: number | null;
  certain_misses: Record<CertainMiss, number>;
  possible_misses: Record<PossibleMiss, number>;
  unclear: Record<Unclear, number>;
  /** Different misses whose `then_opened` has support: what could be learned from. */
  clear_pairs: number;
  /** Answers a client may have refused for their size. The server is not told, so only the client's own record can say. */
  large_answers: { over_chars: number; recall: number; context: number; largest: number };
  misses: Miss[];
  misses_omitted: number;
  rephrasings: Rephrasing[];
  rephrasings_omitted: number;
  message: string;
}

/** Later than this, the next lookup is about something else. */
const FOLLOWS_WITHIN_MS = 10 * 60_000;
/**
 * A call that comes in this soon after the previous answer was sent together
 * with it. Measured from answer to start: calls sent at once wait for each other,
 * so on a slow server their answers are far apart and the gaps between them are not.
 */
const SENT_TOGETHER_MS = 700;
/** Room for the two lists, so the report is not itself refused for its size. */
const MISSES_CHARS = 20_000;
const REPHRASINGS_CHARS = 10_000;
/** A word in more names, or in a larger share of the texts, than this does not say what a query is about. */
const DISTINCTIVE_MAX_NAMES = 5;
const DISTINCTIVE_TEXT_SHARE = 0.05;
const DISTINCTIVE_MIN_TEXTS = 3;
const TEXTS_SAMPLED = 500;
/**
 * A client has refused an answer of 68,255 characters. Fixed, not the budget of
 * `context`: that never exceeds its own budget, so with a budget above what a
 * client takes the count would be zero while every long answer was refused.
 */
export const MAYBE_REFUSED_CHARS = 65_000;

const opens = (l: StoredLookup) => l.tool === 'context' && (l.end === 'found' || l.end === 'name_contains') && l.entities.length > 0;
const isCertain = (verdict: LookupEnd | Verdict): verdict is CertainMiss =>
  verdict === 'no_such_name' || verdict === 'nothing_found' || verdict === 'degraded' || verdict === 'error';

const sameWords = (a: string, b: string) => foldName(a.trim()) === foldName(b.trim());
/** "house:roof" is about a roof. Every name in a group has the prefix, so it is no evidence for one of them. */
const withoutPrefix = (name: string) => name.slice(name.indexOf(':') + 1);

interface Words {
  /** Both have a word that says what they are about, on this store: not "what", and not "log" where every log has it. */
  shared(a: string, b: string): boolean;
  /** The same words, or as above unless each names something the other does not: "log gallery" and "log kitchen" are two questions. */
  sameQuestion(a: string, b: string): boolean;
}

function readWords(): Words {
  const db = getDatabase();
  const count = (texts: string[]) => {
    const counts = new Map<string, number>();
    for (const text of texts) for (const word of new Set(wordsOf(text))) counts.set(word, (counts.get(word) ?? 0) + 1);
    return counts;
  };
  const inNames = count(db.prepare('SELECT name FROM entities').pluck().all() as string[]);
  const texts = db.prepare('SELECT content FROM observations ORDER BY rowid DESC LIMIT ?').pluck().all(TEXTS_SAMPLED) as string[];
  const inTexts = count(texts);
  const most = Math.max(DISTINCTIVE_MIN_TEXTS, texts.length * DISTINCTIVE_TEXT_SHARE);
  const distinctive = new Map<string, Set<string>>();
  const wordsThatTell = (text: string) => {
    let words = distinctive.get(text);
    if (!words) {
      words = new Set(wordsOf(text).filter(w => (inNames.get(w) ?? 0) <= DISTINCTIVE_MAX_NAMES && (inTexts.get(w) ?? 0) <= most));
      distinctive.set(text, words);
    }
    return words;
  };
  const shared = (a: string, b: string) => [...wordsThatTell(b)].some(word => wordsThatTell(a).has(word));
  const namesMore = (a: string, b: string) => [...wordsThatTell(a)].some(word => inNames.has(word) && !wordsThatTell(b).has(word));
  return { shared, sameQuestion: (a, b) => sameWords(a, b) || shared(a, b) && !(namesMore(a, b) && namesMore(b, a)) };
}

/** Splits the lookups of one connection into calls that were sent together. */
function groupsOf(lookups: StoredLookup[]): StoredLookup[][] {
  const groups: StoredLookup[][] = [];
  let answered = -Infinity;
  for (const lookup of lookups) {
    if (lookup.started - answered < SENT_TOGETHER_MS) groups[groups.length - 1].push(lookup);
    else groups.push([lookup]);
    answered = Math.max(answered, lookup.answered);
  }
  return groups;
}

/** The entity opened later that this lookup was probably about, going by evidence and not by order alone. */
function findMeant(lookup: StoredLookup, siblings: StoredLookup[], later: StoredLookup[][], words: Words): { name: string; support: Support } | undefined {
  const ofSiblings = new Set(siblings.flatMap(s => (s.end === 'found' ? s.entities : [])));
  let partial: { name: string; support: Support } | undefined;
  // What these words do find: in this answer, or when the same search was
  // repeated. Kept up to date per group; reading back over all of them for every
  // open took ten seconds on a busy history.
  const foundBySameWords = new Set(lookup.tool === 'recall' ? lookup.entities : []);
  for (const group of later) {
    if (lookup.tool === 'recall') {
      for (const l of group) if (l.tool === 'recall' && sameWords(l.query, lookup.query)) for (const name of l.entities) foundBySameWords.add(name);
    }
    const candidates = group.filter(opens).flatMap(open => {
      const name = open.entities[0];
      if (foundBySameWords.has(name)) return [];
      const support: Support =
        words.shared(lookup.query, withoutPrefix(name)) ? 'name'
        : lookup.end === 'no_such_name' && lookup.entities.includes(name) && !ofSiblings.has(name) ? 'suggested'
        : null;
      return support === null ? [] : [{ name, support, exact: open.end === 'found', place: lookup.entities.indexOf(name) }];
    });
    candidates.sort((a, b) => Number(b.exact) - Number(a.exact) || Number(b.support === 'name') - Number(a.support === 'name') || a.place - b.place);
    const [best] = candidates;
    if (best?.exact) return best;
    // Opened by a part of its name: may be the wrong one of several, so an exact name that follows wins.
    partial ??= best;
    // Only other questions from here on: what they lead to is not this answer.
    const searches = group.filter(l => l.tool === 'recall');
    if (searches.length > 0 && !searches.some(l => words.sameQuestion(lookup.query, l.query))) break;
  }
  return partial;
}

/** See `Rephrasing`. Up to the first group that opens something. */
function findRephrasing(lookup: StoredLookup, siblings: StoredLookup[], later: StoredLookup[][]): Omit<Rephrasing, 'times'> | undefined {
  if (lookup.tool !== 'recall' || lookup.filters.length > 0 || (lookup.end !== 'found' && lookup.end !== 'nothing_found')) return undefined;
  const until = later.findIndex(group => group.some(opens));
  // The search that found it and the one or two before that; earlier ones were about something else.
  if (until < 1 || until > 2) return undefined;
  const searches = later.slice(0, until).flat().filter(l => l.tool === 'recall').reverse();
  for (const open of later[until].filter(opens)) {
    const name = open.entities[0];
    if ([lookup, ...siblings].some(l => l.entities.includes(name))) continue;
    const search = searches.find(l => l.entities.includes(name));
    if (search && search.query !== '' && !sameWords(search.query, lookup.query)) return { query: lookup.query, then_searched: search.query, opened: name };
  }
  return undefined;
}

function judge(lookup: StoredLookup, siblings: StoredLookup[], later: StoredLookup[][], words: Words, names: Set<string>): { verdict: Verdict; name: string | null; support: Support } | undefined {
  const next = later[0] ?? [];
  let verdict: Verdict | undefined;
  let name: string | null = null;
  if (!isCertain(lookup.end) && lookup.chars > MAYBE_REFUSED_CHARS) return { verdict: 'maybe_refused_for_size', name: null, support: null };
  if (lookup.end === 'nothing_found' && lookup.filters.length > 0) verdict = 'empty_with_a_filter';
  // There is one now, so this was a check whether the name was free.
  else if (lookup.end === 'no_such_name' && names.has(foldName(lookup.query))) verdict = 'name_saved_later';
  else if (isCertain(lookup.end)) verdict = lookup.end;
  else if (lookup.end === 'name_contains') {
    const topic = foldName(lookup.query);
    const other = next.find(l => opens(l) && l.entities[0] !== lookup.entities[0] && topic !== '' && foldName(l.entities[0]).includes(topic));
    if (other) verdict = 'opened_another_name';
  } else if (lookup.tool === 'recall') {
    const opened = next.filter(opens).map(l => l.entities[0]);
    const elsewhere = opened.filter(e => !siblings.some(s => s.entities.includes(e)));
    if (opened.some(e => lookup.entities.includes(e))) {
      const after = later[1]?.some(l => l.tool === 'recall' && words.sameQuestion(lookup.query, l.query));
      return after ? { verdict: 'opened_then_searched_again', name: null, support: null } : undefined;
    }
    if (elsewhere.length > 0) {
      verdict = 'opened_something_else';
      name = elsewhere.length === 1 ? elsewhere[0] : null;
    } else if (opened.length === 0) {
      // `index` and then the same search in another format is reading more of the
      // answer. The other way round may mean that the full one was refused.
      const readsMore = (l: StoredLookup) =>
        lookup.format === 'index' && l.format !== 'index' && sameWords(l.query, lookup.query) && l.filters.join() === lookup.filters.join();
      const searches = next.filter(l => l.tool === 'recall' && !readsMore(l));
      if (searches.some(l => words.sameQuestion(lookup.query, l.query))) verdict = 'searched_again';
      else if (searches.length > 0) verdict = 'then_other_words';
    }
  }
  if (verdict === undefined) return undefined;
  // These failed for another reason than the words that were used, so there is nothing to pair.
  const meant = verdict === 'error' || verdict === 'degraded' ? undefined : findMeant(lookup, siblings, later, words);
  return { verdict, name: meant?.name ?? name, support: meant?.support ?? null };
}

function fitting<T>(items: T[], room: number): T[] {
  const end = items.findIndex(item => (room -= JSON.stringify(item, null, 2).length + 50) < 0);
  return end < 0 ? items : items.slice(0, end);
}

export function reportMisses(askedDays: number, now = Date.now()): MissesResult {
  const recording = config.lookupDays > 0;
  // Never claim a window longer than what is kept.
  const days = recording ? Math.min(askedDays, config.lookupDays) : askedDays;
  const lookups = readLookups(days, now);
  const byConnection = new Map<string, StoredLookup[]>();
  for (const lookup of lookups) {
    const list = byConnection.get(lookup.connection);
    if (list) list.push(lookup);
    else byConnection.set(lookup.connection, [lookup]);
  }

  const certain: Record<CertainMiss, number> = { no_such_name: 0, nothing_found: 0, degraded: 0, error: 0 };
  const possible: Record<PossibleMiss, number> = { searched_again: 0, opened_something_else: 0, opened_another_name: 0 };
  const unclear: Record<Unclear, number> = { maybe_refused_for_size: 0, empty_with_a_filter: 0, name_saved_later: 0, then_other_words: 0, opened_then_searched_again: 0 };
  const grouped = new Map<string, Miss>();
  const words = readWords();
  const names = new Set((getDatabase().prepare('SELECT name FROM entities').pluck().all() as string[]).map(foldName));
  const rephrased = new Map<string, Rephrasing & { last: number }>();
  let withSign = 0;
  for (const list of byConnection.values()) {
    const groups = groupsOf(list);
    groups.forEach((group, i) => {
      for (const lookup of group) {
        const later: StoredLookup[][] = [];
        for (let j = i + 1; j < groups.length && groups[j][0].started - lookup.answered <= FOLLOWS_WITHIN_MS; j++) later.push(groups[j]);
        const siblings = group.filter(l => l !== lookup);
        const rephrasing = lookup.query === '' ? undefined : findRephrasing(lookup, siblings, later);
        if (rephrasing) {
          const key = JSON.stringify([foldName(rephrasing.query.trim()), rephrasing.opened]);
          const same = rephrased.get(key);
          rephrased.set(key, { ...rephrasing, times: (same?.times ?? 0) + 1, last: Math.max(same?.last ?? 0, lookup.answered) });
        }
        const found = judge(lookup, siblings, later, words, names);
        if (!found) continue;
        const { verdict, name, support } = found;
        if (verdict in unclear) {
          unclear[verdict as Unclear]++;
          continue;
        }
        withSign++;
        if (isCertain(verdict)) certain[verdict]++;
        else possible[verdict as PossibleMiss]++;
        if (lookup.query === '') continue; // forgotten: counted, not shown
        const key = JSON.stringify([lookup.tool, foldName(lookup.query.trim()), verdict, name]);
        const last = new Date(lookup.answered).toISOString();
        const same = grouped.get(key);
        if (same) {
          same.times++;
          if (last > same.last) same.last = last;
          same.support ??= support;
        } else {
          grouped.set(key, { tool: lookup.tool, query: lookup.query, miss: verdict as Miss['miss'], certain: isCertain(verdict), times: 1, last, then_opened: name, support });
        }
      }
    });
  }

  // What can be learned from first: a miss with evidence of what was meant.
  const all = [...grouped.values()].sort((a, b) =>
    Number(b.support !== null) - Number(a.support !== null) ||
    Number(b.certain) - Number(a.certain) ||
    b.times - a.times ||
    b.last.localeCompare(a.last)
  );
  const misses = fitting(all, MISSES_CHARS);
  const allRephrased = [...rephrased.values()]
    .sort((a, b) => b.times - a.times || b.last - a.last)
    .map(({ last, ...rest }) => rest);
  const rephrasings = fitting(allRephrased, REPHRASINGS_CHARS);

  const tooLarge = (tool: string) => lookups.filter(l => l.tool === tool && l.chars > MAYBE_REFUSED_CHARS).length;
  const judged = lookups.length - Object.values(unclear).reduce((sum, n) => sum + n, 0);
  const fine = judged - withSign;
  return {
    success: true,
    recording,
    days,
    lookups: lookups.length,
    without_sign_of_a_miss: fine,
    share_without_sign_of_a_miss: judged === 0 ? null : Math.round((1000 * fine) / judged) / 1000,
    certain_misses: certain,
    possible_misses: possible,
    unclear,
    clear_pairs: all.filter(miss => miss.support !== null).length,
    large_answers: {
      over_chars: MAYBE_REFUSED_CHARS,
      recall: tooLarge('recall'),
      context: tooLarge('context'),
      largest: lookups.reduce((most, l) => Math.max(most, l.chars), 0),
    },
    misses,
    misses_omitted: all.length - misses.length,
    rephrasings,
    rephrasings_omitted: allRephrased.length - rephrasings.length,
    message: !recording
      ? 'Lookups are not recorded: HIPPO_LOOKUP_DAYS is 0.'
      : lookups.length === 0
        ? `No lookups in the last ${days} days.`
        : `${lookups.length} lookups in the last ${days} days: ${fine} of the ${judged} that could be judged show no sign of a miss. ` +
          'Certain misses failed themselves. Possible ones are a guess from what came next, which also happens when nothing went ' +
          'wrong. Unclear ones are left out of the share, also answers so large that a client may have refused them. then_opened without support only came next. rephrasings are for you to ' +
          'judge: the same question in other words, or a new question. A client that opens a new connection for every call can be ' +
          'counted, but not followed.',
  };
}
