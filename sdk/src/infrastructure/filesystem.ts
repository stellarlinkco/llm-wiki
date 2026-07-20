import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname, relative } from "node:path";
import { resolveConfinedPath, validateBundlePath } from "./bundle-path.js";

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

export async function atomicWrite(path: string, content: string): Promise<void> {
  await ensureDir(dirname(path));
  const temp = `${dirname(path)}/.${basename(path)}.${randomUUID()}.tmp`;
  await writeFile(temp, content, "utf8");
  await rename(temp, path);
}

export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

export async function listMarkdownFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function visit(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const fullPath = `${dir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new Error(`Path escapes approved root through symbolic link: '${fullPath}'.`);
      }
      if (entry.isDirectory()) {
        await visit(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        out.push(fullPath);
      }
    }
  }
  await visit(root);
  return out.sort();
}

export async function listBundleExportPaths(
  sourceRoot: string,
  cacheProjectionPrefixes: string[] = [],
): Promise<string[]> {
  return await listExportPaths(sourceRoot, cacheProjectionPrefixes);
}

export async function copyBundleFiles(
  sourceRoot: string,
  destinationRoot: string,
  sourcePaths: string[],
): Promise<string[]> {
  for (const relPath of sourcePaths) {
    const parentPath = dirname(relPath);
    if (parentPath !== ".") await resolveConfinedPath(destinationRoot, parentPath);
    await resolveConfinedPath(destinationRoot, relPath);
  }

  const copied: string[] = [];
  for (const relPath of sourcePaths) {
    const sourcePath = await resolveConfinedPath(sourceRoot, relPath);
    const destinationPath = await resolveConfinedPath(destinationRoot, relPath);
    await ensureDir(dirname(destinationPath));
    await copyFile(sourcePath, destinationPath);
    copied.push(relPath);
  }
  return copied;
}

async function listExportPaths(sourceRoot: string, cacheProjectionPrefixes: string[]): Promise<string[]> {
  const paths: string[] = [];
  async function visit(sourceDir: string): Promise<void> {
    for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
      const sourcePath = `${sourceDir}/${entry.name}`;
      const relPath = validateBundlePath(relative(sourceRoot, sourcePath).replaceAll("\\", "/"));
      if (!shouldExportPath(relPath, cacheProjectionPrefixes)) continue;
      if (entry.isSymbolicLink()) {
        throw new Error(`Path escapes approved root through symbolic link: '${relPath}'.`);
      }
      if (entry.isDirectory()) {
        await visit(sourcePath);
      } else if (entry.isFile()) {
        if (!relPath.startsWith(".llm-wiki/") && !relPath.endsWith(".md")) {
          throw new Error(`Canonical Bundle documents must be Markdown: '${relPath}'.`);
        }
        paths.push(relPath);
      }
    }
  }
  await visit(sourceRoot);
  return paths.sort();
}

function shouldExportPath(path: string, cacheProjectionPrefixes: string[]): boolean {
  if (path === ".llm-wiki") return cacheProjectionPrefixes.length > 0;
  if (!path.startsWith(".llm-wiki/")) return true;
  return cacheProjectionPrefixes.some((prefix) => path.startsWith(prefix) || prefix.startsWith(`${path}/`));
}

function isMissingPathError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}
