import { createHash, randomUUID } from "node:crypto";
import { link, readFile, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type {
  BundleAuditEntry,
  BundleCommit,
  BundleCommitResult,
  BundleDocument,
  BundleSnapshot,
  BundleStore,
} from "../domain/types.js";
import { RevisionConflictError } from "../domain/errors.js";
import { prepareExportRoot, preparePhysicalRoot, resolveConfinedPath, validateBundlePath } from "./bundle-path.js";
import {
  atomicWrite,
  copyBundleFiles,
  ensureDir,
  exists,
  listBundleExportPaths,
  listMarkdownFiles,
} from "./filesystem.js";

interface FilesystemBundleState {
  revision: number;
  fingerprint: string;
  indexPending: boolean;
}

interface PendingCommit {
  revision: number;
  fingerprint: string;
  baseFingerprint: string;
  baseDocuments: BundleDocument[];
  indexPending: true;
  stagePath: string;
}

interface LockOwner {
  pid: number;
  token: string;
}

const STATE_PATH = ".llm-wiki/bundle-state.json";
const LOCK_PATH = ".llm-wiki/bundle.lock";
const PENDING_COMMIT_PATH = ".llm-wiki/pending-commit.json";
const STAGING_PREFIX = ".llm-wiki/commits/";
const ADAPTER_PROJECTION_PREFIXES = [".llm-wiki/search/"];
const OWNERLESS_LOCK_GRACE_MS = 5_000;

/** Default filesystem-backed {@link BundleStore} implementation. */
export class FilesystemBundleStore implements BundleStore {
  private physicalRoot?: string;

  constructor(readonly root: string) {}

  async init(): Promise<void> {
    await this.withLock(async () => {
      await this.ensureInitialized();
      await this.recoverPendingCommit();
    });
  }

  async read(bundleRelPath: string): Promise<string> {
    const path = validateCanonicalPath(bundleRelPath);
    const document = documentAt(await this.snapshot(), path);
    if (document === undefined) {
      throw Object.assign(new Error(`ENOENT: no such document, read '${bundleRelPath}'`), { code: "ENOENT" });
    }
    return document.content;
  }

  async exists(bundleRelPath: string): Promise<boolean> {
    return documentAt(await this.snapshot(), validateCanonicalPath(bundleRelPath)) !== undefined;
  }

  async listMarkdownPaths(): Promise<string[]> {
    return (await this.snapshot()).documents.map((document) => document.path);
  }

  async snapshot(): Promise<BundleSnapshot> {
    return await this.withLock(async () => await this.snapshotUnlocked());
  }

  async commit(commit: BundleCommit): Promise<BundleCommitResult> {
    const validated = validateCommit(commit);
    return await this.withLock(async () => {
      const snapshot = await this.snapshotUnlocked();
      if (commit.expectedRevision !== snapshot.revision) {
        throw new RevisionConflictError(commit.expectedRevision, snapshot.revision);
      }

      const documents = new Map(snapshot.documents.map((document) => [document.path, document.content]));
      for (const path of validated.deletes) {
        documents.delete(path);
      }
      for (const document of validated.writes) {
        documents.set(document.path, document.content);
      }
      if (commit.audit !== undefined) {
        documents.set("log.md", appendAudit(documents.get("log.md") ?? "# Bundle Update Log\n", commit.audit));
      }

      const nextDocuments = toDocuments(documents);
      const revision = Number(snapshot.revision) + 1;
      const stagePath = `${STAGING_PREFIX}${randomUUID()}`;
      try {
        await this.writeStage(stagePath, nextDocuments);
        const pending: PendingCommit = {
          revision,
          fingerprint: fingerprint(nextDocuments),
          baseFingerprint: fingerprint(snapshot.documents),
          baseDocuments: snapshot.documents,
          indexPending: true,
          stagePath,
        };
        await this.writeInternalProjection(PENDING_COMMIT_PATH, JSON.stringify(pending));
        await this.applyStage(stagePath, nextDocuments, snapshot.documents);
        await this.assertStagedGeneration(nextDocuments, pending.fingerprint);
        await this.writeState({ revision, fingerprint: pending.fingerprint, indexPending: true });
        await this.clearPendingCommit(stagePath);
        return { revision: String(revision), indexPending: true };
      } catch (error) {
        if (!(await this.internalProjectionExists(PENDING_COMMIT_PATH))) {
          await rm(await this.resolveInternalProjectionPath(stagePath), { recursive: true, force: true });
        }
        throw error;
      }
    });
  }

  async markIndexPublished(revision: string): Promise<boolean> {
    return await this.withLock(async () => {
      const snapshot = await this.snapshotUnlocked();
      if (snapshot.revision !== revision) return false;
      await this.writeState({
        revision: parseRevision(revision),
        fingerprint: fingerprint(snapshot.documents),
        indexPending: false,
      });
      return true;
    });
  }

  async readProjection(path: string): Promise<string> {
    return await readFile(await this.resolveProjectionPath(path), "utf8");
  }

  async writeProjection(path: string, content: string): Promise<void> {
    await atomicWrite(await this.resolveProjectionPath(path), content);
  }

  async activateProjection(path: string, content: string, expectedRevision: string): Promise<boolean> {
    return await this.withLock(async () => {
      const snapshot = await this.snapshotUnlocked();
      if (snapshot.revision !== expectedRevision) return false;
      await this.writeProjection(path, content);
      return true;
    });
  }

  async projectionExists(path: string): Promise<boolean> {
    return await exists(await this.resolveProjectionPath(path));
  }

  async exportTo(absDestPath: string, includeCache: boolean): Promise<string[]> {
    return await this.withLock(async () => {
      await this.recoverPendingCommit();
      const physicalRoot = await this.getPhysicalRoot();
      const sourcePaths = await listBundleExportPaths(physicalRoot, includeCache ? ADAPTER_PROJECTION_PREFIXES : []);
      const destinationRoot = await prepareExportRoot(absDestPath);
      const destinationRel = relative(physicalRoot, destinationRoot);
      if (destinationRel === "" || (!destinationRel.startsWith("..") && !isAbsolute(destinationRel))) {
        throw new Error("Export destination must not be inside the bundle root.");
      }
      return await copyBundleFiles(physicalRoot, destinationRoot, sourcePaths);
    });
  }

  private async snapshotUnlocked(): Promise<BundleSnapshot> {
    await this.ensureInitialized();
    await this.recoverPendingCommit();
    const documents = await this.readCanonicalDocuments();
    const state = await this.readState();
    const currentFingerprint = fingerprint(documents);
    if (state.fingerprint === currentFingerprint) {
      return { revision: String(state.revision), documents, indexPending: state.indexPending };
    }

    const observed: FilesystemBundleState = {
      revision: state.revision + 1,
      fingerprint: currentFingerprint,
      indexPending: true,
    };
    await this.writeState(observed);
    return { revision: String(observed.revision), documents, indexPending: true };
  }

  private async ensureInitialized(): Promise<void> {
    const physicalRoot = await this.getPhysicalRoot();
    await Promise.all([
      ensureDir(await resolveConfinedPath(physicalRoot, "sources")),
      ensureDir(await resolveConfinedPath(physicalRoot, "concepts")),
      ensureDir(await resolveConfinedPath(physicalRoot, "references")),
      ensureDir(await resolveConfinedPath(physicalRoot, ".llm-wiki")),
    ]);
    if (!(await this.internalProjectionExists(STATE_PATH))) {
      await this.writeState({ revision: 0, fingerprint: fingerprint([]), indexPending: false });
    }
  }

  private async recoverPendingCommit(): Promise<void> {
    if (!(await this.internalProjectionExists(PENDING_COMMIT_PATH))) return;
    const pending = parsePendingCommit(await this.readInternalProjection(PENDING_COMMIT_PATH));
    const documents = await this.readStage(pending.stagePath);
    if (fingerprint(documents) !== pending.fingerprint) {
      throw new Error("Corrupt pending filesystem Bundle commit: staged documents do not match its fingerprint.");
    }

    const current = await this.readCanonicalDocuments();
    const currentFingerprint = fingerprint(current);
    if (currentFingerprint === pending.fingerprint) {
      await this.applyStage(pending.stagePath, documents, pending.baseDocuments);
      await this.assertStagedGeneration(documents, pending.fingerprint);
      await this.writeState({ revision: pending.revision, fingerprint: pending.fingerprint, indexPending: true });
      await this.clearPendingCommit(pending.stagePath);
      return;
    }
    if (
      currentFingerprint !== pending.baseFingerprint &&
      !matchesStagedTransition(current, pending.baseDocuments, documents)
    ) {
      throw new Error(
        "Pending filesystem Bundle commit conflicts with canonical changes; recovery stopped without overwriting them.",
      );
    }

    await this.applyStage(pending.stagePath, documents, pending.baseDocuments);
    await this.assertStagedGeneration(documents, pending.fingerprint);
    await this.writeState({ revision: pending.revision, fingerprint: pending.fingerprint, indexPending: true });
    await this.clearPendingCommit(pending.stagePath);
  }

  private async writeStage(stagePath: string, documents: BundleDocument[]): Promise<void> {
    const stageRoot = await this.resolveInternalProjectionPath(stagePath);
    await ensureDir(stageRoot);
    for (const document of documents) {
      const path = validateCanonicalPath(document.path);
      await atomicWrite(join(stageRoot, path), document.content);
    }
  }

  private async readStage(stagePath: string): Promise<BundleDocument[]> {
    const stageRoot = await this.resolveInternalProjectionPath(stagePath);
    const paths = (await listMarkdownFiles(stageRoot))
      .map((path) => validateCanonicalPath(relative(stageRoot, path).replaceAll("\\", "/")))
      .sort((left, right) => left.localeCompare(right));
    return await Promise.all(
      paths.map(async (path) => ({ path, content: await readFile(join(stageRoot, path), "utf8") })),
    );
  }

  private async applyStage(
    stagePath: string,
    documents: BundleDocument[],
    baseDocuments: BundleDocument[] = [],
  ): Promise<void> {
    const current = await this.readCanonicalDocuments();
    const nextPaths = new Set(documents.map((document) => document.path));
    const removalPaths = new Set([...current, ...baseDocuments].map((document) => document.path));
    for (const path of removalPaths) {
      if (!nextPaths.has(path)) {
        await rm(await this.resolveCanonicalPath(path), { force: true });
      }
    }
    const stageRoot = await this.resolveInternalProjectionPath(stagePath);
    for (const document of documents) {
      await atomicWrite(
        await this.resolveCanonicalPath(document.path),
        await readFile(join(stageRoot, document.path), "utf8"),
      );
    }
  }

  private async assertStagedGeneration(documents: BundleDocument[], expectedFingerprint: string): Promise<void> {
    if (fingerprint(await this.readCanonicalDocuments()) === expectedFingerprint) return;
    throw new Error("Pending filesystem Bundle commit changed during recovery; state was not published.");
  }

  private async clearPendingCommit(stagePath: string): Promise<void> {
    await rm(await this.resolveInternalProjectionPath(PENDING_COMMIT_PATH), { force: true });
    await rm(await this.resolveInternalProjectionPath(stagePath), { recursive: true, force: true });
  }

  private async readCanonicalDocuments(): Promise<BundleDocument[]> {
    const physicalRoot = await this.getPhysicalRoot();
    const paths = (await listMarkdownFiles(physicalRoot))
      .map((path) => validateBundlePath(relative(physicalRoot, path).replaceAll("\\", "/")))
      .filter((path) => !path.startsWith(".llm-wiki/"));
    return await Promise.all(
      paths.map(async (path) => ({ path, content: await readFile(await this.resolveCanonicalPath(path), "utf8") })),
    );
  }

  private async readState(): Promise<FilesystemBundleState> {
    return parseState(await this.readInternalProjection(STATE_PATH));
  }

  private async writeState(state: FilesystemBundleState): Promise<void> {
    await this.writeInternalProjection(STATE_PATH, JSON.stringify(state));
  }

  private async readInternalProjection(path: string): Promise<string> {
    return await readFile(await this.resolveInternalProjectionPath(path), "utf8");
  }

  private async writeInternalProjection(path: string, content: string): Promise<void> {
    await atomicWrite(await this.resolveInternalProjectionPath(path), content);
  }

  private async internalProjectionExists(path: string): Promise<boolean> {
    return await exists(await this.resolveInternalProjectionPath(path));
  }

  private async resolveCanonicalPath(path: string): Promise<string> {
    return await resolveConfinedPath(await this.getPhysicalRoot(), validateCanonicalPath(path));
  }

  private async resolveProjectionPath(path: string): Promise<string> {
    validateProjectionPath(path);
    return await resolveConfinedPath(await this.getPhysicalRoot(), path);
  }

  private async resolveInternalProjectionPath(path: string): Promise<string> {
    validateInternalProjectionPath(path);
    return await resolveConfinedPath(await this.getPhysicalRoot(), path);
  }

  private async getPhysicalRoot(): Promise<string> {
    this.physicalRoot ??= await preparePhysicalRoot(this.root);
    return this.physicalRoot;
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const physicalRoot = await this.getPhysicalRoot();
    await ensureDir(physicalRoot);
    await ensureDir(await resolveConfinedPath(physicalRoot, ".llm-wiki"));
    const lockPath = await this.resolveInternalProjectionPath(LOCK_PATH);
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      const owner = await this.tryAcquireLock(lockPath);
      if (owner === undefined) {
        await this.clearDeadLock(lockPath);
        await waitForLock();
        continue;
      }
      try {
        return await operation();
      } finally {
        await this.releaseLock(lockPath, owner);
      }
    }
    throw new Error(`Timed out acquiring filesystem Bundle lock for '${this.root}'.`);
  }

  private async tryAcquireLock(lockPath: string): Promise<LockOwner | undefined> {
    const owner: LockOwner = { pid: process.pid, token: randomUUID() };
    const candidate = `${lockPath}.${owner.token}.candidate`;
    await atomicWrite(candidate, JSON.stringify(owner));
    try {
      await link(candidate, lockPath);
      return owner;
    } catch (error) {
      if (isExistingLockError(error)) return undefined;
      throw error;
    } finally {
      await rm(candidate, { force: true });
    }
  }

  private async releaseLock(lockPath: string, owner: LockOwner): Promise<void> {
    try {
      if (sameLockOwner(parseLockOwner(await readFile(lockPath, "utf8")), owner)) {
        await rm(lockPath, { force: true });
      }
    } catch (error) {
      if (!isMissingProcessError(error)) throw error;
    }
  }

  private async clearDeadLock(lockPath: string): Promise<void> {
    const leasePath = `${lockPath}.${randomUUID()}.reaper`;
    try {
      await link(lockPath, leasePath);
    } catch (error) {
      if (isMissingLockError(error) || isExistingLockError(error)) return;
      throw error;
    }
    try {
      const owner = parseLockOwner(await readFile(leasePath, "utf8"));
      process.kill(owner.pid, 0);
    } catch (error) {
      if (isMissingProcessError(error) || (isInvalidOwnerError(error) && (await lockIsStale(leasePath)))) {
        await removeIfSameFile(lockPath, leasePath);
      }
    } finally {
      await rm(leasePath, { force: true });
    }
  }
}

function documentAt(snapshot: BundleSnapshot, path: string): BundleDocument | undefined {
  return snapshot.documents.find((document) => document.path === path);
}

function validateCommit(commit: BundleCommit): { writes: BundleDocument[]; deletes: string[] } {
  return {
    writes: commit.writes.map((document) => ({
      path: validateCanonicalPath(document.path),
      content: document.content,
    })),
    deletes: commit.deletes.map(validateCanonicalPath),
  };
}

function validateCanonicalPath(path: string): string {
  const validated = validateBundlePath(path);
  if (validated.startsWith(".llm-wiki/")) {
    throw new Error(`Projection path is not a canonical Bundle document: '${path}'.`);
  }
  if (!validated.endsWith(".md")) {
    throw new Error(`Canonical Bundle documents must be Markdown: '${path}'.`);
  }
  return validated;
}

function validateProjectionPath(path: string): void {
  const validated = validateBundlePath(path);
  if (!ADAPTER_PROJECTION_PREFIXES.some((prefix) => validated.startsWith(prefix))) {
    throw new Error(`Projection must be stored under an adapter-owned .llm-wiki/ namespace: '${path}'.`);
  }
}

function validateInternalProjectionPath(path: string): void {
  const validated = validateBundlePath(path);
  if (![STATE_PATH, PENDING_COMMIT_PATH, LOCK_PATH].includes(validated) && !validated.startsWith(STAGING_PREFIX)) {
    throw new Error(`Unknown filesystem Bundle internal projection: '${path}'.`);
  }
}

function parseState(raw: string): FilesystemBundleState {
  const value = JSON.parse(raw) as Partial<FilesystemBundleState>;
  if (
    !Number.isSafeInteger(value.revision) ||
    (value.revision ?? -1) < 0 ||
    typeof value.fingerprint !== "string" ||
    typeof value.indexPending !== "boolean"
  ) {
    throw new Error("Corrupt filesystem Bundle state.");
  }
  return {
    revision: requireNumber(value.revision, "Corrupt filesystem Bundle state."),
    fingerprint: value.fingerprint,
    indexPending: value.indexPending,
  };
}

function requireNumber(value: number | undefined, message: string): number {
  if (value === undefined) throw new Error(message);
  return value;
}

function parsePendingCommit(raw: string): PendingCommit {
  const value = JSON.parse(raw) as Partial<PendingCommit>;
  if (
    !Number.isSafeInteger(value.revision) ||
    value.revision === undefined ||
    value.revision < 0 ||
    typeof value.fingerprint !== "string" ||
    typeof value.baseFingerprint !== "string" ||
    !Array.isArray(value.baseDocuments) ||
    value.indexPending !== true ||
    typeof value.stagePath !== "string" ||
    !value.stagePath.startsWith(STAGING_PREFIX)
  ) {
    throw new Error("Corrupt pending filesystem Bundle commit.");
  }
  return {
    revision: value.revision,
    fingerprint: value.fingerprint,
    baseFingerprint: value.baseFingerprint,
    baseDocuments: value.baseDocuments.map(toPendingDocument),
    indexPending: true,
    stagePath: value.stagePath,
  };
}

function toPendingDocument(value: unknown): BundleDocument {
  if (typeof value !== "object" || value === null || !("path" in value) || !("content" in value)) {
    throw new Error("Corrupt pending filesystem Bundle commit.");
  }
  const document = value as Record<string, unknown>;
  if (typeof document.path !== "string" || typeof document.content !== "string") {
    throw new Error("Corrupt pending filesystem Bundle commit.");
  }
  return { path: validateCanonicalPath(document.path), content: document.content };
}

function matchesStagedTransition(current: BundleDocument[], base: BundleDocument[], staged: BundleDocument[]): boolean {
  const currentByPath = new Map(current.map((document) => [document.path, document.content]));
  const baseByPath = new Map(base.map((document) => [document.path, document.content]));
  const stagedByPath = new Map(staged.map((document) => [document.path, document.content]));
  const paths = new Set([...currentByPath.keys(), ...baseByPath.keys(), ...stagedByPath.keys()]);
  for (const path of paths) {
    const currentContent = currentByPath.get(path);
    const baseContent = baseByPath.get(path);
    const stagedContent = stagedByPath.get(path);
    if (currentContent !== baseContent && currentContent !== stagedContent) return false;
  }
  return true;
}

function parseRevision(revision: string): number {
  if (!/^(?:0|[1-9]\d*)$/.test(revision)) throw new Error(`Invalid Bundle revision '${revision}'.`);
  const parsed = Number(revision);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid Bundle revision '${revision}'.`);
  return parsed;
}

function fingerprint(documents: BundleDocument[]): string {
  const hash = createHash("sha256");
  for (const document of [...documents].sort((left, right) => left.path.localeCompare(right.path))) {
    hash.update(document.path).update("\0").update(document.content).update("\0");
  }
  return hash.digest("hex");
}

function appendAudit(current: string, audit: BundleAuditEntry): string {
  const entry = [
    `\n## ${new Date().toISOString().slice(0, 10)}`,
    `* **${audit.operation}**: ${audit.lines.join("; ")}`,
  ].join("\n");
  return `${current.trimEnd()}\n${entry}\n`;
}

function toDocuments(documents: Map<string, string>): BundleDocument[] {
  return [...documents.entries()]
    .map(([path, content]) => ({ path, content }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

async function removeIfSameFile(lockPath: string, leasePath: string): Promise<void> {
  try {
    const [lock, lease] = await Promise.all([stat(lockPath), stat(leasePath)]);
    if (lock.ino === lease.ino && lock.dev === lease.dev) await rm(lockPath, { force: true });
  } catch (error) {
    if (!isMissingLockError(error)) throw error;
  }
}

function isExistingLockError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function isMissingLockError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isMissingProcessError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH";
}

function parseLockOwner(raw: string): LockOwner {
  const value = JSON.parse(raw) as Partial<LockOwner>;
  if (
    !Number.isSafeInteger(value.pid) ||
    value.pid === undefined ||
    value.pid <= 0 ||
    typeof value.token !== "string" ||
    value.token === ""
  ) {
    throw new Error("Invalid filesystem Bundle lock owner.");
  }
  return { pid: value.pid, token: value.token };
}

function sameLockOwner(left: LockOwner, right: LockOwner): boolean {
  return left.pid === right.pid && left.token === right.token;
}

function isInvalidOwnerError(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    (error instanceof Error && error.message === "Invalid filesystem Bundle lock owner.") ||
    (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
  );
}

async function lockIsStale(lockPath: string): Promise<boolean> {
  try {
    const metadata = await stat(lockPath);
    return Date.now() - metadata.mtimeMs >= OWNERLESS_LOCK_GRACE_MS;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function waitForLock(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 2));
}
