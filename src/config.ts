import { createRequire } from 'node:module';
import { config as dotenvConfig } from 'dotenv';
import { z } from 'zod';

dotenvConfig();

const require = createRequire(import.meta.url);
const pkg = require('../package.json');
export const VERSION: string = pkg.version;

// Entities whose observations are append-only by contract: each write is a new
// log entry, never a restatement of an earlier one. Dedup-on-write must not
// touch them — a >= 0.85 similarity match between two entries written weeks
// apart is the shared skeleton of the log format, not redundant information.
// See D10 / CLAUDE.md "Dedup on write".
export const DEFAULT_APPEND_ONLY_PREFIXES = 'ops:daily-log:,ops:session-check,synthesis:';

export function parseAppendOnlyPrefixes(raw: string): string[] {
  const splitList = (value: string) =>
    value
      .split(',')
      .map(prefix => prefix.trim().toLowerCase())
      .filter(prefix => prefix.length > 0);

  if (raw.trim().toLowerCase() === 'none') return [];
  const prefixes = splitList(raw);
  // Blank, or a value that parses to nothing (",", ",,"), is an unset or
  // typo'd variable — not a request to turn off data-loss protection. Only the
  // literal 'none' does that.
  return prefixes.length > 0 ? prefixes : splitList(DEFAULT_APPEND_ONLY_PREFIXES);
}

/**
 * True when the entity's observations are append-only by contract. Four
 * consumers, one per hazard leg — keep this list current, it is what tells the
 * next editor how much rides on the predicate:
 *   - `remember`  — dedup exemption, so a write cannot evict a dated entry (D10)
 *   - `consolidate` — never propose merging/pruning dated entries (D11)
 *   - `recall`    — never flag a dated entry `stale`, since the hint's remedy
 *                   is `update`, which replaces it (D12)
 *   - `context`   — a log NEIGHBOUR is listed, never expanded or walked through:
 *                   everything gets mentioned in a log, so its whole text rode
 *                   along with every small entity it had ever named (D32)
 *
 * trim() because entity names are stored verbatim (the content sanitizer
 * deliberately keeps \t, \n, \r) and are looked up by exact match — so
 * " synthesis:x" is a distinct entity whose name startsWith() would miss. The
 * guard has to fail safe on a malformed name, not open a destructive path.
 */
export function isAppendOnlyEntity(entityName: string): boolean {
  const name = entityName.trim().toLowerCase();
  return config.appendOnlyPrefixes.some(prefix => name.startsWith(prefix));
}

/**
 * Default size of one `context` response, in characters of the serialized
 * text. Clients reject a tool result past their own token cap (Claude Code
 * refused one at 68,255 chars, see CLAUDE.md), and a rejected response is worth
 * nothing to the caller. The cap is not published and is counted in tokens, so
 * this is a choice below the known refusal, not a measured limit.
 */
export const DEFAULT_CONTEXT_MAX_CHARS = 40_000;
/** Below this the fixed fields and the message leave no room for an observation. */
export const MIN_CONTEXT_MAX_CHARS = 4_000;

/** How long lookups are kept (D36). Long enough to compare one month with the one before. */
export const DEFAULT_LOOKUP_DAYS = 90;

const configSchema = z.object({
  port: z.coerce.number().default(3000),
  host: z.string().default('0.0.0.0'),
  dbPath: z.string().default('./data/hippocampus.db'),
  passphrase: z.string().min(1, 'HIPPO_PASSPHRASE is required'),
  rateLimitRecall: z.coerce.number().default(60),
  token: z.string().optional(),
  agentToken: z.string().min(32).optional(),
  oauthIssuer: z.string().url().optional(),
  oauthUser: z.string().optional(),
  oauthPasswordHash: z.string().optional(),
  transformersCache: z.string().optional(),
  contextMaxObservations: z.coerce.number().min(10).max(10000).default(100),
  // Blank has to mean the default here too, and for a sharper reason than
  // below: `z.coerce.number()` reads "" as 0, and 0 is the "no limit" value, so
  // a forwarded-but-unset variable would silently switch the budget off.
  contextMaxChars: z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce
      .number()
      .int()
      .refine(n => n === 0 || n >= MIN_CONTEXT_MAX_CHARS, `must be 0 (no limit) or at least ${MIN_CONTEXT_MAX_CHARS}`)
      .default(DEFAULT_CONTEXT_MAX_CHARS)
  ),
  // Blank means the default, as above: "" would become 0, and 0 deletes what is there.
  lookupDays: z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().min(0).max(3650).default(DEFAULT_LOOKUP_DAYS)
  ),
  // Comma-separated entity-name prefixes treated as append-only. Governs four
  // behaviours, not just dedup — see isAppendOnlyEntity above.
  // Unset OR blank -> the defaults above; the literal 'none' -> no exemptions.
  // Blank has to mean defaults, not "off": docker-compose's `${VAR:-}` idiom
  // forwards an unset variable as an empty string, so treating blank as "no
  // exemptions" would quietly disable data-loss protection on every deployment
  // that merely forwards the variable without setting it. Disabling is possible,
  // but it has to be typed out.
  appendOnlyPrefixes: z.string().default(DEFAULT_APPEND_ONLY_PREFIXES).transform(parseAppendOnlyPrefixes),
});

export type Config = z.infer<typeof configSchema>;

function loadConfig(): Config {
  const result = configSchema.safeParse({
    port: process.env.PORT,
    host: process.env.HOST,
    dbPath: process.env.HIPPO_DB_PATH,
    passphrase: process.env.HIPPO_PASSPHRASE,
    rateLimitRecall: process.env.RATE_LIMIT_RECALL,
    token: process.env.HIPPO_TOKEN,
    agentToken: process.env.HIPPO_AGENT_TOKEN,
    oauthIssuer: process.env.HIPPO_OAUTH_ISSUER,
    oauthUser: process.env.HIPPO_OAUTH_USER,
    oauthPasswordHash: process.env.HIPPO_OAUTH_PASSWORD_HASH,
    transformersCache: process.env.TRANSFORMERS_CACHE,
    contextMaxObservations: process.env.HIPPO_CONTEXT_MAX_OBSERVATIONS,
    contextMaxChars: process.env.HIPPO_CONTEXT_MAX_CHARS,
    lookupDays: process.env.HIPPO_LOOKUP_DAYS,
    appendOnlyPrefixes: process.env.HIPPO_APPEND_ONLY_PREFIXES,
  });

  if (!result.success) {
    const errors = result.error.issues.map(e => `${e.path.join('.')}: ${e.message}`);
    throw new Error(`Configuration error:\n${errors.join('\n')}`);
  }

  return result.data;
}

export const config = loadConfig();
