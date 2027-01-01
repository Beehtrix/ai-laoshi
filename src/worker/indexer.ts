// 本地检索索引：中文双字 BM25 + 英文标识 / 数字单位 + 表头 / 邻句 / 否定 / 定义 / 反例重排
import type { Chunk, SearchHit, SearchResponse } from '../lib/types';
import { tokenize, normalizeIdentifierKey } from '../lib/tokenize.ts';
import {
  analyzeQuery,
  CHAPTER_TOP_K,
  stripQuestionWords,
  offlineTerms,
  isSpecificTerm,
  detectTableHeader,
  fuseWithVectorModule,
  isCounterexampleSentence,
  isDefinitionSentence,
  lexicalSearchResponse,
  locateNegations,
  resolveRetrievalMode,
  RETRIEVAL_TOP_K,
  splitSentencesWithOffsets,
  type QueryAnalysis,
  type VectorModule,
} from '../lib/retrieval.ts';

export { tokenize };

interface ChunkRecord {
  chunk: Chunk;
  docId: string;
  tf: Map<string, number>;
  tokens: Set<string>;
  anchors?: Set<string>;
  header?: string;
  len: number;
}

function looksTabular(text: string): boolean {
  const pipes = (text.match(/｜|\|/g) ?? []).length;
  const dots = (text.match(/ · /g) ?? []).length;
  const tabs = (text.match(/\t/g) ?? []).length;
  return pipes >= 2 || dots >= 2 || tabs >= 2;
}

function resolveDocHeader(chunks: Chunk[]): string | undefined {
  for (const chunk of chunks) {
    if (chunk.tableHeaders && chunk.tableHeaders.length > 0) {
      return chunk.tableHeaders.join(' ｜ ');
    }
    const detected = detectTableHeader(chunk.text);
    if (detected) return detected;
  }
  return undefined;
}

function resolveChunkHeader(chunk: Chunk, docHeader?: string): string | undefined {
  if (chunk.tableHeaders && chunk.tableHeaders.length > 0) {
    return chunk.tableHeaders.join(' ｜ ');
  }
  if (chunk.path !== undefined) return undefined;
  const own = detectTableHeader(chunk.text);
  if (own) return own;
  if (docHeader && looksTabular(chunk.text)) return docHeader;
  return undefined;
}

export class Bm25Index {
  private postings = new Map<string, Map<string, number>>();
  private records = new Map<string, ChunkRecord>();
  private docChunks = new Map<string, string[]>();
  private totalLen = 0;

  addDoc(docId: string, chunks: Chunk[]): void {
    this.removeDoc(docId);
    const sorted = [...chunks].sort(
      (a, b) => a.order - b.order || a.start - b.start || a.id.localeCompare(b.id),
    );
    const docHeader = resolveDocHeader(sorted);
    const ids: string[] = [];
    for (const chunk of sorted) {
      const header = resolveChunkHeader(chunk, docHeader);
      const tf = new Map<string, number>();
      for (const token of tokenize(`${chunk.heading}\n${chunk.text}`)) {
        tf.set(token, (tf.get(token) ?? 0) + 1);
      }
      if (header) {
        for (const token of tokenize(header)) {
          if (!tf.has(token)) tf.set(token, 1);
        }
      }
      const tokens = new Set(tf.keys());
      const len = chunk.text.length + (header && !chunk.text.includes(header) ? header.length : 0);
      const record: ChunkRecord = {
        chunk,
        docId,
        tf,
        anchors: new Set(tokenize([chunk.heading, ...(chunk.terms ?? [])].join(' '))),
        tokens,
        header,
        len,
      };
      this.records.set(chunk.id, record);
      this.totalLen += len;
      ids.push(chunk.id);
      for (const [token, count] of tf) {
        let posting = this.postings.get(token);
        if (!posting) {
          posting = new Map();
          this.postings.set(token, posting);
        }
        posting.set(chunk.id, count);
      }
    }
    this.docChunks.set(docId, ids);
  }

  removeDoc(docId: string): void {
    const ids = this.docChunks.get(docId);
    if (!ids) return;
    const idSet = new Set(ids);
    for (const id of ids) {
      const record = this.records.get(id);
      if (record) this.totalLen -= record.len;
      this.records.delete(id);
    }
    for (const [token, posting] of this.postings) {
      for (const id of idSet) posting.delete(id);
      if (posting.size === 0) this.postings.delete(token);
    }
    this.docChunks.delete(docId);
  }

  private neighborsOf(record: ChunkRecord): { prev?: Chunk; next?: Chunk } {
    const ids = this.docChunks.get(record.docId);
    if (!ids) return {};
    const index = ids.indexOf(record.chunk.id);
    return {
      prev: index > 0 ? this.records.get(ids[index - 1])?.chunk : undefined,
      next: index >= 0 && index < ids.length - 1 ? this.records.get(ids[index + 1])?.chunk : undefined,
    };
  }

  private buildHit(
    cid: string,
    baseScore: number,
    analysis: QueryAnalysis,
    exactPhrase: boolean,
  ): SearchHit | null {
    const record = this.records.get(cid);
    if (!record) return null;
    const chunk = record.chunk;
    const textLower = chunk.text.toLowerCase();
    const sentences = splitSentencesWithOffsets(chunk.text);
    const matchedTerms = analysis.tokens.filter((token) => record.tokens.has(token));
    const coverage = analysis.tokens.length > 0 ? matchedTerms.length / analysis.tokens.length : 0;

    let bestIndex = -1;
    let bestHits = -1;
    sentences.forEach((sentence, index) => {
      const sentenceTokens = new Set(tokenize(sentence.text));
      const hits = analysis.tokens.reduce(
        (count, token) => count + (sentenceTokens.has(token) ? 1 : 0),
        0,
      );
      if (hits > bestHits) {
        bestHits = hits;
        bestIndex = index;
      }
    });
    if (sentences.length > 0 && bestIndex < 0) bestIndex = 0;

    const neighbors = this.neighborsOf(record);
    let prevSentence: string | undefined;
    let nextSentence: string | undefined;
    if (bestIndex > 0) {
      prevSentence = sentences[bestIndex - 1]?.text;
    } else if (neighbors.prev) {
      const prevSentences = splitSentencesWithOffsets(neighbors.prev.text);
      prevSentence = prevSentences[prevSentences.length - 1]?.text;
    }
    if (bestIndex >= 0 && bestIndex < sentences.length - 1) {
      nextSentence = sentences[bestIndex + 1]?.text;
    } else if (neighbors.next) {
      nextSentence = splitSentencesWithOffsets(neighbors.next.text)[0]?.text;
    }

    const neighborTokens = new Set(tokenize(`${prevSentence ?? ''}\n${nextSentence ?? ''}`));
    const neighborOverlap =
      analysis.tokens.length > 0
        ? analysis.tokens.filter((token) => neighborTokens.has(token)).length / analysis.tokens.length
        : 0;

    const definitionSentences = sentences.filter((sentence) => isDefinitionSentence(sentence.text));
    const counterSentences = sentences.filter((sentence) => isCounterexampleSentence(sentence.text));
    const negations = locateNegations(chunk.text);
    const definition = definitionSentences.length > 0;
    const counterexample = counterSentences.length > 0;
    const negation = negations.length > 0;
    const tableHeader = Boolean(record.header);

    let score = baseScore;
    if (exactPhrase) score += 1.4;
    score += coverage * 0.8;

    // 英文标识：完整标识（含下划线/连字符/驼峰紧排）优先，其次按子词命中
    for (const identifier of analysis.identifiers) {
      const key = normalizeIdentifierKey(identifier);
      const fullHit =
        record.tokens.has(identifier) ||
        (key.length > 0 && record.tokens.has(key)) ||
        textLower.includes(identifier);
      if (fullHit) {
        score += 1.1;
      } else {
        const parts = tokenize(identifier).filter((token) => token !== identifier && token !== key);
        if (parts.some((token) => record.tokens.has(token))) score += 0.35;
      }
    }

    // 数字与单位：同块且同句的数字 + 单位组合优先
    for (const pair of analysis.numberUnits) {
      const hasNumber = record.tokens.has(pair.number);
      if (pair.unit) {
        const hasUnit = record.tokens.has(pair.unit);
        if (hasNumber && hasUnit) {
          score += 1.2;
          const sameSentence = sentences.some((sentence) => {
            const tokens = new Set(tokenize(sentence.text));
            return tokens.has(pair.number) && tokens.has(pair.unit);
          });
          if (sameSentence) score += 0.4;
        } else if (hasNumber) {
          score += 0.15;
        }
      } else if (hasNumber) {
        score += 0.3;
      }
    }

    // 定义、反例、否定词
    if (analysis.asksDefinition && definition) score += 0.9;
    if (
      analysis.asksDefinition &&
      bestIndex >= 0 &&
      isDefinitionSentence(sentences[bestIndex]?.text ?? '')
    ) {
      score += 0.5;
    }
    if (analysis.asksCounterexample && counterexample) score += 1.2;
    if (analysis.negationTerms.length > 0) {
      const matchedNegations = analysis.negationTerms.filter(
        (term) => textLower.includes(term.toLowerCase()) || record.tokens.has(term.toLowerCase()),
      );
      if (matchedNegations.length > 0) score += 0.7 + Math.min(matchedNegations.length - 1, 2) * 0.15;
    }
    if (analysis.asksNegation && negation) score += 0.45;

    // 表头补充：表头词项命中加权
    if (record.header) {
      const headerTokens = new Set(tokenize(record.header));
      const headerHits = analysis.tokens.filter((token) => headerTokens.has(token)).length;
      if (headerHits > 0) {
        score += 0.5 + 0.3 * (headerHits / Math.max(1, analysis.tokens.length));
      }
      if (analysis.asksTable) score += 0.25;
    }

    const headingTokens = new Set(tokenize(chunk.heading));
    const headingHits = analysis.tokens.filter((token) => headingTokens.has(token)).length;
    if (headingHits > 0) {
      score += 3 * (headingHits / Math.max(1, analysis.tokens.length));
    }
    score += neighborOverlap * 0.35;

    return {
      chunkId: chunk.id,
      docId: record.docId,
      heading: chunk.heading,
      text: chunk.text,
      score,
      start: chunk.start,
      end: chunk.end,
      order: chunk.order,
      ...(record.header ? { tableHeader: record.header } : {}),
      ...(prevSentence ? { prevSentence } : {}),
      ...(nextSentence ? { nextSentence } : {}),
      signals: {
        definition,
        counterexample,
        negation,
        tableHeader,
        matchedNegations: negations,
      },
      matchedTerms,
    };
  }

  private extendChapter(
    primary: SearchHit[], analysis: QueryAnalysis, limit: number,
  ): SearchHit[] {
    const result = [...primary];
    const seen = new Set(primary.map(h => h.chunkId));
    const numbered = /^(?:方法|方案|步骤|途径|情况|类型|形式|做法|第)[一二三四五六七八九十百\d]+(?:种|类|步|法|式|条|个|[.、：:\s]|$)/;
    const max = Math.min(CHAPTER_TOP_K, primary.length + 4, limit);
    for (const hit of primary.slice(0, 4)) {
      const root = this.records.get(hit.chunkId)?.chunk;
      if (!root?.path || !root.level) continue;
      const path = root.path;
      const peers = numbered.test(root.heading);
      const addedHeadings = new Set<string>();
      for (const id of this.docChunks.get(hit.docId) ?? []) {
        if (result.length >= max) return result;
        const chunk = this.records.get(id)?.chunk;
        if (!chunk?.path || chunk.heading === root.heading || seen.has(id) || addedHeadings.has(chunk.heading)) continue;
        if (!path.every((h, i) => h === chunk.path![i])) continue;
        const child = chunk.path.length === path.length + 1 && chunk.path.at(-1) === root.heading;
        const peer = peers && chunk.level === root.level && chunk.path.length === path.length && numbered.test(chunk.heading);
        if (!child && !peer) continue;
        if (primary.some(h => h.docId === hit.docId && h.heading === chunk.heading)) continue;
        const supplemental = this.buildHit(id, 0, analysis, false);
        if (!supplemental) continue;
        seen.add(id);
        addedHeadings.add(chunk.heading);
        result.push({ ...supplemental, supplemental: true });
      }
    }
    return result;
  }

  private lexicalSearch(query: string, docIds: string[], requested?: number, expand = true): SearchHit[] {
    const allowed = new Set(docIds);
    if (allowed.size === 0 || (requested !== undefined && requested <= 0)) return [];
    const q = query.trim();
    if (!q) return [];
    const scopedIds: string[] = [];
    let totalLen = 0;
    for (const docId of allowed) {
      const ids = this.docChunks.get(docId);
      if (!ids) continue;
      for (const id of ids) {
        const record = this.records.get(id);
        if (!record) continue;
        scopedIds.push(id);
        totalLen += record.len;
      }
    }
    const N = scopedIds.length;
    if (N === 0) return [];
    const hierarchical = scopedIds.some(id => this.records.get(id)?.chunk.path !== undefined);
    const k = requested ?? (hierarchical ? CHAPTER_TOP_K : RETRIEVAL_TOP_K);
    const analysis = analyzeQuery(q, stripQuestionWords(q));
    if (analysis.tokens.length === 0 && analysis.compact.length < 2) return [];
    const avgLen = totalLen / N || 1;
    const k1 = 1.2;
    const b = 0.75;
    const bm25 = new Map<string, number>();

    for (const token of analysis.tokens) {
      const posting = this.postings.get(token);
      if (!posting) continue;
      let df = 0;
      for (const [cid] of posting) {
        const record = this.records.get(cid);
        if (record && allowed.has(record.docId)) df += 1;
      }
      if (df === 0) continue;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (const [cid, tf] of posting) {
        const record = this.records.get(cid);
        if (!record || !allowed.has(record.docId)) continue;
        const denom = tf + k1 * (1 - b + (b * record.len) / avgLen);
        bm25.set(cid, (bm25.get(cid) ?? 0) + idf * ((tf * (k1 + 1)) / denom));
      }
    }

    const exact = new Set<string>();
    if (analysis.compact.length >= 2) {
      for (const cid of scopedIds) {
        const record = this.records.get(cid);
        if (!record) continue;
        const hay = `${record.chunk.heading}\n${record.chunk.text}\n${record.header ?? ''}`.toLowerCase();
        const compactHay = hay.replace(/\s+/g, '');
        if (hay.includes(analysis.lower) || compactHay.includes(analysis.compact)) {
          exact.add(cid);
        }
      }
    }
    for (const cid of exact) {
      if (!bm25.has(cid)) bm25.set(cid, 0.05);
    }
    if (bm25.size === 0) return [];

    const prelim = [...bm25.entries()]
      .sort((a, b2) => b2[1] - a[1] || a[0].localeCompare(b2[0]))
      .slice(0, Math.max(24, k * 4));
    const poolIds = prelim.map(([cid]) => cid);
    const poolSet = new Set(poolIds);
    for (const cid of exact) {
      if (!poolSet.has(cid)) {
        poolIds.push(cid);
        poolSet.add(cid);
      }
    }

    const hits: SearchHit[] = [];
    for (const cid of poolIds) {
      const hit = this.buildHit(cid, bm25.get(cid) ?? 0, analysis, exact.has(cid));
      if (hit) hits.push(hit);
    }
    hits.sort(
      (a, b2) =>
        b2.score - a.score ||
        a.docId.localeCompare(b2.docId) ||
        (a.order ?? 0) - (b2.order ?? 0) ||
        a.chunkId.localeCompare(b2.chunkId),
    );
    return hierarchical && expand
      ? this.extendChapter(hits.slice(0, Math.min(6, k)), analysis, k)
      : hits.slice(0, k);
  }

  search(query: string, docIds: string[], k?: number): SearchHit[] {
    return this.lexicalSearch(query, docIds, k);
  }

  searchDetailed(query: string, docIds: string[], k?: number): SearchResponse {
    const hits = this.lexicalSearch(query, docIds, k);
    const response = lexicalSearchResponse(hits, resolveRetrievalMode(null));
    if (!hits.length) return response;
    const terms = offlineTerms(query);
    const ids = new Set(docIds);
    const specific = terms.filter(isSpecificTerm);
    let count = 0;
    for (const doc of ids) {
      const chunks = this.docChunks.get(doc) ?? [];
      count += chunks.length;
      if (chunks.some(id => specific.some(t => this.records.get(id)?.anchors?.has(t)))) return response;
    }
    // 缺词 df=0，仍以最大权重进入分母。分子只取一段，避免多处弱命中凑出答案。
    const weights = terms.map(term => {
      let df = 0;
      for (const id of this.postings.get(term)?.keys() ?? []) {
        const record = this.records.get(id);
        if (record && ids.has(record.docId)) df++;
      }
      return Math.log1p((count - df + 0.5) / (df + 0.5));
    });
    const total = weights.reduce((a, b) => a + b, 0);
    const enough = total > 0 && hits.slice(0, 6).some(hit => {
      const tokens = this.records.get(hit.chunkId)?.tokens;
      // 少量原句共享同一主语时，IDF 会把真实命中的权重压至接近零。
      // 只认同一段内的多数实词，不能跨段凑数，也不让一个通用词放行。
      const covered = specific.filter(t => tokens?.has(t)).length;
      if (count <= 6 && covered >= 4 && covered * 2 > terms.length) return true;
      return terms.reduce((n, t, i) => n + (tokens?.has(t) ? weights[i] : 0), 0) >= total * 0.34;
    });
    return enough ? response : { ...response, weakMatch: true };
  }

  async searchHybrid(
    query: string,
    docIds: string[],
    k = RETRIEVAL_TOP_K,
    vectorModule?: VectorModule | null,
  ): Promise<SearchResponse> {
    const info = resolveRetrievalMode(vectorModule);
    if (info.mode !== 'hybrid' || !vectorModule) {
      return this.searchDetailed(query, docIds, k);
    }
    const lexical = this.lexicalSearch(query, docIds, Math.max(k * 3, 24), false);
    return fuseWithVectorModule(query, lexical, docIds, vectorModule, k);
  }
}

// 学习本级检索索引注册表：每个学习本独立 BM25，同名文档/同词互不串本
export class NotebookBm25Index {
  private indexes = new Map<string, Bm25Index>();

  private requireNotebook(notebookId: string): string {
    if (typeof notebookId !== 'string' || notebookId.trim().length === 0) {
      throw new Error('缺少学习本标识');
    }
    return notebookId;
  }

  addDoc(notebookId: string, docId: string, chunks: Chunk[]): void {
    const id = this.requireNotebook(notebookId);
    let index = this.indexes.get(id);
    if (!index) {
      index = new Bm25Index();
      this.indexes.set(id, index);
    }
    index.addDoc(docId, chunks);
  }

  removeDoc(notebookId: string, docId: string): void {
    const id = this.requireNotebook(notebookId);
    this.indexes.get(id)?.removeDoc(docId);
  }

  removeNotebook(notebookId: string): void {
    const id = this.requireNotebook(notebookId);
    this.indexes.delete(id);
  }

  search(notebookId: string, query: string, docIds: string[], k?: number): SearchHit[] {
    const id = this.requireNotebook(notebookId);
    const index = this.indexes.get(id);
    if (!index) return [];
    return index.search(query, docIds, k);
  }

  searchDetailed(
    notebookId: string,
    query: string,
    docIds: string[],
    k?: number,
  ): SearchResponse {
    const id = this.requireNotebook(notebookId);
    const index = this.indexes.get(id);
    if (!index) return lexicalSearchResponse([], resolveRetrievalMode(null));
    return index.searchDetailed(query, docIds, k);
  }

  async searchHybrid(
    notebookId: string,
    query: string,
    docIds: string[],
    k = RETRIEVAL_TOP_K,
    vectorModule?: VectorModule | null,
  ): Promise<SearchResponse> {
    const id = this.requireNotebook(notebookId);
    const index = this.indexes.get(id);
    if (!index) {
      return lexicalSearchResponse(
        [],
        vectorModule ? resolveRetrievalMode(vectorModule) : resolveRetrievalMode(null),
      );
    }
    if (!vectorModule) return index.searchDetailed(query, docIds, k);
    return index.searchHybrid(query, docIds, k, vectorModule);
  }

  clear(): void {
    this.indexes.clear();
  }
}
