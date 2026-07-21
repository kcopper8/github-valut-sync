import * as git from "isomorphic-git";
import { Errors } from "isomorphic-git";
import { requestUrl, DataAdapter } from "obsidian";
import { createFsAdapter } from "./fs-adapter";
import {
  GIT_AUTHOR_NAME,
  GIT_AUTHOR_EMAIL,
  DEFAULT_BRANCH,
} from "../constants";
import { ConflictFile, SyncResult } from "../types";

// Custom HTTP client that uses Obsidian's requestUrl (mobile-safe, bypasses CORS)
const gitHttp = {
  async request({ url, method, headers, body }: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: AsyncIterableIterator<Uint8Array>;
  }) {
    let bodyBuffer: ArrayBuffer | undefined;
    if (body) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of body) chunks.push(chunk);
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.length; }
      bodyBuffer = merged.buffer;
    }

    const response = await requestUrl({
      url,
      method,
      headers,
      body: bodyBuffer,
      throw: false,
    });

    const arrayBuffer = response.arrayBuffer;
    async function* responseBody() {
      yield new Uint8Array(arrayBuffer);
    }

    return {
      url,
      method,
      statusCode: response.status,
      statusMessage: "OK",
      body: responseBody(),
      headers: response.headers as Record<string, string>,
    };
  },
};

export class GitSync {
  private fs: ReturnType<typeof createFsAdapter>;
  private dir: string;
  private token: string;
  private username: string;
  private remoteUrl: string;
  /** Set while a conflicted merge is waiting for the user's per-file resolutions */
  private pendingMerge: {
    theirs: string;
    expected: number;
    resolutions: Map<string, string>;
  } | null = null;

  constructor(
    adapter: DataAdapter,
    vaultPath: string,
    token: string,
    username: string,
    repoName: string
  ) {
    this.fs = createFsAdapter(adapter, vaultPath);
    this.dir = vaultPath;
    this.token = token;
    this.username = username;
    this.remoteUrl = `https://github.com/${username}/${repoName}.git`;
  }

  /** Base options shared by ALL git operations (local and network) */
  private gitOpts() {
    return {
      fs: this.fs,
      http: gitHttp,
      dir: this.dir,
      author: { name: GIT_AUTHOR_NAME, email: GIT_AUTHOR_EMAIL },
    };
  }

  /**
   * Extra options for NETWORK operations (push / fetch / clone).
   *
   * isomorphic-git strips credentials from remote URLs before sending requests.
   * We must supply them via `onAuth` so every push/fetch is authenticated.
   * We also pass `url` directly so the library does not have to read `.git/config`.
   */
  private netOpts() {
    const token = this.token;
    const username = this.username;
    return {
      ...this.gitOpts(),
      url: this.remoteUrl,
      onAuth: () => ({ username, password: token }),
      onAuthFailure: () => {
        throw new Error("GitHub authentication failed. Please reconnect your account in MultiSync settings.");
      },
    };
  }

  /** Returns true if .git exists and HEAD resolves (repo is initialised) */
  async isInitialized(): Promise<boolean> {
    try {
      await git.resolveRef({ fs: this.fs, dir: this.dir, ref: "HEAD" });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Returns true if refs/heads/main exists (at least one commit has been made).
   * Returns false on a fresh git.init with no commits (unborn branch).
   */
  async hasLocalBranch(): Promise<boolean> {
    try {
      await git.resolveRef({ fs: this.fs, dir: this.dir, ref: DEFAULT_BRANCH });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Write the current branch tree to the working directory.
   *
   * isomorphic-git's `merge` only advances the branch ref and updates the
   * index — for a fast-forward it does NOT touch the working directory at
   * all. Without this checkout the note files on disk stay frozen at their
   * pre-merge state even though HEAD has moved on, so edits fetched from
   * another device never actually appear here. `force` is safe because every
   * caller commits local edits BEFORE merging, leaving the working tree clean.
   */
  private async checkoutWorkdir(): Promise<void> {
    await git.checkout({
      fs: this.fs,
      dir: this.dir,
      ref: DEFAULT_BRANCH,
      force: true,
    });
  }

  /**
   * Fetch from origin. Returns the fetched head oid, or null when the remote
   * is empty. Network/auth errors PROPAGATE — swallowing them here used to
   * skip the merge step and turn every divergence into a confusing push
   * reject. (Also: resolving the "FETCH_HEAD" ref is unreliable in
   * isomorphic-git; `git.fetch` returns the oid directly.)
   */
  private async fetchRemoteHead(): Promise<string | null> {
    const result = await git.fetch({
      ...this.netOpts(),
      ref: DEFAULT_BRANCH,
      singleBranch: true,
    });
    return result.fetchHead;
  }

  /**
   * Clone the remote into the vault directory.
   * Returns true if the clone produced a usable local branch (non-empty remote).
   */
  async clone(): Promise<boolean> {
    // Full history, NOT depth: 1 — merges need the merge base, and a shallow
    // clone can never merge once devices diverge.
    await git.clone({
      ...this.netOpts(),
      singleBranch: true,
    });
    return this.hasLocalBranch();
  }

  /**
   * First-time setup: init locally (if needed), commit everything, push.
   * Safe to call on a partially-initialised repo (retry after failure).
   */
  async initAndPush(vaultFiles: string[]): Promise<void> {
    const alreadyInited = await this.isInitialized();
    if (!alreadyInited) {
      await git.init({ fs: this.fs, dir: this.dir, defaultBranch: DEFAULT_BRANCH });
    }

    // Stage all vault files (skip any that fail)
    for (const file of vaultFiles) {
      try {
        await git.add({ fs: this.fs, dir: this.dir, filepath: file });
      } catch {
        // Skip un-stageable files (binary, permission issues, etc.)
      }
    }

    const localBranchExists = await this.hasLocalBranch();
    if (!localBranchExists) {
      // First-ever commit — create it unconditionally so refs/heads/main is written
      // even when the vault is empty.
      await git.commit({
        ...this.gitOpts(),
        message: "sync: initial vault snapshot",
      });
    } else {
      // Subsequent call (retry) — only commit if something changed
      const status = await git.statusMatrix({ fs: this.fs, dir: this.dir });
      const dirty = status.some(([, h, w, s]) => h !== 1 || w !== 1 || s !== 1);
      if (dirty) {
        await git.commit({
          ...this.gitOpts(),
          message: "sync: initial vault snapshot",
        });
      }
    }

    // Set up remote (delete+re-add to ensure correct fetch refspec)
    try {
      await git.deleteRemote({ fs: this.fs, dir: this.dir, remote: "origin" });
    } catch { /* didn't exist yet */ }
    await git.addRemote({
      fs: this.fs,
      dir: this.dir,
      remote: "origin",
      url: this.remoteUrl,
    });

    await git.push({
      ...this.netOpts(),
      ref: DEFAULT_BRANCH,
      force: false,
    });
  }

  /**
   * Full sync cycle — runs on every file change and manual sync trigger.
   *
   * Steps (each individually guarded to prevent one failure cascading):
   *   1. Stage all changed files
   *   2. Commit if dirty  (creates refs/heads/main on first run)
   *   3. Fetch from remote
   *   4. Merge FETCH_HEAD into local branch  (skipped if remote is empty)
   *   5. Detect conflicts
   *   6. Push  (skipped if conflicts or no local branch yet)
   */
  async sync(changedFiles: string[], retried = false): Promise<SyncResult> {
    try {
      // ── 1. Stage ─────────────────────────────────────────────────────────────
      for (const file of changedFiles) {
        try {
          await git.add({ fs: this.fs, dir: this.dir, filepath: file });
        } catch {
          try {
            await git.remove({ fs: this.fs, dir: this.dir, filepath: file });
          } catch { /* skip */ }
        }
      }

      // ── 2. Commit if dirty ───────────────────────────────────────────────────
      // Wrap statusMatrix: some isomorphic-git versions throw on an unborn branch.
      let hasDirty: boolean;
      try {
        const matrix = await git.statusMatrix({ fs: this.fs, dir: this.dir });
        hasDirty = matrix.some(([, h, w, s]) => h !== 1 || w !== 1 || s !== 1);
      } catch {
        // Fall back: assume dirty when files were changed
        hasDirty = changedFiles.length > 0;
      }

      if (hasDirty) {
        const now = new Date().toISOString().replace("T", " ").slice(0, 19);
        await git.commit({
          ...this.gitOpts(),
          message: `sync: ${now}`,
        });
        // refs/heads/main is now guaranteed to exist
      }

      // ── 3. Fetch ─────────────────────────────────────────────────────────────
      const fetchHead = await this.fetchRemoteHead();

      // ── 4. Merge ─────────────────────────────────────────────────────────────
      // isomorphic-git signals content conflicts by THROWING MergeConflictError
      // (it never leaves stage-2 index entries like CLI git), so conflicts are
      // collected from the exception, not from statusMatrix.
      if (fetchHead && (await this.hasLocalBranch())) {
        const localHead = await git.resolveRef({
          fs: this.fs,
          dir: this.dir,
          ref: DEFAULT_BRANCH,
        });

        if (fetchHead !== localHead) {
          try {
            await git.merge({
              fs: this.fs,
              dir: this.dir,
              ours: DEFAULT_BRANCH,
              theirs: fetchHead,
              author: { name: GIT_AUTHOR_NAME, email: GIT_AUTHOR_EMAIL },
              message: "sync: merge remote changes",
              fastForwardOnly: false,
            });
          } catch (e) {
            if (!(e instanceof Errors.MergeConflictError)) throw e;
            const filepaths: string[] = e.data.filepaths;
            this.pendingMerge = {
              theirs: fetchHead,
              expected: filepaths.length,
              resolutions: new Map(),
            };
            const conflicts: ConflictFile[] = [];
            for (const filepath of filepaths) {
              conflicts.push({
                path: filepath,
                ours: await this.readFileContent(filepath),
                theirs: await this.readBlobAt(fetchHead, filepath),
              });
            }
            return { success: false, conflictFiles: conflicts };
          }

          // Merge succeeded — flush the merged tree to disk so the fetched
          // changes are actually visible in the vault (merge alone does not).
          await this.checkoutWorkdir();
        }
      }

      // ── 5. Push ──────────────────────────────────────────────────────────────
      if (await this.hasLocalBranch()) {
        try {
          await git.push({
            ...this.netOpts(),
            ref: DEFAULT_BRANCH,
          });
        } catch (e) {
          // Remote moved between our fetch and push — sync once more to
          // merge the new commits, then push again.
          if (e instanceof Errors.PushRejectedError && !retried) {
            return this.sync([], true);
          }
          throw e;
        }
      }

      return { success: true, conflictFiles: [] };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, conflictFiles: [], error: msg };
    }
  }

  /**
   * Record the user's resolution for one conflicted file. Once every file
   * from the pending merge is resolved, redo the merge with a driver that
   * substitutes the chosen contents — this produces a real merge commit and
   * keeps the remote's non-conflicting changes — then push.
   */
  async resolveConflict(filepath: string, resolvedContent: string): Promise<void> {
    if (!this.pendingMerge) return;
    this.pendingMerge.resolutions.set(filepath, resolvedContent);
    if (this.pendingMerge.resolutions.size < this.pendingMerge.expected) return;

    const { theirs, resolutions } = this.pendingMerge;
    this.pendingMerge = null;

    await git.merge({
      fs: this.fs,
      dir: this.dir,
      ours: DEFAULT_BRANCH,
      theirs,
      author: { name: GIT_AUTHOR_NAME, email: GIT_AUTHOR_EMAIL },
      message: "sync: merge remote changes (conflicts resolved)",
      fastForwardOnly: false,
      mergeDriver: ({ path, contents }) => {
        // contents = [base, ours, theirs]; fall back to theirs for any file
        // the modal did not cover (should not happen).
        const mergedText = resolutions.get(path) ?? contents[2];
        return { cleanMerge: true, mergedText };
      },
    });
    // Flush the resolved merge tree to disk before pushing.
    await this.checkoutWorkdir();
    await git.push({
      ...this.netOpts(),
      ref: DEFAULT_BRANCH,
    });
  }

  /**
   * Pull-only — used on vault open to get latest without pushing.
   * Uses explicit fetch + merge (not git.pull) for consistent error handling.
   */
  async pull(): Promise<void> {
    if (!(await this.hasLocalBranch())) return;

    const fetchHead = await this.fetchRemoteHead();
    if (!fetchHead) return;

    const localHead = await git.resolveRef({
      fs: this.fs,
      dir: this.dir,
      ref: DEFAULT_BRANCH,
    });

    if (fetchHead !== localHead) {
      await git.merge({
        fs: this.fs,
        dir: this.dir,
        ours: DEFAULT_BRANCH,
        theirs: fetchHead,
        author: { name: GIT_AUTHOR_NAME, email: GIT_AUTHOR_EMAIL },
        message: "sync: merge remote changes",
        fastForwardOnly: false,
      });
      // Write the merged tree to disk — merge alone leaves the vault stale.
      await this.checkoutWorkdir();
    }
  }

  private async readFileContent(filepath: string): Promise<string> {
    try {
      const buf = await this.fs.promises.readFile(
        `${this.dir}/${filepath}`,
        { encoding: "utf8" }
      );
      return buf as string;
    } catch {
      return "";
    }
  }

  /** Read a file's content at a specific commit (empty string if absent) */
  private async readBlobAt(oid: string, filepath: string): Promise<string> {
    try {
      const { blob } = await git.readBlob({
        fs: this.fs,
        dir: this.dir,
        oid,
        filepath,
      });
      return new TextDecoder().decode(blob);
    } catch {
      return "";
    }
  }
}
