/**
 * A `locked` node: puzzle-locked content (packages/puzzle-lock). The page shows only what is public: the label, the
 * prompt and the teaser, and a note that unlocking needs JavaScript. The lock itself, salt and ciphertext but never
 * the content, goes in a `<script type="application/json">`, which browsers never run, for the puzzle runtime
 * (packages/puzzle-runtime) to turn into a board and open in the visitor's browser. The block is `data-nosnippet`, so
 * search engines quote none of it.
 */

import { isRecord } from '@portfolio-blog/document/helpers';
import type { LockEnvelope, Node } from '@portfolio-blog/schema-ts';
import { escapeHtml, multiline, scriptJson, tag } from './escape.js';
import type { NodeContext } from './nodes.js';

/** The JSON the runtime reads from a locked block's `pb-lock-data` script. */
export interface LockData {
  version: 1;
  /** The node id, which the key and the authenticated data are bound to. */
  blockId: string;
  /** Normalised base path (`''` or `/blog`), for root-relative links in the content. */
  basePath: string;
  lock: LockEnvelope;
}

/** The note the runtime replaces; it stays where JavaScript is off. */
export const LOCK_NOTE = 'Unlocking this needs JavaScript.';

const pick = (record: Record<string, unknown>, keys: readonly string[]) =>
  Object.fromEntries(keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]));

/**
 * The envelope's own fields and nothing else, as stored: the runtime checks them before it derives anything, and a
 * field the format does not have (an editor's stray plaintext, say) never reaches the page. Only a recall lock has a
 * start: a hidden-start lock's start is part of its secret, so a stray one stays out too. `null` without content.
 */
function envelope(raw: unknown): LockEnvelope | null {
  if (!isRecord(raw) || !isRecord(raw.content)) return null;
  const kdf = isRecord(raw.kdf) ? pick(raw.kdf, ['alg', 'iter']) : raw.kdf;
  const fields = ['v', 'game', 'mode', ...(raw.mode === 'recall' ? ['start'] : []), 'secret', 'salt', 'plies'];
  return { ...pick(raw, fields), kdf, content: pick(raw.content, ['iv', 'ct']) } as LockEnvelope;
}

export function renderLocked(node: Node, ctx: NodeContext, common: Record<string, string | undefined>): string {
  const props = isRecord(node.properties) ? node.properties : {};
  const text = (key: string) => (typeof props[key] === 'string' && props[key] !== '' ? (props[key] as string) : undefined);
  const label = text('label') ?? 'Locked content';
  const lock = envelope(props.lock);
  if (lock === null) ctx.warn({ code: 'invalid-lock', message: 'This locked block has no lock yet; only its public text is shown.', nodeId: node.id });
  else if (ctx.locks) ctx.locks.found = true;
  const prompt = text('prompt');
  const teaser = text('teaser');
  const data: LockData | null = lock && { version: 1, blockId: node.id, basePath: ctx.basePath, lock };
  const inner = [
    tag('p', { class: 'pb-lock-label' }, escapeHtml(label)),
    prompt === undefined ? '' : tag('p', { class: 'pb-lock-prompt' }, multiline(prompt)),
    teaser === undefined ? '' : tag('p', { class: 'pb-lock-teaser' }, multiline(teaser)),
    tag('p', { class: 'pb-lock-note' }, data ? LOCK_NOTE : 'This content cannot be unlocked yet.'),
    data ? `<script type="application/json" class="pb-lock-data">${scriptJson(data)}</script>` : '',
  ].join('');
  return tag('div', { ...common, role: 'group', 'aria-label': label, 'data-nosnippet': '', 'data-pb-lock': data ? '' : undefined }, inner);
}

/** The CSS of locked blocks, under `scope`. The puzzle runtime brings its board's own. */
export function lockCss(scope: string): string {
  return [
    ':where(.pb-locked) { display: flex; flex-direction: column; gap: 0.75rem; }',
    ':where(.pb-lock-label) { font-weight: 700; }',
  ].map((rule) => `${scope} ${rule}`).join('\n');
}
