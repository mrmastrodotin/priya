import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PDFLoader } from "@langchain/community/document_loaders/fs/pdf";
import { DocxLoader } from "@langchain/community/document_loaders/fs/docx";
import { PPTXLoader } from "@langchain/community/document_loaders/fs/pptx";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { OllamaEmbeddings } from "@langchain/ollama";
import { config, dataRoot, root } from "./config.js";
import { cosine, validateEmbedding } from "./embeddings.js";
import type { MemoryStore } from "./memory.js";

const execFileAsync = promisify(execFile);
const TEXT_EXTS = new Set([".txt", ".md", ".markdown", ".csv", ".log"]);
const MARKITDOWN_EXTS = new Set([
  ".pdf", ".docx", ".pptx", ".xlsx", ".xls", ".png", ".jpg", ".jpeg", ".webp", ".bmp",
]);
const OCR_EXTS = new Set(MARKITDOWN_EXTS);
const MD_BRIDGE = path.resolve(root, "apps/gateway/scripts/convert_document.py");
const CONVERSION_PREFIX = "PRIYA_CONVERSION ";
const EMBED_BATCH_SIZE = 32;

export function isSupportedDocument(name: string): boolean {
  const ext = path.extname(name).toLowerCase();
  return TEXT_EXTS.has(ext) || MARKITDOWN_EXTS.has(ext);
}

interface Conversion {
  text: string;
  warnings: string[];
  ocr: boolean;
  conversionStatus: string;
}

function localOcrHost(host: string): void {
  const url = new URL(host);
  if (!["http:", "https:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase()) ||
      url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("OCR requires an http(s) localhost or loopback Ollama origin");
  }
}

async function loadViaMarkItDown(file: string): Promise<Conversion> {
  const args = ["-I", MD_BRIDGE, file];
  const possibleOcr = config.docOcr && OCR_EXTS.has(path.extname(file).toLowerCase());
  if (config.docOcr) {
    localOcrHost(config.ollamaHost);
    args.push("--ollama-host", config.ollamaHost, "--model", config.docOcrModel || config.ollamaModel);
  } else {
    args.push("--no-ocr");
  }
  const { stdout, stderr } = await execFileAsync(config.docPython, args, {
    cwd: root,
    timeout: config.docConvertTimeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  const warnings: string[] = [];
  let status: string | undefined;
  let reportedOcr = false;
  for (const line of stderr.split(/\r?\n/).filter((line) => line.trim())) {
    if (line.startsWith(CONVERSION_PREFIX)) {
      try {
        const metadata = JSON.parse(line.slice(CONVERSION_PREFIX.length)) as {
          warnings?: unknown; ocr?: unknown; conversionStatus?: unknown;
        };
        if (Array.isArray(metadata.warnings)) {
          warnings.push(...metadata.warnings.filter((value): value is string => typeof value === "string"));
        }
        reportedOcr = metadata.ocr === true;
        if (typeof metadata.conversionStatus === "string") status = metadata.conversionStatus;
      } catch {
        warnings.push("Converter metadata was unreadable; conversion coverage is unverified.");
      }
    } else {
      warnings.push(`Converter diagnostic: ${line.trim().slice(0, 1000)}`);
    }
  }
  if (possibleOcr) {
    warnings.push("Vision OCR is unverified and may invent or omit text. Check it against the original document.");
    warnings.push("OCR conversion coverage is unverified; the converter may silently skip images or pages.");
  }
  return {
    text: stdout,
    warnings: [...new Set(warnings)],
    ocr: possibleOcr || reportedOcr,
    conversionStatus: possibleOcr || reportedOcr ? "ocr-unverified" : status || "markitdown",
  };
}

async function loadWithLangChain(file: string, ext: string): Promise<string> {
  let docs: Array<{ pageContent: string }>;
  if (ext === ".pdf") docs = await new PDFLoader(file).load();
  else if (ext === ".docx") docs = await new DocxLoader(file).load();
  else if (ext === ".pptx") docs = await new PPTXLoader(file).load();
  else throw new Error(`no fallback loader for "${ext}"; MarkItDown is required for this format`);
  return docs.map((doc) => doc.pageContent).join("\n\n");
}

export async function convertDocumentText(file: string): Promise<Conversion> {
  const ext = path.extname(file).toLowerCase();
  if (TEXT_EXTS.has(ext)) {
    return { text: fs.readFileSync(file, "utf8"), warnings: [], ocr: false, conversionStatus: "text" };
  }
  try {
    return await loadViaMarkItDown(file);
  } catch (err) {
    const failure = err as { stderr?: string; message?: string; code?: string | number };
    const message = String(failure.stderr || failure.message || err);
    if (message.includes("markitdown is not installed") || failure.code === "ENOENT") {
      return {
        text: await loadWithLangChain(file, ext),
        warnings: ["MarkItDown is unavailable; the LangChain text fallback was used. Scans and embedded images may be omitted."],
        ocr: false,
        conversionStatus: "langchain-fallback",
      };
    }
    throw new Error(message.trim().split("\n").slice(-3).join(" ").slice(0, 1000));
  }
}

function hasDocumentContent(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const value = line.trim();
    return /[\p{L}\p{N}]/u.test(value) &&
      !/^#{0,6}\s*(?:Page|Slide)\s+\d+\s*#*$/i.test(value) &&
      !/^\s*<!--\s*(?:Page|Slide)\s+(?:number[:\s]*)?\d+\s*-->\s*$/i.test(value) &&
      !/^\*?\[?(?:Image OCR|End OCR|No text could be extracted from this page|Error processing page\b.*)\]?\*?$/i.test(value) &&
      !/^!\[[^\]]*\]\([^)]*\)$/.test(value);
  });
}

const splitter = new RecursiveCharacterTextSplitter({ chunkSize: 800, chunkOverlap: 150 });
const embeddings = new OllamaEmbeddings({
  model: config.embedModel,
  baseUrl: config.ollamaHost,
  maxRetries: 0,
  fetch: (input, init) => globalThis.fetch(input, init),
  truncate: false,
});

async function embedChunks(chunks: string[]): Promise<Float32Array[]> {
  const vectors: Float32Array[] = [];
  let dimensions = config.embedModel === "all-minilm:l6-v2" ? 384 : 0;
  for (let start = 0; start < chunks.length; start += EMBED_BATCH_SIZE) {
    const batch = chunks.slice(start, start + EMBED_BATCH_SIZE);
    const response = await embeddings.embedDocuments(batch);
    if (!Array.isArray(response) || response.length !== batch.length) {
      throw new Error(`embedding count mismatch at chunk ${start}: expected ${batch.length}, received ${response?.length ?? 0}`);
    }
    for (const values of response) {
      if (!Array.isArray(values) || values.length === 0 ||
          (dimensions !== 0 && values.length !== dimensions) ||
          values.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
        throw new Error(`invalid embedding count, dimension or finite values at chunk ${vectors.length}`);
      }
      dimensions ||= values.length;
      const vector = new Float32Array(values);
      validateEmbedding(vector, dimensions);
      vectors.push(vector);
    }
  }
  return vectors;
}

export interface IngestResult {
  id: number;
  name: string;
  chunks: number;
  totalChunks: number;
  indexedChunks: number;
  warnings: string[];
  ocr: boolean;
  conversionStatus: string;
  preview: string;
}

export async function ingestDocument(
  memory: MemoryStore,
  name: string,
  buffer: Buffer,
  log: (msg: string) => void,
): Promise<IngestResult> {
  if (!isSupportedDocument(name)) {
    throw new Error("unsupported document type; use pdf, docx, pptx, xlsx, images, txt or md");
  }
  const ext = path.extname(name).toLowerCase();
  const safeName = name.replace(/[^\p{L}\p{M}\p{N} ()'"._-]/gu, "").slice(0, 120) || `document${ext}`;
  const libraryDir = path.resolve(dataRoot, "documents");
  fs.mkdirSync(libraryDir, { recursive: true });
  const uploadDir = path.join(libraryDir, randomUUID());
  fs.mkdirSync(uploadDir);
  const file = path.join(uploadDir, `source${ext}`);
  try {
    fs.writeFileSync(file, buffer, { flag: "wx" });
    const converted = await convertDocumentText(file);
    const text = converted.text.replace(/\r\n?/g, "\n");
    if (!hasDocumentContent(text)) {
      throw new Error("no extractable text found; empty page scaffolding is not indexed. Check scans against the original and confirm local OCR availability");
    }
    const chunks = (await splitter.splitText(text)).map((chunk) => chunk.trim()).filter(Boolean);
    if (chunks.length > config.docMaxChunks) {
      throw new Error(`document has ${chunks.length} chunks; DOC_MAX_CHUNKS permits ${config.docMaxChunks}. Nothing was indexed; split the document or explicitly raise the limit`);
    }
    if (!chunks.length) throw new Error("no extractable text found; nothing was indexed");
    log(`document: "${safeName}" → ${text.length} chars → ${chunks.length} chunks; embedding in batches of ${EMBED_BATCH_SIZE}`);
    const vectors = await embedChunks(chunks);
    const docId = memory.transaction(() => {
      const id = memory.addDocument(safeName, file, chunks.length, {
        warnings: converted.warnings,
        ocr: converted.ocr,
        totalChunks: chunks.length,
        conversionStatus: converted.conversionStatus,
      });
      chunks.forEach((chunk, index) => memory.addDocChunk(id, index, chunk, vectors[index], config.embedModel));
      return id;
    });
    return {
      id: docId,
      name: safeName,
      chunks: chunks.length,
      totalChunks: chunks.length,
      indexedChunks: chunks.length,
      warnings: converted.warnings,
      ocr: converted.ocr,
      conversionStatus: converted.conversionStatus,
      preview: chunks[0].slice(0, 200),
    };
  } catch (err) {
    try {
      fs.rmSync(uploadDir, { recursive: true, force: true });
    } catch (cleanupError) {
      log(`document: failed upload cleanup for ${path.basename(uploadDir)}: ${String(cleanupError)}`);
    }
    throw err;
  }
}

export interface DocumentChunk {
  id: number;
  docId: number;
  name: string;
  index: number;
  text: string;
  score: number;
  source: string;
  warnings: string[];
  ocr: boolean;
}

export interface DocumentRecallOptions {
  docId?: number | null;
  k?: number;
  minScore?: number;
  model?: string;
  allowOverview?: boolean;
}

export function retrieveDocChunks(
  memory: MemoryStore,
  queryText: string,
  queryEmbedding: Float32Array | null,
  options: DocumentRecallOptions = {},
): DocumentChunk[] {
  const k = options.k ?? config.docRecallChunks;
  const minScore = options.minScore ?? config.docRecallMinSim;
  if (!Number.isSafeInteger(k) || k < 1 || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
    throw new Error("invalid document recall limit or score threshold");
  }
  const model = options.model ?? config.embedModel;
  const validQuery = queryEmbedding && queryEmbedding.length > 0 &&
    queryEmbedding.every(Number.isFinite) && queryEmbedding.some((value) => value !== 0)
    ? queryEmbedding : null;
  const metadata = new Map<number, ReturnType<MemoryStore["getDocument"]>>();
  const attachMetadata = (chunk: { id: number; docId: number; name: string; index: number; text: string; score: number }): DocumentChunk => {
    if (!metadata.has(chunk.docId)) metadata.set(chunk.docId, memory.getDocument(chunk.docId));
    const doc = metadata.get(chunk.docId);
    return {
      ...chunk,
      source: `document:${chunk.docId}#chunk:${chunk.index}`,
      warnings: doc?.warnings ?? [],
      ocr: doc?.ocr ?? false,
    };
  };
  const matches = memory.docCandidates(queryText, validQuery, options.docId, Math.max(k * 3, 12), model)
    .map((candidate) => {
      const vector = candidate.embedding;
      const compatible = validQuery && vector && candidate.embeddingModel === model &&
        vector.length === validQuery.length && vector.every(Number.isFinite);
      const semantic = compatible ? cosine(validQuery, vector) : 0;
      return { candidate, semantic, score: 0.65 * Math.max(0, semantic) + 0.35 * candidate.kw };
    })
    .filter(({ candidate, semantic }) => candidate.kw > 0 || (semantic > 0 && semantic >= minScore))
    .sort((a, b) => Number(Boolean(b.candidate.exact)) - Number(Boolean(a.candidate.exact)) || b.score - a.score || a.candidate.docId - b.candidate.docId || a.candidate.index - b.candidate.index)
    .slice(0, k)
    .map(({ candidate, score }) => attachMetadata({
      id: candidate.id, docId: candidate.docId, name: candidate.name,
      index: candidate.index, text: candidate.text, score,
    }));
  if (matches.length || !options.allowOverview || options.docId == null) return matches;
  const doc = memory.getDocument(options.docId);
  if (!doc) return [];
  return memory.docChunksFor(options.docId).slice(0, k).map((chunk) => attachMetadata({
    id: chunk.id, docId: options.docId as number, name: doc.name,
    index: chunk.index, text: chunk.text, score: 0,
  }));
}
