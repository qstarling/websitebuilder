import { createEmptyDocument, serializeDocument, type SiteDocument, type ValidationIssue } from '@portfolio-blog/document';
import { describe, expect, it, vi } from 'vitest';
import { createImportState, importProblem, importedProjectName } from './import-export';
import { makeBlankDocument, makeStarterDocument } from './starter-documents';

describe('importProblem', () => {
  it('says why pasted text is not a document', () => {
    expect(importProblem('{nope')).toBe('this is not valid JSON.');
    expect(importProblem('{}')).toMatch(/^schemaVersion must be \d+\. \(\d+ more problems\)$/);
  });
});

describe('importedProjectName', () => {
  it('names the project after its home page', () => {
    expect(importedProjectName(makeStarterDocument())).toBe('Home (imported)');
    expect(importedProjectName(createEmptyDocument())).toBe('Imported project');
  });
});

describe('createImportState', () => {
  function setup(current: SiteDocument) {
    const deps = {
      document: () => current,
      tryCommit: vi.fn((_next: SiteDocument): ValidationIssue[] => []),
      replaced: vi.fn(),
      createProject: vi.fn(() => true),
      projectError: () => null,
      setStatus: vi.fn(),
    };
    const state = createImportState(deps);
    state.open();
    return { deps, state };
  }
  const pasted = serializeDocument(makeStarterDocument())!;

  it('replaces a blank document at once, then closes and forgets the text', () => {
    const { deps, state } = setup(makeBlankDocument());
    state.setJson(pasted);
    state.importDocument();
    expect(deps.tryCommit).toHaveBeenCalledTimes(1);
    expect(deps.replaced).toHaveBeenCalledTimes(1);
    expect(state.isOpen()).toBe(false);
    expect(state.json()).toBe('');
  });

  it('asks before replacing a document with content, and typing cancels the question', () => {
    const { deps, state } = setup(makeStarterDocument());
    state.setJson(pasted);
    state.importDocument();
    expect(state.confirming()).toBe(true);
    expect(deps.tryCommit).not.toHaveBeenCalled();
    state.setJson(`${pasted} `);
    expect(state.confirming()).toBe(false);
    state.importDocument();
    state.importDocument();
    expect(deps.replaced).toHaveBeenCalledTimes(1);
  });

  it('says why nothing was imported, and keeps the dialog open', () => {
    const { deps, state } = setup(makeBlankDocument());
    state.setJson('not json');
    state.importDocument();
    expect(state.error()).toBe('Nothing was imported: this is not valid JSON.');
    expect(deps.setStatus).toHaveBeenCalledWith('Import failed');
    expect(state.isOpen()).toBe(true);

    deps.tryCommit.mockReturnValueOnce([{ path: '/pages', message: 'is wrong' }]);
    state.setJson(pasted);
    state.importDocument();
    expect(state.error()).toBe('Nothing was imported: pages is wrong.');
  });

  it('imports as a new project without touching the open one', () => {
    const { deps, state } = setup(makeStarterDocument());
    state.setJson(pasted);
    state.importAsProject();
    expect(deps.createProject).toHaveBeenCalledWith('Home (imported)', expect.objectContaining({ pages: expect.any(Object) }));
    expect(deps.tryCommit).not.toHaveBeenCalled();
    expect(state.isOpen()).toBe(false);

    deps.createProject.mockReturnValueOnce(false);
    state.open();
    state.setJson(pasted);
    state.importAsProject();
    expect(state.error()).toBe('Nothing was imported: it could not be saved.');
  });
});
