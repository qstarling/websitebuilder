/**
 * pb-api's projects, configurations and revisions, typed. A project's documents are an append-only history of
 * revisions; a configuration (`main`, `dark-theme`...) names its latest one, its head. Every change names the head
 * it is based on (If-Match), so of two changes from the same head one wins and the other gets 412 head-moved.
 */

import { parseDocument, type SiteDocument } from '@portfolio-blog/document';
import { ApiError, type ApiClient } from './client';

export const MAIN_CONFIGURATION = 'main';

/** pb-api's rule for a configuration's name. */
export const CONFIGURATION_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

interface ListPage<T> {
  items: T[];
  nextCursor?: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  siteId: string | null;
  /** Whether the signed-in account owns it: only its owner deletes it. */
  owner: boolean;
  updatedAt: string;
  configurations: { name: string; revisionId: string; updatedAt: string }[];
}

/** A project in its owner's trash: it can be restored until retention removes it for good at `purgeAt`. */
export interface DeletedProject {
  id: string;
  name: string;
  /** The site it was in; null for the owner's own. */
  siteId: string | null;
  deletedAt: string;
  /** Null when retention never removes it. */
  purgeAt: string | null;
  bytesUsed: number;
}

/** A project as pb-api answers a restore: in no site (`siteId` null) when its owner is no longer in the one it was in. */
interface RestoredProject {
  id: string;
  name: string;
  siteId: string | null;
  owner: boolean;
}

export interface Configuration {
  name: string;
  revisionId: string;
  updatedBy: string;
  updatedAt: string;
}

export type RevisionKind = 'autosave' | 'checkpoint' | 'import' | 'restore';

export interface Revision {
  id: string;
  projectId: string;
  parentId?: string;
  configurationId: string;
  sha256: string;
  size: number;
  schemaVersion: number;
  authorId: string;
  kind: RevisionKind;
  message?: string;
  restoredFrom?: string;
  createdAt: string;
  /** Retention removed this old autosave's document; the entry stays in the history (410 revision-pruned). */
  pruned?: boolean;
}

interface CreatedProject {
  project: { id: string; name: string };
  configuration: string;
  revision: Revision;
}

/** A configuration's document as the account has it, and the revision it is. */
interface RemoteDocument {
  doc: SiteDocument;
  head: string;
}

const projectPath = (id: string) => `/projects/${encodeURIComponent(id)}`;
const configurationPath = (id: string, name: string) => `${projectPath(id)}/configurations/${encodeURIComponent(name)}`;

/** A document as served: the bytes pb-api stored, read the way the editor reads its own saves. */
function readDocument(text: string | null, head: string | null): RemoteDocument {
  const doc = text === null ? null : parseDocument(text);
  if (!doc || !head) throw new ApiError(200, 'unreadable-document', 'The account’s copy of this project could not be read by this editor.', null);
  return { doc, head };
}

/** Every page of a list. */
async function listAll<T>(api: ApiClient, path: string): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  do {
    const query = cursor ? `?limit=200&cursor=${encodeURIComponent(cursor)}` : '?limit=200';
    const page = (await api.get<ListPage<T>>(`${path}${query}`)).data ?? { items: [] };
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

export type RemoteProjects = ReturnType<typeof createRemoteProjects>;

export function createRemoteProjects(api: ApiClient) {
  return {
    /** Every project the account can open: its own and its sites'. */
    listAllProjects: () => listAll<ProjectSummary>(api, '/projects'),

    /** Moves a project to its owner's trash. */
    async deleteProject(id: string): Promise<void> {
      await api.request('DELETE', projectPath(id));
    },

    /** The account's deleted projects, newest first. */
    listDeleted: () => listAll<DeletedProject>(api, '/projects/deleted'),

    async restoreProject(id: string): Promise<RestoredProject> {
      return (await api.request<RestoredProject>('POST', `${projectPath(id)}/restore`, { body: {} })).data!;
    },

    /** Uploads a project; a retry with the same key returns the project the first try made. */
    async createProject(name: string, doc: SiteDocument, idempotencyKey: string): Promise<CreatedProject> {
      const response = await api.request<CreatedProject>('POST', '/projects', { body: { name, document: doc }, idempotencyKey });
      return response.data!;
    },

    async listConfigurations(projectId: string): Promise<Configuration[]> {
      return (await api.get<ListPage<Configuration>>(`${projectPath(projectId)}/configurations`)).data?.items ?? [];
    },

    async createConfiguration(projectId: string, name: string, fromRevision: string): Promise<Configuration> {
      return (await api.request<Configuration>('POST', `${projectPath(projectId)}/configurations`, { body: { name, fromRevision } })).data!;
    },

    async renameConfiguration(projectId: string, name: string, to: string): Promise<Configuration> {
      return (await api.request<Configuration>('PATCH', configurationPath(projectId, name), { body: { name: to } })).data!;
    },

    async deleteConfiguration(projectId: string, name: string): Promise<void> {
      await api.request('DELETE', configurationPath(projectId, name));
    },

    /** The configuration's head document, or null when it is still `known` (304). */
    async getDocument(projectId: string, configuration: string, known?: string): Promise<RemoteDocument | null> {
      const response = await api.get<string>(`${configurationPath(projectId, configuration)}/document`, { text: true, ifNoneMatch: known });
      return response.status === 304 ? null : readDocument(response.data, response.etag);
    },

    /** Appends `doc` to the configuration if its head is still `head`; else 412 head-moved. */
    async push(projectId: string, configuration: string, doc: SiteDocument, head: string, idempotencyKey: string, kind: RevisionKind = 'autosave'): Promise<Revision> {
      const response = await api.request<{ revision: Revision }>('POST', `${configurationPath(projectId, configuration)}/revisions`, {
        body: { document: doc, kind },
        ifMatch: head,
        idempotencyKey,
      });
      return response.data!.revision;
    },

    /** Appends a new revision holding an earlier one's document: history is never rewritten. */
    async restore(projectId: string, configuration: string, revisionId: string, head: string, idempotencyKey: string): Promise<Revision> {
      const response = await api.request<{ revision: Revision }>('POST', `${configurationPath(projectId, configuration)}/restore`, {
        body: { revisionId },
        ifMatch: head,
        idempotencyKey,
      });
      return response.data!.revision;
    },

    /** A page of the project's revisions, newest first; of one configuration when it is named. */
    async listRevisions(projectId: string, options: { configuration?: string; cursor?: string; limit?: number } = {}): Promise<ListPage<Revision>> {
      const query = new URLSearchParams({ limit: String(options.limit ?? 50) });
      if (options.configuration) query.set('configuration', options.configuration);
      if (options.cursor) query.set('cursor', options.cursor);
      return (await api.get<ListPage<Revision>>(`${projectPath(projectId)}/revisions?${query}`)).data ?? { items: [] };
    },

    async getRevisionDocument(projectId: string, revisionId: string): Promise<RemoteDocument> {
      const response = await api.get<string>(`${projectPath(projectId)}/revisions/${encodeURIComponent(revisionId)}/document`, { text: true });
      return readDocument(response.data, response.etag);
    },
  };
}
