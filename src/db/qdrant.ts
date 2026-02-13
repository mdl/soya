import { QdrantClient } from '@qdrant/js-client-rest';
import { getConfig } from '../utils/config.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('qdrant');

const COLLECTION_NAME = 'token_profiles';
const VECTOR_SIZE = 768; // nomic-embed-text dimension

let _client: QdrantClient | null = null;

export function getQdrantClient(): QdrantClient {
  if (!_client) {
    const cfg = getConfig();
    _client = new QdrantClient({ url: cfg.QDRANT_URL });
    log.info(`Qdrant client created: ${cfg.QDRANT_URL}`);
  }
  return _client;
}

export async function ensureCollection(): Promise<void> {
  const client = getQdrantClient();

  const collections = await client.getCollections();
  const exists = collections.collections.some(c => c.name === COLLECTION_NAME);

  if (!exists) {
    await client.createCollection(COLLECTION_NAME, {
      vectors: { size: VECTOR_SIZE, distance: 'Cosine' },
    });
    log.info(`Created collection: ${COLLECTION_NAME}`);
  } else {
    log.info(`Collection ${COLLECTION_NAME} already exists`);
  }
}

export interface TokenEmbeddingPayload {
  token_ca: string;
  name: string;
  symbol: string;
  summary: string;
  score: number | null;
  outcome_label: string | null;
  analysed_at: string;
}

export async function upsertTokenEmbedding(
  tokenCa: string,
  embedding: number[],
  payload: TokenEmbeddingPayload
): Promise<void> {
  const client = getQdrantClient();
  await client.upsert(COLLECTION_NAME, {
    wait: true,
    points: [
      {
        id: tokenCa,
        vector: embedding,
        payload: payload as any,
      },
    ],
  });
}

export interface SimilarToken {
  tokenCa: string;
  score: number;
  payload: TokenEmbeddingPayload;
}

export async function findSimilarTokens(
  embedding: number[],
  limit: number = 5,
  excludeCa?: string
): Promise<SimilarToken[]> {
  const client = getQdrantClient();

  const filter = excludeCa
    ? { must_not: [{ key: 'token_ca', match: { value: excludeCa } }] }
    : undefined;

  const results = await client.search(COLLECTION_NAME, {
    vector: embedding,
    limit,
    filter,
    with_payload: true,
  });

  return results.map(r => ({
    tokenCa: (r.payload as any).token_ca,
    score: r.score,
    payload: r.payload as unknown as TokenEmbeddingPayload,
  }));
}
