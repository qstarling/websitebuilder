/**
 * Images in the editor: the asset server's address and upload token, an upload in progress, and
 * putting an uploaded image into the selected image element. The panel is `AssetPanel.tsx`; the
 * document edits themselves are in `assets.ts`.
 */

import { createSignal, type Accessor } from 'solid-js';
import type { AccountHosting } from './account-hosting';
import type { Node, SiteDocument, ValidationIssue } from '@portfolio-blog/document';
import { DEFAULT_ASSET_SERVER, clearImage, placeAsset, uploadImage, type AssetServerSettings } from './assets.js';
import { describeIssues } from './editor-state';
import type { StorageLike } from './projects';

/** The asset pipeline's address and upload token, shared by every project. */
const ASSET_SERVER_KEY = 'portfolio-builder-asset-server';

export interface AssetDeps {
  storage: StorageLike;
  document: Accessor<SiteDocument>;
  selectedNode: Accessor<Node | null>;
  /** Applies an edit; returns why it was refused, or an empty list. */
  tryCommit(next: SiteDocument): ValidationIssue[];
  setStatus(status: string): void;
  /** The signed-in account, whose upload tokens and asset server replace the settings below. */
  account?: Accessor<AccountHosting | null>;
}

export type AssetState = ReturnType<typeof createAssetState>;

export function createAssetState(deps: AssetDeps) {
  const { storage } = deps;
  const readAssetServer = (): AssetServerSettings => {
    try {
      const saved: unknown = JSON.parse(storage.getItem(ASSET_SERVER_KEY) ?? 'null');
      if (saved && typeof saved === 'object') {
        const { url, token } = saved as Record<string, unknown>;
        return { url: typeof url === 'string' ? url : DEFAULT_ASSET_SERVER, token: typeof token === 'string' ? token : '' };
      }
    } catch {
      // Unreadable settings mean the defaults.
    }
    return { url: DEFAULT_ASSET_SERVER, token: '' };
  };
  const [server, setServer] = createSignal(readAssetServer());
  const [uploading, setUploading] = createSignal(false);
  /** The account's upload token, kept in memory (never stored) until a minute before it expires. */
  let upload: { from: AccountHosting; target: AssetServerSettings; expires: number } | null = null;

  /** Where uploads go: the account's asset server with an upload token when signed in, else the settings. */
  async function uploadTarget(): Promise<AssetServerSettings> {
    const account = deps.account?.();
    if (!account) return server();
    if (upload?.from !== account || upload.expires - Date.now() < 60_000) {
      const issued = await account.uploadToken();
      upload = { from: account, target: { url: issued.assetsUrl, token: issued.token }, expires: Date.parse(issued.expiresAt) };
    }
    return upload.target;
  }
  /** Sends an upload to uploadTarget(); not getting an upload token is a failed upload too. */
  function uploadVia<T>(send: (target: AssetServerSettings) => Promise<T>): Promise<T | { ok: false; message: string }> {
    return uploadTarget().then(send, (error: unknown) => ({
      ok: false as const,
      message: `No upload token from your account: ${error instanceof Error ? error.message : String(error)}`,
    }));
  }
  const [uploadError, setUploadError] = createSignal<string | null>(null);

  function changeServer(patch: Partial<AssetServerSettings>) {
    const next = { ...server(), ...patch };
    setServer(next);
    try {
      storage.setItem(ASSET_SERVER_KEY, JSON.stringify(next));
    } catch {
      // A full storage only means the address is asked for again next time.
    }
  }

  /** Sends `file` to the asset pipeline and shows the result in the selected image element. */
  async function uploadToSelected(file: File) {
    const node = deps.selectedNode();
    if (!node || node.type !== 'image' || uploading()) return;
    setUploadError(null);
    setUploading(true);
    deps.setStatus(`Optimizing ${file.name}…`);
    try {
      const result = await uploadVia((target) => uploadImage(target, file, file.name));
      if (!result.ok) {
        setUploadError(result.message);
        deps.setStatus('Image not uploaded');
        return;
      }
      if (!deps.document().nodes[node.id]) {
        deps.setStatus('Image uploaded, but its element was deleted meanwhile');
        return;
      }
      const issues = deps.tryCommit(placeAsset(deps.document(), node.id, result.asset));
      if (issues.length > 0) setUploadError(`The image could not be added to the document: ${describeIssues(issues)}.`);
    } finally {
      setUploading(false);
    }
  }

  /** Shows an image uploaded earlier in the selected element. */
  function useAsset(id: string) {
    const node = deps.selectedNode();
    const asset = deps.document().assets[id];
    if (!node || !asset) return;
    setUploadError(null);
    deps.tryCommit(placeAsset(deps.document(), node.id, asset));
  }

  function removeImage() {
    const node = deps.selectedNode();
    if (!node) return;
    setUploadError(null);
    deps.tryCommit(clearImage(deps.document(), node.id));
  }

  return {
    server, changeServer, uploadTarget, uploadVia, uploading, uploadError, uploadToSelected, useAsset, removeImage,
    /** Whether uploads go to the signed-in account's asset server. */
    viaAccount: () => !!deps.account?.(),
  };
}
