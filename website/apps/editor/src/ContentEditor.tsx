/**
 * The editor's Posts and Projects: the sidebar lists, the writing area with a live preview,
 * and the settings panel. Every edit goes through the editor's commit path (validation, undo,
 * saving), which App passes in as `api`.
 */

import { For, Show, createMemo, type JSX } from 'solid-js';
import {
  CONTENT_DEFAULTS,
  getAsset,
  getContent,
  getContentItem,
  isPublished,
  setContentListing,
  updateContentItem,
  type ContentImage,
  type ContentItem,
  type ContentKind,
  type ContentListing,
  type SiteDocument,
} from '@portfolio-blog/document';
import { renderContentItem, renderContentListing, tagIndexRoute, type RenderWarning } from '@portfolio-blog/renderer';
import {
  dateInputValue,
  formatTags,
  insertAtCaret,
  isAbsoluteHttpUrl,
  itemSummary,
  markdownImage,
  parseTags,
  routeForTitle,
  swapAsset,
  withAsset,
  withDate,
} from './content-editing';
import { ChooseImage, CurrentImage } from './image-picking';
import type { ImageChoice } from './ImagePicker';
import { PreviewFrame, isElement } from './PreviewFrame';
import type { AssetState } from './asset-state';

const PREVIEW_OPTIONS = { chrome: 'inert' } as const;

/** What is open in the workspace: one item, or (`id: null`) the collection's listing page. */
export interface ContentSelection {
  kind: ContentKind;
  id: string | null;
}

/** Which part of the document an edit changed, so only that part is validated. */
export type CommitCheck =
  | { node: string }
  | { content: { kind: ContentKind; id: string } }
  | { listing: ContentKind }
  /** Only the theme tokens changed. */
  | { tokens: true };

export interface ContentEditorApi {
  document(): SiteDocument;
  /** Uploads to the asset server, for the image picker. */
  assets: AssetState;
  /** Commits an edit typed into `field`; `null` rejects it with `rejection` shown beside the field. */
  editField(field: string, next: SiteDocument | null, check?: CommitCheck, rejection?: string): boolean;
  commit(next: SiteDocument, check?: CommitCheck): boolean;
  revertIfInvalid(field: string, input: HTMLInputElement | HTMLTextAreaElement, saved: string): void;
  isInvalid(field: string): boolean;
  FieldError(props: { field: string; prefix?: boolean }): JSX.Element;
  /** Says that the edit just applied removed something (`"Timeline fade deleted"`), with an Undo. */
  removed(message: string): void;
}

const NOUN: Record<ContentKind, { one: string; many: string }> = {
  posts: { one: 'post', many: 'posts' },
  projects: { one: 'project', many: 'projects' },
};

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// =============================================================================
// Sidebar
// =============================================================================

export function ContentList(props: {
  kind: ContentKind;
  api: ContentEditorApi;
  selection: ContentSelection | null;
  onSelect(selection: ContentSelection): void;
  onAdd(kind: ContentKind): void;
}) {
  const noun = NOUN[props.kind];
  const items = () => getContent(props.api.document())[props.kind];
  const listing = () => getContent(props.api.document())[props.kind === 'posts' ? 'postsListing' : 'projectsListing'];
  const isActive = (id: string | null) => props.selection?.kind === props.kind && props.selection.id === id;
  return (
    <>
      <div class="panel-heading content-heading">
        <span>{capital(noun.many)}</span>
        <button class="icon-button" aria-label={`Add ${noun.one}`} onClick={() => props.onAdd(props.kind)}>+</button>
      </div>
      <nav class="page-list content-list" aria-label={capital(noun.many)}>
        <button
          class="page-item listing-item"
          classList={{ active: isActive(null) }}
          onClick={() => props.onSelect({ kind: props.kind, id: null })}
        >
          <span>{listing()?.title ?? `All ${noun.many}`}</span>
          <small>{listing() ? `Listing · ${listing()!.route}` : 'No listing page'}</small>
        </button>
        <For each={items()}>
          {(item) => (
            <button
              class="page-item"
              classList={{ active: isActive(item.id), draft: !isPublished(item) }}
              onClick={() => props.onSelect({ kind: props.kind, id: item.id })}
            >
              <span>{item.title || `Untitled ${noun.one}`}</span>
              <small>{itemSummary(item)}</small>
            </button>
          )}
        </For>
      </nav>
    </>
  );
}

// =============================================================================
// Workspace: writing and preview
// =============================================================================

/** Links in the preview would navigate the preview away; they are for reading only here. */
function stopLinks(event: MouseEvent) {
  if (isElement(event.target) && event.target.closest('a')) event.preventDefault();
}

/** Listens for clicks on links in the preview frame's document while it is shown. */
function watchPreviewLinks(doc: Document | null, previous: Document | null): Document | null {
  previous?.removeEventListener('click', stopLinks);
  doc?.addEventListener('click', stopLinks);
  return doc;
}

export function ContentWorkspace(props: {
  api: ContentEditorApi;
  selection: ContentSelection;
  previewWidth: 'desktop' | 'tablet' | 'mobile';
  toolbar: JSX.Element;
}) {
  const item = createMemo(() =>
    props.selection.id === null ? undefined : getContentItem(props.api.document(), props.selection.kind, props.selection.id),
  );
  // Rendered as for the published site: the preview frame is its viewport, so its breakpoints are media queries. The
  // site header and footer show inert, as on the page canvas.
  const rendered = createMemo(() =>
    props.selection.id === null
      ? renderContentListing(props.api.document(), props.selection.kind, PREVIEW_OPTIONS)
      : renderContentItem(props.api.document(), props.selection.kind, props.selection.id, PREVIEW_OPTIONS),
  );
  let previewDoc: Document | null = null;
  let textarea: HTMLTextAreaElement | undefined;
  /**
   * The selection in the text when the image picker opened, with the text it was in, and the caret after an image it
   * inserted.
   */
  let selection = { start: 0, end: 0, body: '' };
  let insertedAt: number | null = null;
  const bodyField = () => `content:${props.selection.kind}:${props.selection.id}:body`;
  // The body's images without alt text are listed under it, so the preview's own list leaves them out.
  const isBodyAlt = (warning: RenderWarning) => warning.code === 'missing-alt' && warning.body === true;
  const otherWarnings = () => rendered().warnings.filter((warning) => !isBodyAlt(warning));
  const altNotes = () => {
    const named = `"${item()?.title}": `;
    return rendered().warnings.filter(isBodyAlt).map(({ message }) => (message.startsWith(named) ? message.slice(named.length) : message));
  };

  function editBody(value: string) {
    const current = item();
    if (!current) return;
    const { kind } = props.selection;
    props.api.editField(bodyField(), updateContentItem(props.api.document(), kind, current.id, { body: value }), {
      content: { kind, id: current.id },
    });
  }

  /** Puts the chosen image where the caret was, as `![alt](asset:id)`: the asset and the text in one Undo step. */
  function insertImage(choice: ImageChoice) {
    const current = item();
    if (!current) return;
    // The text can change while the picker loads, or by Undo while it is open: then the saved offsets are not about
    // this text, and the image goes where the caret is now.
    const at = current.body === selection.body ? selection : caretIn(current.body);
    const { text, caret } = insertAtCaret(current.body, at.start, at.end, markdownImage(choice.alt, choice.asset.id));
    const next = updateContentItem(withAsset(props.api.document(), choice.asset), props.selection.kind, current.id, { body: text });
    if (props.api.commit(next)) insertedAt = caret;
  }

  /** The selection in the text area, or the end of `body` when there is none. */
  function caretIn(body: string): { start: number; end: number } {
    return { start: textarea?.selectionStart ?? body.length, end: textarea?.selectionEnd ?? body.length };
  }

  /** After an insert, the text gets focus with the caret after the image; otherwise focus goes back to the button. */
  function focusAfterInsert(): HTMLElement | undefined {
    if (insertedAt === null || !textarea) return undefined;
    textarea.setSelectionRange(insertedAt, insertedAt);
    insertedAt = null;
    return textarea;
  }

  return (
    <section class="workspace">
      <div class="canvas-toolbar">{props.toolbar}</div>
      <div class="content-stage" classList={{ 'listing-only': props.selection.id === null }}>
        <Show when={item()}>
          {(current) => (
            <div class="writing-pane">
              <div class="writing-tools">
                <label for="content-body">Text <small>Markdown: # heading, **bold**, *italic*, [link](https://…), - list, &gt; quote</small></label>
                <ChooseImage
                  label="Insert image…"
                  name="insert-image"
                  title="Insert image"
                  action="Insert"
                  alt="body"
                  document={props.api.document}
                  assets={props.api.assets}
                  onOpen={() => {
                    selection = { ...caretIn(current().body), body: current().body };
                    insertedAt = null;
                  }}
                  onPick={insertImage}
                  returnFocus={focusAfterInsert}
                />
              </div>
              <textarea
                id="content-body"
                name="body"
                ref={textarea}
                spellcheck
                value={current().body}
                placeholder={`Write your ${NOUN[props.selection.kind].one} here…`}
                onInput={(event) => editBody(event.currentTarget.value)}
              />
              <Show when={altNotes().length > 0}>
                <ul class="alt-notes" aria-label="Images without alt text" data-testid="body-alt-notes">
                  <For each={altNotes()}>{(note) => <li>{note}</li>}</For>
                </ul>
              </Show>
            </div>
          )}
        </Show>
        <div class="canvas-stage preview-pane">
          <article
            class="page-preview content-preview"
            classList={{ tablet: props.previewWidth === 'tablet', mobile: props.previewWidth === 'mobile' }}
          >
            <PreviewFrame
              title={props.selection.id === null ? 'Listing page preview' : `${capital(NOUN[props.selection.kind].one)} preview`}
              html={rendered().html}
              css={rendered().css}
              hidden={rendered().html === ''}
              onDocument={(doc) => { previewDoc = watchPreviewLinks(doc, previewDoc); }}
            />
            <Show when={rendered().html === ''}>
              <div class="empty-copy">
                {props.selection.id === null
                  ? `There is no listing page for ${NOUN[props.selection.kind].many}. Turn it on in the panel on the right.`
                  : 'This item no longer exists.'}
              </div>
            </Show>
          </article>
          <Show when={otherWarnings().length > 0}>
            <ul class="preview-warnings" data-testid="content-warnings">
              <For each={otherWarnings()}>{(warning) => <li>{warning.message}</li>}</For>
            </ul>
          </Show>
        </div>
      </div>
    </section>
  );
}

// =============================================================================
// Properties panel
// =============================================================================

export function ContentProperties(props: {
  api: ContentEditorApi;
  selection: ContentSelection;
  onDelete(selection: ContentSelection): void;
}) {
  return (
    <Show when={props.selection.id !== null} fallback={<ListingProperties api={props.api} kind={props.selection.kind} />}>
      <ItemProperties api={props.api} kind={props.selection.kind} id={props.selection.id!} onDelete={() => props.onDelete(props.selection)} />
    </Show>
  );
}

function ItemProperties(props: { api: ContentEditorApi; kind: ContentKind; id: string; onDelete(): void }) {
  const { api } = props;
  const FieldError = (p: { field: string }) => api.FieldError(p);
  const noun = () => NOUN[props.kind].one;
  const item = createMemo(() => getContentItem(api.document(), props.kind, props.id));
  const field = (name: string) => `content:${props.kind}:${props.id}:${name}`;
  const check = (): CommitCheck => ({ content: { kind: props.kind, id: props.id } });

  /** Commits a patch to this item from the field `name`, or rejects it with `rejection`. */
  function edit(name: string, patch: Partial<Omit<ContentItem, 'id'>> | null, rejection?: string): boolean {
    const next = patch === null ? null : updateContentItem(api.document(), props.kind, props.id, patch);
    return api.editField(field(name), next, check(), rejection);
  }

  function editTitle(title: string) {
    const current = item();
    if (!current) return;
    edit('title', { title, route: routeForTitle(api.document(), props.kind, current, title) });
  }

  function editRoute(route: string) {
    edit('route', route.startsWith('/') ? { route } : null, 'Not saved: a route starts with "/", like /blog/my-post.');
  }

  function setPublished(published: boolean) {
    const current = item();
    if (!current) return;
    // Published today (keeping a date set earlier), or back to a draft.
    const publishedAt = published ? (isPublished(current) ? current.publishedAt : new Date().toISOString()) : null;
    api.commit(updateContentItem(api.document(), props.kind, props.id, { publishedAt }), check());
  }

  function editDate(date: string) {
    const publishedAt = withDate(item()?.publishedAt, date);
    edit('date', publishedAt === null ? null : { publishedAt }, 'Not saved: pick a date.');
  }

  const cover = () => item()?.coverImage;
  const coverAsset = () => {
    const id = cover()?.assetId;
    return id === undefined ? undefined : getAsset(api.document(), id);
  };
  const coverAltMissing = () => {
    const current = cover();
    return current !== undefined && current.decorative !== true && current.alt.trim() === '';
  };

  /** Sets the cover (or with `undefined` removes it), adding `asset` and removing the old cover's if nothing else uses it. */
  function setCover(next: ContentImage | undefined, asset?: ImageChoice['asset']) {
    const updated = updateContentItem(api.document(), props.kind, props.id, { coverImage: next });
    api.commit(swapAsset(updated, asset, cover()?.assetId), check());
  }

  /** The cover at an address typed in, keeping its alt text; an empty address removes an address's cover. */
  function editCoverUrl(url: string) {
    const trimmed = url.trim();
    const current = cover();
    if (trimmed === '') {
      // Clearing the address removes an address's cover; a chosen image stays.
      const next = current?.url === undefined ? api.document() : updateContentItem(api.document(), props.kind, props.id, { coverImage: undefined });
      api.editField(field('cover'), next, check());
      return;
    }
    if (!isAbsoluteHttpUrl(trimmed)) {
      edit('cover', null, 'Not saved: use a full address starting with https://, or choose an image.');
      return;
    }
    const { assetId: _assetId, url: _url, ...rest } = current ?? { alt: '' };
    const next = updateContentItem(api.document(), props.kind, props.id, { coverImage: { ...rest, url: trimmed } });
    api.editField(field('cover'), swapAsset(next, undefined, current?.assetId), check());
  }

  /** Changes the cover's alt text or whether it is decorative. */
  function editCoverText(patch: { alt?: string; decorative?: boolean }) {
    const current = cover();
    if (!current) return;
    const next = { ...current, ...patch };
    if (next.decorative !== true) delete next.decorative;
    edit('cover', { coverImage: next });
  }

  return (
    <Show when={item()} fallback={<p class="empty-copy">This {noun()} no longer exists.</p>}>
      {(current) => (
        <>
          <div class="selected-summary">
            <span class="selected-icon">{props.kind === 'posts' ? '¶' : '◇'}</span>
            <div><strong>{noun()}</strong><small>{isPublished(current()) ? 'Published' : 'Draft, not published'}</small></div>
          </div>
          <div class="property-section">
            <label>Title
              <input
                name="title"
                value={current().title}
                aria-invalid={api.isInvalid(field('title'))}
                onInput={(event) => editTitle(event.currentTarget.value)}
                onChange={(event) => api.revertIfInvalid(field('title'), event.currentTarget, current().title)}
              />
              <FieldError field={field('title')} />
            </label>
            <label>Route
              <input
                name="route"
                value={current().route}
                aria-invalid={api.isInvalid(field('route'))}
                onInput={(event) => editRoute(event.currentTarget.value)}
                onChange={(event) => api.revertIfInvalid(field('route'), event.currentTarget, current().route)}
              />
              <FieldError field={field('route')} />
            </label>
            <label>Excerpt
              <textarea
                name="excerpt"
                rows="3"
                value={current().excerpt ?? ''}
                placeholder="A sentence or two for listings and search results"
                onInput={(event) => edit('excerpt', { excerpt: event.currentTarget.value === '' ? null : event.currentTarget.value })}
              />
              <FieldError field={field('excerpt')} />
            </label>
            <label>Tags
              {/* Committed on change, not per keystroke, so a comma being typed is not tidied away. */}
              <input
                name="tags"
                value={formatTags(current().tags)}
                placeholder="design, process"
                onChange={(event) => {
                  const tags = parseTags(event.currentTarget.value);
                  edit('tags', { tags });
                  event.currentTarget.value = formatTags(tags);
                }}
              />
              <FieldError field={field('tags')} />
            </label>
          </div>
          <div class="property-section">
            <h3>Publishing</h3>
            <label class="checkbox">
              <input type="checkbox" name="published" checked={isPublished(current())} onChange={(event) => setPublished(event.currentTarget.checked)} />
              Published
            </label>
            <Show when={isPublished(current())} fallback={<p class="layout-note">Drafts stay in the document but are left out of the published site.</p>}>
              <label>Date
                <input
                  type="date"
                  name="date"
                  value={dateInputValue(current().publishedAt)}
                  aria-invalid={api.isInvalid(field('date'))}
                  onChange={(event) => editDate(event.currentTarget.value)}
                />
                <FieldError field={field('date')} />
              </label>
            </Show>
          </div>
          <div class="property-section image-section">
            <h3>Cover image</h3>
            <Show when={coverAsset()}>{(asset) => <CurrentImage asset={asset()} />}</Show>
            <ChooseImage
              label="Choose image…"
              name="cover-choose"
              title="Cover image"
              action="Use image"
              alt="cover"
              document={api.document}
              assets={api.assets}
              current={cover()?.assetId}
              currentAlt={cover()}
              onPick={(choice) => setCover({ assetId: choice.asset.id, alt: choice.alt, ...(choice.decorative ? { decorative: true } : {}) }, choice.asset)}
            />{' '}
            <Show when={cover()}>
              <button type="button" class="button small ghost" name="cover-remove" onClick={() => setCover(undefined)}>Remove cover</button>
            </Show>
            <label>Or use an address
              <input
                name="cover-url"
                value={cover()?.url ?? ''}
                placeholder="https://…"
                aria-invalid={api.isInvalid(field('cover'))}
                onInput={(event) => editCoverUrl(event.currentTarget.value)}
                onChange={(event) => api.revertIfInvalid(field('cover'), event.currentTarget, cover()?.url ?? '')}
              />
            </label>
            <label>Alt text
              <input
                name="cover-alt"
                value={cover()?.alt ?? ''}
                disabled={!cover() || cover()?.decorative === true}
                placeholder="What the image shows"
                onInput={(event) => editCoverText({ alt: event.currentTarget.value })}
              />
            </label>
            <label class="checkbox">
              <input
                type="checkbox"
                name="cover-decorative"
                checked={cover()?.decorative === true}
                disabled={!cover()}
                onChange={(event) => editCoverText({ decorative: event.currentTarget.checked })}
              />
              Decorative image (screen readers skip it)
            </label>
            <Show when={coverAltMissing()}>
              <p class="layout-note" role="note">This cover has no alt text: describe it, or mark it decorative.</p>
            </Show>
            <FieldError field={field('cover')} />
          </div>
          <button class="button danger" onClick={() => props.onDelete()}>Delete {noun()}</button>
        </>
      )}
    </Show>
  );
}

function ListingProperties(props: { api: ContentEditorApi; kind: ContentKind }) {
  const { api } = props;
  const FieldError = (p: { field: string }) => api.FieldError(p);
  const noun = NOUN[props.kind];
  const listing = createMemo(() => getContent(api.document())[props.kind === 'posts' ? 'postsListing' : 'projectsListing']);
  const field = (name: string) => `listing:${props.kind}:${name}`;

  function edit(name: string, patch: Partial<ContentListing> | null, rejection?: string) {
    const current = listing();
    if (!current) return;
    const next = patch === null ? null : setContentListing(api.document(), props.kind, { ...current, ...patch });
    api.editField(field(name), next, { listing: props.kind }, rejection);
  }

  return (
    <>
      <div class="selected-summary">
        <span class="selected-icon">≡</span>
        <div><strong>{capital(noun.many)} listing</strong><small>Every published {noun.one}, newest first</small></div>
      </div>
      <div class="property-section">
        <label class="checkbox">
          <input
            type="checkbox"
            name="listing-enabled"
            checked={listing() !== undefined}
            onChange={(event) => api.commit(
              setContentListing(api.document(), props.kind, event.currentTarget.checked ? CONTENT_DEFAULTS[props.kind].listing : undefined),
              { listing: props.kind },
            )}
          />
          Publish a listing page
        </label>
        <Show when={listing()}>
          {(current) => (
            <>
              <label>Title
                <input name="listing-title" value={current().title} onInput={(event) => edit('title', { title: event.currentTarget.value })} />
                <FieldError field={field('title')} />
              </label>
              <label>Route
                <input
                  name="listing-route"
                  value={current().route}
                  aria-invalid={api.isInvalid(field('route'))}
                  onInput={(event) => edit('route', event.currentTarget.value.startsWith('/') ? { route: event.currentTarget.value } : null,
                    'Not saved: a route starts with "/", like /blog.')}
                  onChange={(event) => api.revertIfInvalid(field('route'), event.currentTarget, current().route)}
                />
                <FieldError field={field('route')} />
              </label>
              <label>Description
                <textarea
                  name="listing-description"
                  rows="3"
                  value={current().description ?? ''}
                  onInput={(event) => edit('description', { description: event.currentTarget.value === '' ? undefined : event.currentTarget.value })}
                />
              </label>
              <p class="layout-note">Changing this route does not move existing {noun.many}; each keeps its own route.</p>
              <p class="layout-note" data-testid="tag-pages-note">
                Each tag on a published {noun.one} gets its own page, listed at {tagIndexRoute(current().route)}.
              </p>
            </>
          )}
        </Show>
      </div>
    </>
  );
}
