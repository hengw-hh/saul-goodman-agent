// Portable OpenAI-compatible /v1/embeddings client.
// Works identically against local Ollama (http://127.0.0.1:11434/v1), 9Router, or cloud APIs.

const DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';
const DEFAULT_API_KEY = 'ollama';
const DEFAULT_MODEL = 'bge-m3';

export function resolveEmbeddingConfig(env = process.env, overrides = {}) {
  const baseUrl = (overrides.baseUrl ?? env.SAUL_EMBEDDING_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/u, '');
  const apiKey = overrides.apiKey ?? env.SAUL_EMBEDDING_API_KEY ?? DEFAULT_API_KEY;
  const model = overrides.model ?? env.SAUL_EMBEDDING_MODEL ?? DEFAULT_MODEL;
  const rawDim = overrides.dimensions ?? env.SAUL_EMBEDDING_DIM;
  const dimensions = rawDim !== undefined && rawDim !== '' ? Number(rawDim) : undefined;
  if (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions <= 0)) {
    throw new Error(`invalid_embedding_dimensions: ${rawDim}`);
  }
  const batchSize = overrides.batchSize ?? Number(env.SAUL_EMBEDDING_BATCH_SIZE ?? 16);
  const timeoutMs = overrides.timeoutMs ?? Number(env.SAUL_EMBEDDING_TIMEOUT_MS ?? 60_000);
  return { baseUrl, apiKey, model, dimensions, batchSize, timeoutMs };
}

/** L2-normalize into a Float32Array so dot-product equals cosine similarity. */
export function normalizeVector(values) {
  if (!Array.isArray(values) && !(values instanceof Float32Array)) {
    throw new Error('invalid_embedding_vector');
  }
  if (values.length === 0) throw new Error('empty_embedding_vector');
  const out = new Float32Array(values.length);
  let sumSq = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = Number(values[i]);
    if (!Number.isFinite(v)) throw new Error(`non_finite_embedding_value_at_${i}`);
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0) {
    for (let i = 0; i < out.length; i += 1) out[i] /= norm;
  }
  return out;
}

export function vectorToBlob(vec) {
  const f32 = vec instanceof Float32Array ? vec : normalizeVector(vec);
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function blobToVector(blob) {
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  if (bytes.byteLength % 4 !== 0) throw new Error('invalid_vector_blob_length');
  // Copy into aligned ArrayBuffer so Float32Array view never hits alignment issues.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

export function dotProduct(a, b) {
  if (a.length !== b.length) {
    throw new Error(`vector_dim_mismatch: ${a.length} vs ${b.length}`);
  }
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export class EmbeddingClient {
  constructor(options = {}) {
    const config = resolveEmbeddingConfig(options.env ?? process.env, options);
    this.baseUrl = config.baseUrl;
    this.apiKey = config.apiKey;
    this.model = config.model;
    this.dimensions = config.dimensions;
    this.batchSize = config.batchSize;
    this.timeoutMs = config.timeoutMs;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.maxRetries = options.maxRetries ?? 3;
  }

  async embedBatch(texts) {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    const results = [];
    for (let offset = 0; offset < texts.length; offset += this.batchSize) {
      const slice = texts.slice(offset, offset + this.batchSize);
      const vectors = await this.#requestEmbeddings(slice);
      results.push(...vectors);
    }
    return results;
  }

  async embedOne(text) {
    const [vec] = await this.embedBatch([text]);
    return vec;
  }

  async #requestEmbeddings(input) {
    const url = `${this.baseUrl}/embeddings`;
    const body = { model: this.model, input };
    if (this.dimensions) body.dimensions = this.dimensions;

    let lastError;
    for (let attempt = 0; attempt < this.maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (!response.ok) {
          const text = await response.text().catch(() => '');
          const retryable = response.status === 429 || response.status >= 500;
          const err = new Error(`embedding_http_${response.status}: ${text.slice(0, 300)}`);
          if (!retryable) throw err;
          lastError = err;
          await sleep(400 * (attempt + 1));
          continue;
        }

        const payload = await response.json();
        if (!Array.isArray(payload?.data) || payload.data.length !== input.length) {
          throw new Error(`embedding_response_count_mismatch: expected ${input.length}, got ${payload?.data?.length}`);
        }
        const sorted = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        const vectors = sorted.map((item) => normalizeVector(item.embedding));
        const expectedDim = this.dimensions ?? vectors[0].length;
        for (const vec of vectors) {
          if (vec.length !== expectedDim) {
            throw new Error(`embedding_dim_mismatch: expected ${expectedDim}, got ${vec.length}`);
          }
        }
        return vectors;
      } catch (error) {
        clearTimeout(timer);
        lastError = error;
        if (String(error?.message ?? '').startsWith('embedding_http_4') && !String(error?.message).startsWith('embedding_http_429')) {
          throw error;
        }
        if (attempt + 1 < this.maxRetries) await sleep(400 * (attempt + 1));
      }
    }
    throw lastError ?? new Error('embedding_request_failed');
  }
}
