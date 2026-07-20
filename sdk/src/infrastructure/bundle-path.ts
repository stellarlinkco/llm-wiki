import { lstat, mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:/;
const WINDOWS_RESERVED_SEGMENT = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const ENCODED_PATH_SYNTAX = /%(?:25|2e|2f|5c)/i;

export function validateBundlePath(path: string): string {
  if (
    path.length === 0 ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.startsWith("/") ||
    WINDOWS_DRIVE_PATH.test(path)
  ) {
    throw invalidBundlePath(path);
  }

  const segments = path.split("/");
  if (
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.includes(":") ||
        segment.endsWith(".") ||
        segment.endsWith(" ") ||
        WINDOWS_RESERVED_SEGMENT.test(segment),
    )
  ) {
    throw invalidBundlePath(path);
  }

  rejectEncodedTraversal(path);
  return path;
}

export async function preparePhysicalRoot(root: string): Promise<string> {
  await mkdir(root, { recursive: true });
  return await realpath(root);
}

export async function resolveConfinedPath(physicalRoot: string, bundleRelPath: string): Promise<string> {
  const path = validateBundlePath(bundleRelPath);
  const segments = path.split("/").filter(Boolean);
  let current = physicalRoot;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) throw invalidBundlePath(path);
    const candidate = join(current, segment);
    try {
      const entry = await lstat(candidate);
      current = entry.isSymbolicLink() ? await resolveSymlink(physicalRoot, candidate, path) : candidate;
      if (index < segments.length - 1 && !(await lstat(current)).isDirectory()) {
        throw new Error(`Path ancestor is not a directory: '${path}'.`);
      }
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      return join(current, ...segments.slice(index));
    }
    assertWithinRoot(physicalRoot, current, path);
  }

  return current;
}

export async function prepareExportRoot(absDestPath: string): Promise<string> {
  if (!isAbsolute(absDestPath)) {
    throw new Error(`Export destination must be absolute on this platform: '${absDestPath}'.`);
  }
  await mkdir(absDestPath, { recursive: true });
  return await realpath(absDestPath);
}

function assertWithinRoot(physicalRoot: string, candidate: string, logicalPath: string): void {
  const relPath = relative(physicalRoot, candidate);
  if (relPath === "" || (!relPath.startsWith("..") && !isAbsolute(relPath))) return;
  throw new Error(`Path escapes approved root: '${logicalPath}'.`);
}

function rejectEncodedTraversal(path: string): void {
  let decoded = path;
  for (let depth = 0; depth < 3 && ENCODED_PATH_SYNTAX.test(decoded); depth += 1) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      throw invalidBundlePath(path);
    }
    const normalized = decoded.replaceAll("\\", "/");
    const segments = normalized.split("/");
    if (
      normalized.startsWith("/") ||
      WINDOWS_DRIVE_PATH.test(normalized) ||
      segments.some((segment) => segment === "." || segment === ".." || segment.length === 0)
    ) {
      throw invalidBundlePath(path);
    }
  }
}

async function resolveSymlink(physicalRoot: string, candidate: string, logicalPath: string): Promise<string> {
  try {
    const resolved = await realpath(candidate);
    assertWithinRoot(physicalRoot, resolved, logicalPath);
    return resolved;
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new Error(`Path contains a dangling symbolic link: '${logicalPath}'.`);
    }
    throw error;
  }
}

function invalidBundlePath(path: string): Error {
  return new Error(`Invalid bundle-relative path: '${path}'.`);
}

function isMissingPathError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
