import { basename, extname, posix } from "node:path";
import { ValidationError, errorMessage } from "./errors.js";
import type { EvidenceRelation, OkfFrontmatter, ParsedMarkdown, SourceDependency, ValidationFinding } from "./types.js";

export function parseMarkdown(content: string): ParsedMarkdown {
  const normalized = content.replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false };
  }
  let end = normalized.indexOf("\n---\n", 4);
  let bodyStart: number;
  if (end === -1 && normalized.endsWith("\n---")) {
    end = normalized.length - 4;
    bodyStart = normalized.length;
  } else if (end === -1) {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false };
  } else {
    bodyStart = end + 5;
  }
  const block = normalized.slice(4, end);
  const body = normalized.slice(bodyStart).replace(/^\n/, "");
  try {
    return { frontmatter: parseYamlBlock(block), body, hasFrontmatter: true };
  } catch (error) {
    return { frontmatter: {}, body, hasFrontmatter: true, frontmatterError: errorMessage(error) };
  }
}

function parseYamlBlock(block: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  let pendingListKey: string | undefined;
  for (const rawLine of block.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    if (line.startsWith("- ")) {
      if (pendingListKey === undefined) {
        throw new ValidationError(`Malformed frontmatter line: ${line}`);
      }
      const current = result[pendingListKey];
      if (!Array.isArray(current)) {
        throw new ValidationError(`Malformed frontmatter list for key: ${pendingListKey}`);
      }
      current.push(unquote(stripYamlComment(line.slice(2).trim())));
      continue;
    }

    const colon = line.indexOf(":");
    if (colon === -1) {
      throw new ValidationError(`Malformed frontmatter line: ${line}`);
    }
    const key = line.slice(0, colon).trim();
    if (key === "") {
      throw new ValidationError(`Malformed frontmatter line: ${line}`);
    }
    const rawValue = stripYamlComment(line.slice(colon + 1).trim());
    if (rawValue === "") {
      result[key] = [];
      pendingListKey = key;
    } else {
      result[key] = parseYamlValue(rawValue);
      pendingListKey = undefined;
    }
  }
  return result;
}

function parseYamlValue(value: string): unknown {
  const uncommented = stripYamlComment(value);
  if (uncommented.startsWith("[") && uncommented.endsWith("]")) {
    const inner = uncommented.slice(1, -1).trim();
    return inner === "" ? [] : splitYamlInlineList(inner);
  }
  return unquote(uncommented);
}

function stripYamlComment(value: string): string {
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    quote = updateYamlQuote(quote, char);
    if (quote !== undefined) {
      continue;
    }
    if (char === "#" && isYamlCommentStart(value, index)) {
      return value.slice(0, index).trimEnd();
    }
  }
  return value;
}

function updateYamlQuote(quote: '"' | "'" | undefined, char: string): '"' | "'" | undefined {
  if (quote !== undefined) {
    return char === quote ? undefined : quote;
  }
  if (char === '"' || char === "'") {
    return char;
  }
  return undefined;
}

function isYamlCommentStart(value: string, index: number): boolean {
  return index === 0 || /\s/.test(value[index - 1] ?? "");
}

function splitYamlInlineList(inner: string): string[] {
  const values: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (const char of inner) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      current += char;
      escaped = true;
      continue;
    }
    const quoted = appendYamlListChar(char, quote, current);
    current = quoted.current;
    quote = quoted.quote;
    if (quoted.handled) {
      continue;
    }
    if (char === ",") {
      values.push(unquote(current.trim()));
      current = "";
      continue;
    }
    current += char;
  }
  if (quote !== undefined) {
    throw new ValidationError("Malformed frontmatter inline list: missing closing quote");
  }
  if (current.trim() !== "") {
    values.push(unquote(current.trim()));
  }
  return values;
}

function appendYamlListChar(
  char: string,
  quote: '"' | "'" | undefined,
  current: string,
): { current: string; quote: '"' | "'" | undefined; handled: boolean } {
  if (quote !== undefined) {
    const nextQuote = char === quote ? undefined : quote;
    return { current: current + char, quote: nextQuote, handled: true };
  }
  if (char === '"' || char === "'") {
    return { current: current + char, quote: char, handled: true };
  }
  return { current, quote, handled: false };
}

function unquote(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return value;
}

export function serializeMarkdown(frontmatter: OkfFrontmatter, body: string): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value === undefined) {
      continue;
    }
    lines.push(`${key}: ${serializeYamlValue(value)}`);
  }
  lines.push("---", "", body.trimEnd(), "");
  return lines.join("\n");
}

function serializeYamlValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => yamlScalar(String(item))).join(", ")}]`;
  }
  return yamlScalar(String(value));
}

function yamlScalar(value: string): string {
  if (
    value === "" ||
    /[:{}[\]"'\n\r#&*!|>,]/.test(value) ||
    /^\d{4}-\d{2}-\d{2}T/.test(value) ||
    /^[-?:](?:\s|$)/.test(value) ||
    /^(?:true|false|null|~)$/i.test(value)
  ) {
    return `"${value.replace(/\\/g, "\\\\").replace(/\r\n?/g, "\n").replace(/\n/g, "\\n").replace(/"/g, '\\"')}"`;
  }
  return value;
}

export function toOkfFrontmatter(frontmatter: Record<string, unknown>): OkfFrontmatter {
  const type = String(frontmatter.type);
  const result: OkfFrontmatter = { type };
  for (const [key, value] of Object.entries(frontmatter)) {
    if (key !== "type") {
      result[key] = value;
    }
  }
  const rawTags = frontmatter.tags;
  if (Array.isArray(rawTags)) {
    result.tags = rawTags.map(String);
  } else if (typeof rawTags === "string") {
    result.tags = [rawTags];
  } else if (typeof rawTags === "number" || typeof rawTags === "boolean") {
    result.tags = [String(rawTags)];
  }
  return result;
}

export function validateReservedFile(parsed: ParsedMarkdown, path: string, errors: ValidationFinding[]): void {
  if (!parsed.hasFrontmatter) {
    return;
  }
  const allowed = basename(path) === "index.md" ? new Set(["okf_version"]) : new Set<string>();
  for (const key of Object.keys(parsed.frontmatter)) {
    if (!allowed.has(key)) {
      errors.push({
        path,
        code: "reserved_frontmatter",
        message: `Reserved file contains unsupported frontmatter field: ${key}`,
      });
    }
  }
}

export function extractMarkdownLinks(content: string): string[] {
  return [
    ...extractInlineMarkdownLinkTargets(content),
    ...extractUsedReferenceLinkTargets(content),
    ...extractHtmlLinkTargets(content),
  ];
}

export function extractMarkdownLinksOutsideCode(content: string): string[] {
  return extractMarkdownLinks(markdownProseOutsideCode(content));
}

export function extractInlineMarkdownLinksOutsideCode(content: string): string[] {
  return extractInlineMarkdownLinkTargets(markdownProseOutsideCode(content));
}

function markdownProseOutsideCode(content: string): string {
  const prose: string[] = [];
  let fence: MarkdownFence | undefined;
  let commentOpen = false;
  let inlineCodeDelimiter: string | undefined;
  let indentedCode = false;
  for (const line of content.split("\n")) {
    if (fence !== undefined) {
      if (closesMarkdownFence(line, fence)) fence = undefined;
      continue;
    }
    if (inlineCodeDelimiter === undefined && !commentOpen) {
      const opener = markdownFence(line);
      if (opener !== undefined) {
        fence = opener;
        continue;
      }
      if (isIndentedCodeLine(line)) {
        indentedCode = true;
        continue;
      }
    }
    if (indentedCode && line.trim() === "") continue;
    indentedCode = false;
    const visible = stripCommentsAndInlineCode(line, commentOpen, inlineCodeDelimiter);
    commentOpen = visible.commentOpen;
    inlineCodeDelimiter = visible.inlineCodeDelimiter;
    prose.push(visible.text);
  }
  return prose.join("\n");
}

function isIndentedCodeLine(line: string): boolean {
  const content = line.replace(/^(?: {0,3}>\s?)+/, "");
  return /^(?: {4}|\t)/.test(content);
}

function stripCommentsAndInlineCode(
  line: string,
  commentOpen: boolean,
  inlineCodeDelimiter: string | undefined,
): { text: string; commentOpen: boolean; inlineCodeDelimiter: string | undefined } {
  let text = "";
  let cursor = 0;
  let openComment = commentOpen;
  let codeDelimiter = inlineCodeDelimiter;
  while (cursor < line.length) {
    if (codeDelimiter !== undefined) {
      const end = line.indexOf(codeDelimiter, cursor);
      if (end === -1) return { text, commentOpen: openComment, inlineCodeDelimiter: codeDelimiter };
      text += " ";
      cursor = end + codeDelimiter.length;
      codeDelimiter = undefined;
      continue;
    }
    if (openComment) {
      const end = line.indexOf("-->", cursor);
      if (end === -1) return { text, commentOpen: true, inlineCodeDelimiter: codeDelimiter };
      text += " ";
      cursor = end + 3;
      openComment = false;
      continue;
    }
    if (line.startsWith("<!--", cursor)) {
      text += " ";
      cursor += 4;
      openComment = true;
      continue;
    }
    if (line[cursor] === "`") {
      const delimiter = backtickRun(line, cursor);
      const end = line.indexOf(delimiter, cursor + delimiter.length);
      text += " ";
      if (end === -1) return { text, commentOpen: openComment, inlineCodeDelimiter: delimiter };
      cursor = end + delimiter.length;
      continue;
    }
    text += line[cursor] ?? "";
    cursor += 1;
  }
  return { text, commentOpen: openComment, inlineCodeDelimiter: codeDelimiter };
}

function extractInlineMarkdownLinkTargets(content: string): string[] {
  const links: string[] = [];
  let cursor = 0;
  while (cursor < content.length) {
    const opener = content.indexOf("](", cursor);
    if (opener === -1) break;
    if (!hasInlineMarkdownLinkLabel(content, opener)) {
      cursor = opener + 2;
      continue;
    }
    const end = closingMarkdownLinkParenthesis(content, opener + 2);
    if (end === -1) break;
    const target = parseMarkdownLinkDestination(content.slice(opener + 2, end));
    if (target !== "") links.push(target);
    cursor = end + 1;
  }
  return links;
}

function hasInlineMarkdownLinkLabel(content: string, opener: number): boolean {
  const labelStart = openingMarkdownLinkLabel(content, opener);
  if (labelStart === -1 || isEscapedMarkdownCharacter(content, opener) || isMarkdownImage(content, labelStart)) {
    return false;
  }
  return validMarkdownLinkLabel(content, labelStart, opener);
}

function validMarkdownLinkLabel(content: string, labelStart: number, labelEnd: number): boolean {
  let depth = 0;
  for (let index = labelStart + 1; index < labelEnd; index += 1) {
    if (isEscapedMarkdownCharacter(content, index)) continue;
    if (content[index] === "[") {
      depth += 1;
      continue;
    }
    if (content[index] === "]") {
      if (depth === 0) return false;
      depth -= 1;
    }
  }
  return depth === 0;
}

function openingMarkdownLinkLabel(content: string, labelEnd: number): number {
  let nestedLabelDepth = 0;
  for (let index = labelEnd - 1; index >= 0; index -= 1) {
    if (isEscapedMarkdownCharacter(content, index)) continue;
    if (content[index] === "]") {
      nestedLabelDepth += 1;
      continue;
    }
    if (content[index] === "[") {
      if (nestedLabelDepth === 0) return index;
      nestedLabelDepth -= 1;
    }
  }
  return -1;
}

function isMarkdownImage(content: string, labelStart: number): boolean {
  const marker = labelStart - 1;
  return marker >= 0 && content[marker] === "!" && !isEscapedMarkdownCharacter(content, marker);
}

function isEscapedMarkdownCharacter(content: string, index: number): boolean {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && content[cursor] === "\\"; cursor -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function closingMarkdownLinkParenthesis(content: string, start: number): number {
  let depth = 0;
  for (let index = start; index < content.length; index += 1) {
    const char = content[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")" && depth === 0) return index;
    if (char === ")") depth -= 1;
  }
  return -1;
}

function extractUsedReferenceLinkTargets(content: string): string[] {
  const definitions = referenceDefinitions(content);
  if (definitions.size === 0) return [];
  const prose = content.replace(/^\s*\[[^\]]+\]:\s+.+?\s*$/gm, "");
  const labels = referenceLinkLabels(prose);
  return [...labels].flatMap((label) => {
    const target = definitions.get(label);
    return target === undefined ? [] : [target];
  });
}

function referenceLinkLabels(prose: string): Set<string> {
  const labels = new Set<string>();
  let cursor = 0;
  while (cursor < prose.length) {
    const labelStart = prose.indexOf("[", cursor);
    if (labelStart === -1) break;
    cursor = collectReferenceLinkLabel(prose, labelStart, labels);
  }
  return labels;
}

function collectReferenceLinkLabel(prose: string, labelStart: number, labels: Set<string>): number {
  const labelEnd = closingMarkdownLinkLabel(prose, labelStart);
  if (labelEnd === -1) return labelStart + 1;
  const reference = referenceLinkAt(prose, labelEnd + 1);
  if (isEscapedMarkdownCharacter(prose, labelStart) || isMarkdownImage(prose, labelStart)) {
    return reference?.end ?? labelEnd + 1;
  }
  const label = prose.slice(labelStart + 1, labelEnd);
  if (reference !== undefined) {
    labels.add(normalizeReferenceLabel(reference.label === "" ? label : reference.label));
    return reference.end;
  }
  if (/^\s*(?:\[|\()/.exec(prose.slice(labelEnd + 1)) === null) labels.add(normalizeReferenceLabel(label));
  return labelEnd + 1;
}

function closingMarkdownLinkLabel(content: string, start: number): number {
  for (let index = start + 1; index < content.length; index += 1) {
    if (content[index] === "\\") {
      index += 1;
      continue;
    }
    if (content[index] === "]") return index;
  }
  return -1;
}

function referenceLinkAt(content: string, start: number): { label: string; end: number } | undefined {
  let cursor = start;
  while (/\s/.test(content[cursor] ?? "")) cursor += 1;
  if (content[cursor] !== "[") return undefined;
  const end = closingMarkdownLinkLabel(content, cursor);
  return end === -1 ? undefined : { label: content.slice(cursor + 1, end), end: end + 1 };
}

function referenceDefinitions(content: string): Map<string, string> {
  const definitions = new Map<string, string>();
  for (const match of content.matchAll(/^\s*\[([^\]]+)\]:\s+(.+?)\s*$/gm)) {
    const target = parseReferenceLinkDestination(match[2]);
    if (target !== "") definitions.set(normalizeReferenceLabel(match[1] ?? ""), target);
  }
  return definitions;
}

function normalizeReferenceLabel(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function parseReferenceLinkDestination(raw: string | undefined): string {
  if (raw === undefined) return "";
  let destination = raw.trim();
  if (destination.startsWith("<")) {
    const end = destination.indexOf(">");
    return end === -1 ? "" : destination.slice(1, end).trim();
  }
  const titleOffset = destination.search(/\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/);
  if (titleOffset !== -1) destination = destination.slice(0, titleOffset).trim();
  return destination.split(/\s+/)[0] ?? "";
}

function extractHtmlLinkTargets(content: string): string[] {
  const targets: string[] = [];
  for (const match of content.matchAll(/\bhref\s*=\s*(["'])([^"']+)\1/gi)) {
    const target = match[2]?.trim();
    if (target !== undefined && target !== "") targets.push(target);
  }
  return targets;
}

function parseMarkdownLinkDestination(raw: string | undefined): string {
  if (raw === undefined) {
    return "";
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    return end === -1 ? "" : trimmed.slice(1, end);
  }
  const whitespace = trimmed.search(/\s/);
  return (whitespace === -1 ? trimmed : trimmed.slice(0, whitespace)).replace(/\\([()])/g, "$1");
}

export function bundleLinksRelativeToDocument(body: string, documentPath: string): string {
  let fence: MarkdownFence | undefined;
  return body
    .split("\n")
    .map((line) => {
      if (fence !== undefined) {
        if (closesMarkdownFence(line, fence)) fence = undefined;
        return line;
      }
      const opener = markdownFence(line);
      if (opener !== undefined) {
        fence = opener;
        return line;
      }
      return bundleLinksRelativeToDocumentLine(line, documentPath);
    })
    .join("\n");
}

interface MarkdownFence {
  character: "`" | "~";
  length: number;
}

function markdownFence(line: string): MarkdownFence | undefined {
  const match = /^(?: {0,3})(`{3,}|~{3,})/.exec(line);
  if (match === null) return undefined;
  const marker = match[1] ?? "```";
  return { character: marker[0] as "`" | "~", length: marker.length };
}

function closesMarkdownFence(line: string, fence: MarkdownFence): boolean {
  const marker = fence.character === "`" ? "`" : "~";
  return new RegExp(`^(?: {0,3})${marker}{${String(fence.length)},}\\s*$`).test(line);
}

function bundleLinksRelativeToDocumentLine(line: string, documentPath: string): string {
  let normalized = "";
  let cursor = 0;
  while (cursor < line.length) {
    const opener = line.indexOf("`", cursor);
    if (opener === -1) return normalized + normalizeBundleLinkTargets(line.slice(cursor), documentPath);
    normalized += normalizeBundleLinkTargets(line.slice(cursor, opener), documentPath);
    const delimiter = backtickRun(line, opener);
    const closer = line.indexOf(delimiter, opener + delimiter.length);
    if (closer === -1) return normalized + line.slice(opener);
    normalized += line.slice(opener, closer + delimiter.length);
    cursor = closer + delimiter.length;
  }
  return normalized;
}

function backtickRun(line: string, start: number): string {
  let end = start;
  while (line[end] === "`") end += 1;
  return line.slice(start, end);
}

function normalizeBundleLinkTargets(text: string, documentPath: string): string {
  return text.replace(
    /\]\((\/?(?:sources|concepts|references)\/[A-Za-z0-9._~/%+-]+\.md(?:#[^)\s]*)?)(\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\)/g,
    (_, target: string, title: string | undefined) => {
      const [path, fragment] = target.split("#", 2);
      const canonicalPath = path?.replace(/^\//, "") ?? "";
      const relative = posix.relative(posix.dirname(documentPath), canonicalPath);
      return `](${relative}${fragment === undefined ? "" : `#${fragment}`}${title ?? ""})`;
    },
  );
}

export function extractBundleCitations(text: string): string[] {
  const citations: string[] = [];
  for (const mention of extractBundleCitationMentions(text)) {
    if (!citations.includes(mention.path)) {
      citations.push(mention.path);
    }
  }
  return citations;
}

const BUNDLE_CITATION_MENTION_PATTERN =
  /(?:(?:\.\.\/)+|\.\/|\/|\b)((?:sources|concepts|references)\/[A-Za-z0-9._~/%+-]+\.md)\b/g;

export function extractBundleCitationMentions(text: string): { path: string; raw: string }[] {
  const mentions: { path: string; raw: string }[] = [];
  for (const match of text.matchAll(BUNDLE_CITATION_MENTION_PATTERN)) {
    const path = match[1] ?? "";
    const raw = match[0];
    if (!isBundleCitation(path)) {
      continue;
    }
    if (!mentions.some((mention) => mention.raw === raw && mention.path === path)) {
      mentions.push({ path, raw });
    }
  }
  return mentions;
}

export function normalizeBundleCitationPath(target: string): string | undefined {
  const withoutFragment = target.split("#", 1)[0] ?? "";
  if (withoutFragment === "") return undefined;
  if (isBundleCitation(withoutFragment)) return withoutFragment;
  const rootRelative = /^\/((?:sources|concepts|references)\/[A-Za-z0-9._~/%+-]+\.md)$/.exec(withoutFragment);
  if (rootRelative?.[1] !== undefined) return rootRelative[1];
  const parentRelative = /^(?:\.\.\/)+((?:sources|concepts|references)\/[A-Za-z0-9._~/%+-]+\.md)$/.exec(
    withoutFragment,
  );
  if (parentRelative?.[1] !== undefined) return parentRelative[1];
  const dotRelative = /^\.\/((?:sources|concepts|references)\/[A-Za-z0-9._~/%+-]+\.md)$/.exec(withoutFragment);
  return dotRelative?.[1];
}

/** Resolves an internal Markdown target from the containing Bundle document. */
export function resolveBundleLinkTarget(documentPath: string, target: string): string | undefined {
  const withoutFragment = target.split("#", 1)[0] ?? "";
  if (withoutFragment === "" || isExternalLink(withoutFragment)) return undefined;
  const decoded = safelyDecodePath(withoutFragment);
  if (decoded === undefined) return undefined;
  const resolved = decoded.startsWith("/")
    ? posix.normalize(decoded.slice(1))
    : posix.normalize(posix.join(posix.dirname(documentPath), decoded));
  return isBundleCitation(resolved) ? resolved : undefined;
}

/**
 * Projects direct canonical source dependencies from source frontmatter and Markdown
 * links. Markdown targets are resolved relative to the containing Bundle document.
 */
export function extractSourceDependencies(
  documentPath: string,
  frontmatter: Record<string, unknown>,
  body: string,
): SourceDependency[] {
  const relations = new Map<string, Set<EvidenceRelation>>();
  collectFrontmatterSourceDependencies(relations, frontmatter.source_paths, "frontmatter_source_paths");
  collectFrontmatterSourceDependencies(relations, frontmatter.sources, "legacy_sources");
  for (const target of extractMarkdownLinksOutsideCode(body)) {
    const sourcePath = resolveBundleLinkTarget(documentPath, target);
    if (sourcePath?.startsWith("sources/")) addSourceDependency(relations, sourcePath, "markdown_citation");
  }
  return [...relations.entries()]
    .map(([path, kinds]) => ({ path, relations: [...kinds].sort((left, right) => left.localeCompare(right)) }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function collectFrontmatterSourceDependencies(
  dependencies: Map<string, Set<EvidenceRelation>>,
  value: unknown,
  relation: EvidenceRelation,
): void {
  if (!Array.isArray(value)) return;
  for (const candidate of value) {
    const sourcePath = normalizeBundleCitationPath(String(candidate));
    if (sourcePath?.startsWith("sources/")) addSourceDependency(dependencies, sourcePath, relation);
  }
}

function addSourceDependency(
  dependencies: Map<string, Set<EvidenceRelation>>,
  path: string,
  relation: EvidenceRelation,
): void {
  const existing = dependencies.get(path) ?? new Set<EvidenceRelation>();
  existing.add(relation);
  dependencies.set(path, existing);
}

function safelyDecodePath(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

export function isExternalLink(target: string): boolean {
  return target.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(target);
}

export function isBundleCitation(citation: string): boolean {
  return (
    /^(?:sources|concepts|references)\/[A-Za-z0-9._~/%+-]+\.md$/.test(citation) && !citation.split("/").includes("..")
  );
}

export function extractTitle(content: string, path: string): string {
  const heading = /^#\s*(.*)$/m.exec(content)?.[1]?.trim();
  return heading === undefined || heading === "" ? titleFromPath(path) : heading;
}

export function titleFromPath(path: string): string {
  return basename(path, extname(path))
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function firstPlainLine(content: string): string {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("---")) {
      continue;
    }
    return stripMarkdown(line).slice(0, 160);
  }
  return "";
}

export function normalizeSourceBody(content: string): string {
  return content.replace(/\r\n?/g, "\n");
}

function stripMarkdown(line: string): string {
  return line
    .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
    .replace(/[*_`]/g, "")
    .trim();
}
