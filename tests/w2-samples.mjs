import { readFile } from 'node:fs/promises';
import { ingestDocument } from '../src/worker/parser.ts';

const fixture = name => readFile(new URL('./fixtures/' + name, import.meta.url), 'utf8');
export const evalCases = JSON.parse(await fixture('retrieval-eval.json')).cases;
export async function loadSamples() {
  const docs = [], chunks = [];
  for (const id of ['gdp', 'money', 'prob']) {
    const raw = await fixture(id + '.md') + (id === 'prob' ? '' : '\n\n' + await fixture(id + '_extra.md'));
    const { chunks: parts, ...material } = await ingestDocument(id, id, 'md', raw);
    docs.push({ ...material, id, title: id, type: 'md', source: 'user', addedAt: 1, size: Buffer.byteLength(raw),
      chunkCount: parts.length, charCount: material.readerText.length });
    chunks.push(...parts);
  }
  return { docs, chunks };
}
