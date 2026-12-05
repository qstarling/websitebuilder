/**
 * Exporting the open document as JSON, and importing one pasted into the Import dialog
 * (`ImportDialog.tsx`), either in place of the open document or as a project of its own.
 */

import { createSignal, type Accessor } from 'solid-js';
import { getDocumentErrors, parseDocument, serializeDocument, type SiteDocument, type ValidationIssue } from '@portfolio-blog/document';
import { describeIssues, hasContent } from './editor-state';
import { slugify } from './projects';

/** Hands `blob` to the browser as a download. */
export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  // Revoking right after click() can cancel the download in some browsers; give it time to start.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Downloads `doc` as `<project name>.json`. */
export function exportDocument(doc: SiteDocument, projectName: string) {
  const json = serializeDocument(doc);
  if (json) downloadBlob(new Blob([json], { type: 'application/json' }), `${slugify(projectName)}.json`);
}

/** Why pasted text is not an importable document, in a sentence. */
export function importProblem(json: string): string {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return 'this is not valid JSON.';
  }
  const issues = getDocumentErrors(raw);
  return issues.length > 0 ? describeIssues(issues) : 'this is not a valid portfolio document.';
}

/** The name a document imported as a project gets: its home page's title, marked as imported. */
export function importedProjectName(doc: SiteDocument): string {
  const pages = Object.values(doc.pages);
  const home = pages.find((page) => page.route === '/') ?? pages[0];
  return home?.title ? `${home.title} (imported)` : 'Imported project';
}

export interface ImportDeps {
  document: Accessor<SiteDocument>;
  tryCommit(next: SiteDocument): ValidationIssue[];
  /** Called after the pasted document replaced the open one. */
  replaced(doc: SiteDocument): void;
  /** Saves `doc` as a new project and opens it; false when it could not be, with `projectError` saying why. */
  createProject(name: string, doc: SiteDocument): boolean;
  projectError(): string | null;
  setStatus(status: string): void;
}

export type ImportState = ReturnType<typeof createImportState>;

export function createImportState(deps: ImportDeps) {
  const [isOpen, setOpen] = createSignal(false);
  const [json, setJsonText] = createSignal('');
  /** Set after a first Import press when it would replace a document with content: the next press replaces it. */
  const [confirming, setConfirming] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  function close() {
    setOpen(false);
    setConfirming(false);
    setError(null);
  }

  function finish() {
    setJsonText('');
    close();
  }

  /** The pasted document, or null after saying why it cannot be imported. */
  function parsed(): SiteDocument | null {
    const doc = parseDocument(json());
    if (doc) return doc;
    setConfirming(false);
    setError(`Nothing was imported: ${importProblem(json())}`);
    deps.setStatus('Import failed');
    return null;
  }

  return {
    isOpen,
    open: () => setOpen(true),
    close,
    json,
    setJson(text: string) {
      setJsonText(text);
      setConfirming(false);
      setError(null);
    },
    confirming,
    error,

    /** Imports the pasted document. Replacing one with content takes a second, confirming press. */
    importDocument() {
      const doc = parsed();
      if (!doc) return;
      if (hasContent(deps.document()) && !confirming()) {
        setError(null);
        setConfirming(true);
        return;
      }
      const issues = deps.tryCommit(doc);
      if (issues.length > 0) {
        setConfirming(false);
        setError(`Nothing was imported: ${describeIssues(issues)}`);
        return;
      }
      deps.replaced(doc);
      finish();
    },

    /** Imports the pasted document as a project of its own, leaving the open one as it is. */
    importAsProject() {
      const doc = parsed();
      if (!doc) return;
      if (!deps.createProject(importedProjectName(doc), doc)) {
        setError(`Nothing was imported: ${deps.projectError() ?? 'it could not be saved.'}`);
        return;
      }
      finish();
    },
  };
}
