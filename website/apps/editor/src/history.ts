/**
 * The open document and its undo history: every edit is validated, recorded for undo and saved
 * through `createDocumentHistory`. The pure parts (`record`, `undo`, `redo`, `validateEdit`) are
 * tested without a browser.
 */

import { createSignal } from 'solid-js';
import {
  createAndValidateDocument,
  getContentItem,
  getContentItemErrors,
  getContentListingErrors,
  getDocumentErrors,
  getNodeErrors,
  getTokenErrors,
  type SiteDocument,
  type ValidationIssue,
} from '@portfolio-blog/document';
import type { CommitCheck } from './ContentEditor';
import { describeIssues } from './editor-state';

// =============================================================================
// Undo history
// =============================================================================

/** Documents before (`past`, oldest first) and after (`future`, next first) the current one. */
export interface History<T> {
  past: T[];
  future: T[];
  /** What the newest `past` entry was recorded for, so a run of keystrokes in one field is one step. */
  lastGroup: string | null;
  lastAt: number;
}

const HISTORY_LIMIT = 100;
/** Edits to the same field closer together than this are undone together. */
export const GROUP_WINDOW_MS = 1000;

export function emptyHistory<T>(): History<T> {
  return { past: [], future: [], lastGroup: null, lastAt: 0 };
}

/**
 * Records that `previous` was replaced by a new value. An edit with the same `group` as the last
 * one, within the window, extends that step instead of adding one. Any new edit clears redo.
 */
export function record<T>(
  history: History<T>,
  previous: T,
  options: { group?: string; now?: number; limit?: number } = {},
): History<T> {
  const now = options.now ?? Date.now();
  const group = options.group ?? null;
  const extendsLast = group !== null && group === history.lastGroup && now - history.lastAt < GROUP_WINDOW_MS && history.past.length > 0;
  const past = extendsLast ? history.past : [...history.past, previous].slice(-(options.limit ?? HISTORY_LIMIT));
  return { past, future: [], lastGroup: group, lastAt: now };
}

/** Steps back: the value to show and the new history, or null when there is nothing to undo. */
export function undo<T>(history: History<T>, current: T): { value: T; history: History<T> } | null {
  const value = history.past[history.past.length - 1];
  if (value === undefined) return null;
  return {
    value,
    history: { past: history.past.slice(0, -1), future: [current, ...history.future], lastGroup: null, lastAt: 0 },
  };
}

/** Steps forward again after an undo, or null when there is nothing to redo. */
export function redo<T>(history: History<T>, current: T): { value: T; history: History<T> } | null {
  const value = history.future[0];
  if (value === undefined) return null;
  return {
    value,
    history: { past: [...history.past, current], future: history.future.slice(1), lastGroup: null, lastAt: 0 },
  };
}

// =============================================================================
// Validating an edit
// =============================================================================

/**
 * Whether `next` may replace the current (already valid) document: the document to store, or why
 * not. With a `check`, the edit changed only that node, post, project, listing or the theme tokens,
 * so only that part is validated: typing into a field does not re-check the whole document each
 * keystroke. A rejection always carries at least one issue, so it never reads as success.
 */
export function validateEdit(
  next: SiteDocument,
  check?: CommitCheck,
): { ok: true; document: SiteDocument } | { ok: false; issues: ValidationIssue[] } {
  let issues: ValidationIssue[];
  if (check === undefined) {
    const valid = createAndValidateDocument(next);
    if (valid) return { ok: true, document: valid };
    issues = getDocumentErrors(next);
    if (issues.length === 0) issues = [{ path: '', message: 'is not a valid document' }];
  } else if ('node' in check) {
    issues = getNodeErrors(next.nodes[check.node], check.node);
  } else if ('tokens' in check) {
    issues = getTokenErrors(next.tokens).map((issue) => ({ ...issue, path: `/tokens${issue.path}` }));
  } else if ('content' in check) {
    const item = getContentItem(next, check.content.kind, check.content.id);
    issues = item ? getContentItemErrors(item) : [{ path: '', message: 'that item no longer exists' }];
  } else {
    const listing = next.content?.[check.listing === 'posts' ? 'postsListing' : 'projectsListing'];
    issues = listing === undefined ? [] : getContentListingErrors(listing);
  }
  return issues.length === 0 ? { ok: true, document: next } : { ok: false, issues };
}

// =============================================================================
// The open document
// =============================================================================

export interface CommitOptions {
  /** Edits sharing a group (keystrokes in one field) are undone as one step. */
  group?: string;
  check?: CommitCheck;
}

export interface DocumentHistoryDeps {
  initial: SiteDocument;
  setStatus(status: string): void;
  /** Called after every change to the document, to schedule a save. */
  changed(): void;
  /** While true (a drag in progress), undo and redo wait. */
  busy(): boolean;
  /** Called when a document from elsewhere (the undo history, another tab) is shown, to keep the selection valid. */
  shown(doc: SiteDocument): void;
}

export function createDocumentHistory(deps: DocumentHistoryDeps) {
  const [document, setDocument] = createSignal<SiteDocument>(deps.initial);
  const [history, setHistory] = createSignal<History<SiteDocument>>(emptyHistory());

  /** Shows `doc` in place of the open document, keeping the active page and selection where they still exist. */
  function show(doc: SiteDocument) {
    setDocument(doc);
    deps.shown(doc);
  }

  /**
   * Validates and applies `next`, records the previous document for undo, and schedules a save.
   * Returns why `next` was rejected (changing nothing), or an empty list when it was applied.
   */
  function tryCommit(next: SiteDocument, options: CommitOptions = {}): ValidationIssue[] {
    const result = validateEdit(next, options.check);
    if (!result.ok) {
      deps.setStatus(`Change not saved: ${describeIssues(result.issues)}`);
      return result.issues;
    }
    setHistory(record(history(), document(), { group: options.group }));
    setDocument(result.document);
    deps.setStatus('Saving…');
    deps.changed();
    return [];
  }

  function step(direction: typeof undo) {
    if (deps.busy()) return;
    const taken = direction(history(), document());
    if (!taken) return;
    setHistory(taken.history);
    show(taken.value);
    deps.setStatus('Saving…');
    deps.changed();
  }

  return {
    document,
    history,
    tryCommit,
    /** `tryCommit`, for callers that only need to know whether it was applied. */
    commit: (next: SiteDocument, options?: CommitOptions) => tryCommit(next, options).length === 0,
    undo: () => step(undo),
    redo: () => step(redo),
    /** Shows what another tab saved; the version it replaces stays one Undo away. Saving is the caller's. */
    replace(doc: SiteDocument) {
      setHistory(record(history(), document()));
      show(doc);
    },
    /** Opens `doc` with a clean slate: no undo history. */
    reset(doc: SiteDocument) {
      setDocument(doc);
      setHistory(emptyHistory<SiteDocument>());
    },
  };
}
