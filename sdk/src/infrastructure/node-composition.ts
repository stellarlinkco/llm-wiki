import { access } from "node:fs/promises";
import { resolve } from "node:path";

import { KnowledgeBase } from "../application/knowledge-base.js";
import type {
  BundleStore,
  KnowledgeBaseDependencies,
  NodeKnowledgeBaseOptions,
  SourceParser,
} from "../domain/types.js";
import { FilesystemBundleStore } from "./filesystem-store.js";
import { LocalSearchAdapter } from "./local-search.js";
import { DefaultSourceParser } from "./source-parser.js";

export async function createKnowledgeBase(options: NodeKnowledgeBaseOptions): Promise<KnowledgeBase> {
  return await KnowledgeBase.create(composeOptions(options));
}

export async function openKnowledgeBase(options: NodeKnowledgeBaseOptions): Promise<KnowledgeBase> {
  if (options.root !== undefined) await assertFilesystemBundleRoot(resolve(options.root));
  return await KnowledgeBase.open(composeOptions(options));
}

async function assertFilesystemBundleRoot(root: string): Promise<void> {
  try {
    await access(root);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      throw new Error(`Bundle root does not exist: ${root}`);
    }
    throw error;
  }
}

function composeOptions(options: NodeKnowledgeBaseOptions): KnowledgeBaseDependencies {
  const store = selectStore(options);
  return {
    store,
    parser: composeParser(options.parser),
    search: options.search ?? new LocalSearchAdapter(store),
    ...(options.llm === undefined ? {} : { llm: options.llm }),
  };
}

function composeParser(parser: NodeKnowledgeBaseOptions["parser"]): SourceParser {
  if (parser === undefined) {
    return new DefaultSourceParser();
  }
  if (parser.read !== undefined) {
    return parser;
  }
  const reader = new DefaultSourceParser();
  return {
    parse: async (input) => await parser.parse(input),
    read: async (input) => await reader.read(input),
  };
}

function selectStore(options: NodeKnowledgeBaseOptions): BundleStore {
  const runtimeOptions: Record<string, unknown> = options;
  const store = runtimeOptions.store;
  const root = runtimeOptions.root;
  const hasStore = store !== undefined;
  const hasRoot = typeof root === "string";
  if (hasStore === hasRoot) {
    throw new TypeError("Exactly one of root or store is required.");
  }
  if (isBundleStore(store)) {
    return store;
  }
  if (typeof root === "string") {
    return new FilesystemBundleStore(resolve(root));
  }
  throw new TypeError("Exactly one of root or store is required.");
}

function isBundleStore(value: unknown): value is BundleStore {
  return typeof value === "object" && value !== null && "root" in value && typeof value.root === "string";
}
