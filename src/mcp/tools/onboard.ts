import { listEntities } from '../../db/entities.js';
import { getDatabase } from '../../db/index.js';
import { IMPORTANCE_MAX, IMPORTANCE_MIN, IMPORTANCE_NEUTRAL } from '../../db/observations.js';

export interface OnboardInput {
  source?: string;
}

export interface OnboardResult {
  instructions: string;
  existing_entities: string[];
  observation_count: number;
}

const RECENT_ENTITY_LIMIT = 30;

/**
 * Below this observation count, the prompt assumes a cold start and asks the AI
 * to do a full inventory extraction. Above it, the prompt switches to delta
 * capture — the dominant mode for mature memory stores.
 */
const BOOTSTRAP_THRESHOLD = 50;

interface NamespaceCount {
  namespace: string;
  count: number;
}

function getTotalObservationCount(): number {
  const db = getDatabase();
  const row = db.prepare('SELECT COUNT(*) as count FROM observations').get() as { count: number };
  return row.count;
}

function getTotalEntityCount(): number {
  const db = getDatabase();
  const row = db.prepare('SELECT COUNT(*) as count FROM entities').get() as { count: number };
  return row.count;
}

function getNamespaceCounts(): NamespaceCount[] {
  const db = getDatabase();
  return db.prepare(`
    SELECT
      CASE
        WHEN instr(name, ':') > 0 THEN substr(name, 1, instr(name, ':') - 1)
        ELSE '(no prefix)'
      END AS namespace,
      COUNT(*) AS count
    FROM entities
    GROUP BY namespace
    ORDER BY count DESC
  `).all() as NamespaceCount[];
}

function buildExistingSection(totalEntities: number, totalObservations: number, recentNames: string[]): string {
  if (totalEntities === 0) {
    return 'No entities exist yet — this is a fresh memory store.';
  }
  const namespaceCounts = getNamespaceCounts();
  const namespaceSummary = namespaceCounts
    .map(n => `\`${n.namespace}\` (${n.count})`)
    .join(', ');
  return `${totalEntities} entities, ${totalObservations} observations already stored.

   **Namespaces in use**: ${namespaceSummary}

   **${recentNames.length} most recently updated**: ${recentNames.join(', ')}

   For duplicate detection beyond the recent list, call \`recall\` with the candidate name or a semantic query before creating a new entity.`;
}

function bootstrapPrompt(sourceHint: string, existingSection: string): string {
  return `${sourceHint}Extract what you know about the user into Hippocampus memory. Follow these steps:

1. **Inventory** — List everything you know about this user across these categories:
   - Identity (name, location, background, languages)
   - Professional roles and affiliations
   - Active projects (name, description, status)
   - Skills and expertise
   - Preferences (tools, workflows, communication style)
   - Key decisions or principles they follow
   - Reasoning behind important decisions (not just what, but why — tradeoffs weighed, options rejected)
   - Recurring patterns the user diagnoses across encounters (founder archetypes, sales traps, failure modes). Signal: user references past cases by shorthand ("this is another X"). Store as its own entity so future matches are instant.
   - Half-formed ideas or open questions they are exploring

2. **Check existing** — ${existingSection}

   Use the same entity names for updates. Mimic the naming conventions shown above.

3. **Store** — For each piece of information, call the \`remember\` tool:
   - \`entity\`: Use the person's name for identity facts, "project:<name>" for projects, "pattern:<name>" for archetypes, "preference" for preferences
   - \`type\`: "person", "project", "pattern", "preference", "skill", "organization"
   - \`kind\`: "fact", "decision", "preference", "rationale", "exploration"
   - \`content\`: Telegraphic form for facts — drop articles, pronouns, filler. One fact per call. Richer kinds can be longer.
   - \`importance\`: range ${IMPORTANCE_MIN.toFixed(1)}–${IMPORTANCE_MAX.toFixed(1)}, neutral ${IMPORTANCE_NEUTRAL.toFixed(1)} (the default). Pass 1.5–${IMPORTANCE_MAX.toFixed(1)} for identity facts, core principles, and load-bearing decisions; below ${IMPORTANCE_NEUTRAL.toFixed(1)} to de-prioritise. A value outside the range is REJECTED — and the rejection comes back as a tool error, not an exception, so the write silently does not happen.
   - Examples:
     - Fact: remember({ entity: "karolina", type: "person", kind: "fact", content: "PhD atmospheric physics, TU Delft", importance: ${IMPORTANCE_MAX.toFixed(1)} })
     - Decision + rationale: remember({ entity: "project:hippocampus", kind: "decision", content: "Dropped remote Claude Code feature" }) then remember({ entity: "project:hippocampus", kind: "rationale", content: "Anthropic shipped native session sync — building commodity infrastructure wastes time better spent on core differentiator" })
     - Exploration: remember({ entity: "project:hippocampus", kind: "exploration", content: "Half-formed: what if memory server distinguished between facts and skills? Skills shape behavior, facts inform it. Not sure where the boundary is." })
     - Pattern: remember({ entity: "pattern:unfunded-visionary", type: "pattern", kind: "fact", content: "Technically literate, no funding, seeks advisor credibility validation. Signal: asks you to be front-facing for their venture. Not a prospect — ask doesn't match paid advisory." })

4. **Relationships** — Relationships between entities are auto-detected when entity names appear in content. Mention related entity names naturally.

5. **Verify** — After storing, call \`check_version({entity: "<name>"})\` on a few entities to confirm the writes succeeded (a non-null \`version_hash\` means the entity exists and has observations).`;
}

function ongoingPrompt(sourceHint: string, existingSection: string): string {
  return `${sourceHint}You are working with an established Hippocampus memory store. Do not re-extract what already exists — capture deltas only. This is the dominant mode for mature instances.

**Current state** — ${existingSection}

1. **Capture when:**
   - User states a new fact, decision, or rationale not already in memory
   - User diagnoses a recurring pattern (capture as \`pattern:<archetype>\`)
   - User gives feedback or correction about how to work
   - The conversation reaches a meaningful decision (not just discussion)
   - User says "save this", "remember that", "store the frame", "log this"
   - User shares an artifact (article, frame, framework) worth banking

2. **Do not capture:**
   - Identity facts already in memory — call \`recall\` first with the candidate content
   - Ephemeral task details that won't matter next session
   - Repetition of existing observations
   - Anything derivable from public sources without user-specific framing
   - Generic best-practice advice

3. **Store** — For each captured item, call the \`remember\` tool:
   - \`entity\`: Mimic the naming conventions in the namespace summary above. Bare name for the user; \`project:<slug>\`, \`pattern:<archetype>\`, \`skill:<name>\`, \`preference\`, \`ops:<context>\`, \`raw:<type>:<slug>\` for everything else.
   - \`type\`: "person", "project", "pattern", "preference", "skill", "organization"
   - \`kind\`: "fact", "decision", "rationale", "pattern", "preference", "exploration", "session-log"
   - \`content\`: Telegraphic form — drop articles, pronouns, filler. One claim per call. Richer kinds can be longer.
   - \`importance\`: range ${IMPORTANCE_MIN.toFixed(1)}–${IMPORTANCE_MAX.toFixed(1)}, neutral ${IMPORTANCE_NEUTRAL.toFixed(1)} (the default). Pass 1.5–${IMPORTANCE_MAX.toFixed(1)} for identity facts, core principles, and load-bearing decisions; below ${IMPORTANCE_NEUTRAL.toFixed(1)} to de-prioritise. A value outside the range is REJECTED — and the rejection comes back as a tool error, not an exception, so the write silently does not happen.

4. **On the \`remember\` response — handle \`near_matches\`:**
   - \`near_matches[].content\` is capped at 200 characters, on every entity. Anything longer comes back as a PREVIEW — not the stored text, and not a valid \`update\` key. A telegraphic observation shorter than that comes back whole, so you cannot tell which you have from the field alone: treat it as a preview unless you have re-read the observation. The handle is \`near_matches[].observation_id\`.
   - \`novelty\` < 0.3 (and a near-match exists with high overlap) → consolidate, in two steps and never one. **Step 1, re-read EVERY id you will pass to \`merge\` — not only the near match's.** \`merge\` DELETES every observation it is given and keeps only the \`content\` you pass, so any source you have not read is text you are about to destroy unseen. Call \`get_observation({observation_id: "<id>"})\` on each, which returns that exact row and nothing else. **This matters most on the path you would least suspect: when the response carries \`deduplicated: true\`, its \`observationId\` is NOT what you just wrote — your text was not stored at all, and that id names a pre-existing, longer observation you have never seen.** Passing it to \`merge\` with content composed from what you submitted deletes the difference, silently and with \`success: true\`. Do NOT use \`recall\` for this: it has no id filter, so it answers with whole observations ranked by similarity — and overlapping observations share an opening by construction, so the row you want is routinely not the top hit, while a wide enough limit to be sure of catching it returns the entire entity. It is also a write, bumping \`recall_count\` on everything it returns. Do NOT use \`context\` either: it returns no observation ids, and on a large entity it returns one page at a time. **Step 2, merge:** \`merge({observation_ids: [<this response's observationId>, <the near match's observation_id>], content: "<both texts combined, nothing dropped>"})\`. Do not accumulate duplicates. Use \`merge\`, not \`update\`, **whenever the response reports storing something** — on the ordinary path the new observation is ALREADY stored by the time you read this, so updating the old one just leaves the duplicate behind. On a \`deduplicated: true\` response nothing new was stored and there is no duplicate to clear, so consolidation there is optional: the reason to do it is genuine overlap among the OTHER observations, never the write you just made. \`merge\` refuses a group carrying two or more different kinds — the near match's \`kind\` tells you before you call, so either merge same-kind observations only, or \`update\` one to the common kind first (\`update\` matches on exact previous content, so it needs the full text from step 1 too).
   - **Where this stops working, and it is a boundary not a bug.** Step 1 is bounded now — \`get_observation\` returns one row whatever its size — so the limit has moved to step 2, where it was always the real one: \`merge\` caps \`content\` at 50,000 characters, the same cap \`remember\` enforces. **The cap is on the merged text YOU compose, not on the sum of the sources — so consolidate whenever that merged text comes in under 50,000, and not otherwise.** Those are different numbers: two heavily-overlapping 30,000-char siblings total 60,000 but may merge to 35,000, because the overlap collapses, and that is a fine merge. Two 45,000-char siblings that genuinely differ are the other case — readable, not combinable, because any \`content\` short enough to pass would be dropping tens of thousands of characters that \`merge\` then deletes with the originals. **Never trim to fit.** If the honest merged text does not fit, it is report-only: note the overlap and move on. Declining costs you a duplicate, which \`consolidate\` exists to sweep; merging past the cap costs you whatever did not fit, which nothing can recover.
   - If step 1 fails — \`get_observation\` returning \`success: false\` means the row is gone or the id is stale — do not consolidate. Leaving a duplicate is recoverable; merging on a preview is not.
   - **Exception — \`append_only: true\` in the response:** the entity is a log (dated entries sharing a format). Overlap between entries is expected and is NOT redundancy. Never \`update\`, \`merge\` or otherwise consolidate its observations, whatever the novelty score says; its \`near_matches\` carry no \`observation_id\` at all, deliberately — there is nothing there to act on.
   - \`novelty\` 0.3–0.6 → capture, but note the relationship to the near-match in your reasoning.
   - \`novelty\` > 0.6 → genuine new information.

5. **Relationships** — auto-detected when entity names appear in content. Mention related entity names naturally.

6. **Verify** — After storing, call \`check_version({entity: "<name>"})\` on the entity. A non-null \`version_hash\` confirms the write took effect; the AI can cache that hash and re-check later to detect staleness.

**Delta-capture examples:**
- New decision in this conversation: remember({ entity: "project:hippocampus", kind: "decision", content: "Branched onboard prompt into bootstrap vs ongoing modes at 50-obs threshold" })
- Pattern caught from a call: remember({ entity: "pattern:unfunded-visionary", type: "pattern", kind: "fact", content: "Technically literate, no funding, seeks advisor credibility validation. Signal: asks you to be front-facing for their venture." })
- Feedback / correction: remember({ entity: "preference:writing-rules", kind: "preference", content: "Never use 'here's what actually works' — banned phrasing", importance: 1.8 })
- Captured artifact: remember({ entity: "artifact:kyle-graph-matrix-frame-2026-04-14", kind: "fact", content: "<distilled frame from conversation>", source: "claude.ai conversation 2026-04-14" })`;
}

export function onboard(input: OnboardInput): OnboardResult {
  const recentEntities = listEntities({ limit: RECENT_ENTITY_LIMIT });
  const totalEntities = getTotalEntityCount();
  const totalObservations = getTotalObservationCount();

  const recentNames = recentEntities.map(e => e.name);

  const sourceHint = input.source
    ? `You are running in ${input.source}. `
    : '';

  const existingSection = buildExistingSection(totalEntities, totalObservations, recentNames);

  const instructions = totalObservations < BOOTSTRAP_THRESHOLD
    ? bootstrapPrompt(sourceHint, existingSection)
    : ongoingPrompt(sourceHint, existingSection);

  return {
    instructions,
    existing_entities: recentNames,
    observation_count: totalObservations,
  };
}
