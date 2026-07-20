import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, readdir, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import {
  AnthropicProvider,
  createKnowledgeBase,
  openKnowledgeBase,
  KnowledgeBase,
  ConfigurationError,
  DefaultSourceParser,
  FilesystemBundleStore,
  OpenAIProvider,
  ParserError,
  StaleIndexError,
} from "../dist/index.js";

export { StaleIndexError };
import { setUrlHostResolverForTesting, setUrlRequesterForTesting } from "../dist/infrastructure/parsers/url.js";

setUrlHostResolverForTesting(async (hostname) =>
  hostname === "metadata.attacker.example" ? ["169.254.169.254"] : ["93.184.216.34"],
);

export async function tempRoot() {
  return await mkdtemp(join(tmpdir(), "llm-wiki-sdk-"));
}

export function revisionSearch(results = []) {
  let revision;
  const publications = [];
  return {
    publications,
    async publish(publication) {
      revision = publication.revision;
      publications.push(publication.documents);
    },
    async activeRevision() {
      return revision;
    },
    async search(query, options) {
      return typeof results === "function" ? await results(query, options) : results;
    },
  };
}

export function wrappingBundleStore(store, commit) {
  return {
    root: store.root,
    init: () => store.init(),
    snapshot: () => store.snapshot(),
    read: (path) => store.read(path),
    exists: (path) => store.exists(path),
    listMarkdownPaths: () => store.listMarkdownPaths(),
    commit: async (request) => await commit(request),
    markIndexPublished: (revision) => store.markIndexPublished(revision),
    readProjection: (path) => store.readProjection(path),
    writeProjection: (path, content) => store.writeProjection(path, content),
    activateProjection: (path, content, revision) => store.activateProjection(path, content, revision),
    projectionExists: (path) => store.projectionExists(path),
    exportTo: (path, includeCache) => store.exportTo(path, includeCache),
  };
}

export async function withUrlRequester(routes, run) {
  const restore = setUrlRequesterForTesting(async (url) => {
    const route = routes[url.toString()];
    assert.notEqual(route, undefined);
    if (route.error !== undefined) {
      throw route.error;
    }
    const bytes = typeof route.body === "string" ? Buffer.from(route.body) : route.body;
    return {
      status: route.status ?? 200,
      headers: {
        get: (name) => {
          const lower = name.toLowerCase();
          if (lower === "content-type") {
            return route.contentType ?? null;
          }
          if (lower === "content-length") {
            return String(bytes.byteLength);
          }
          return null;
        },
      },
      body: bytes,
    };
  });
  try {
    return await run();
  } finally {
    restore();
  }
}

export function pdfFixture(text) {
  const escaped = text.replaceAll("\\\\", "\\\\\\\\").replaceAll("(", "\\\\(").replaceAll(")", "\\\\)");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${`BT /F1 24 Tf 72 720 Td (${escaped}) Tj ET`.length} >>\nstream\nBT /F1 24 Tf 72 720 Td (${escaped}) Tj ET\nendstream`,
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "binary");
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipFixture(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBuffer = Buffer.from(name);
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const checksum = crc32(data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuffer.length, 26);
    localParts.push(localHeader, nameBuffer, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuffer.length, 28);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuffer);

    offset += localHeader.length + nameBuffer.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

export function docxFixture() {
  return zipFixture([
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    ],
    [
      "word/document.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Operations Handbook</w:t></w:r></w:p>
    <w:p><w:r><w:t>DOCX content says cobalt renewal owners coordinate launch readiness.</w:t></w:r></w:p>
  </w:body>
</w:document>`,
    ],
  ]);
}

export function pptxFixture() {
  return zipFixture([
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
    ],
    [
      "ppt/presentation.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId2"/>
  </p:sldIdLst>
</p:presentation>`,
    ],
    [
      "ppt/_rels/presentation.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>`,
    ],
    ["ppt/slides/slide1.xml", slideXml(["Quarterly Roadmap", "PPTX slide one says helios onboarding starts in July."])],
    [
      "ppt/slides/slide2.xml",
      slideXml(["Customer Enablement", "PPTX slide two says iris renewal training is searchable."]),
    ],
  ]);
}

function slideXml(lines) {
  const paragraphs = lines.map((line) => `<a:p><a:r><a:t>${line}</a:t></a:r></a:p>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp><p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs}</p:txBody></p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`;
}

export {
  test,
  assert,
  mkdtemp,
  readFile,
  writeFile,
  readdir,
  mkdir,
  rm,
  dirname,
  join,
  resolve,
  fileURLToPath,
  tmpdir,
  AnthropicProvider,
  createKnowledgeBase,
  openKnowledgeBase,
  KnowledgeBase,
  ConfigurationError,
  DefaultSourceParser,
  FilesystemBundleStore,
  OpenAIProvider,
  ParserError,
  setUrlHostResolverForTesting,
  setUrlRequesterForTesting,
};
