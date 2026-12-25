// Free binary storage on Cloudflare D1. R2 is intentionally not used: D1 is
// included in the Workers Free plan. Each blob is split into base64 text chunks
// (512 KiB raw per row) so it stays well below D1's 2 MB row/BLOB limit and the
// 100 KB SQL statement limit.
//
// Limits to remember on the Workers Free plan: 500 MB per D1 database,
// 5 GB total D1 storage per account, 100,000 rows written per day.

import type { Bindings } from '../env';
import { base64ToBytes, bytesToBase64, nowIso } from './crypto';

const CHUNK_SIZE = 512 * 1024;
const WRITE_BATCH = 4;
const DELETE_BATCH = 40;

export interface BlobObject {
  data: Uint8Array<ArrayBuffer>;
  contentType: string;
  sizeBytes: number;
}

/** Stores a binary object under `key`. Any existing object with the same key is replaced. */
export async function putBlob(
  env: Bindings,
  key: string,
  data: Uint8Array | ArrayBuffer,
  options: { contentType?: string } = {},
): Promise<void> {
  if (!key) throw new Error('A storage key is required.');
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const contentType = String(options.contentType || 'application/octet-stream').slice(0, 120) || 'application/octet-stream';
  const chunkCount = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_SIZE));

  await env.DB.batch([
    env.DB.prepare(`DELETE FROM storage_chunks WHERE blob_key = ?`).bind(key),
    env.DB.prepare(`DELETE FROM storage_blobs WHERE key = ?`).bind(key),
  ]);

  const statements: D1PreparedStatement[] = [];
  for (let seq = 0; seq < chunkCount; seq += 1) {
    const start = seq * CHUNK_SIZE;
    const chunk = bytes.subarray(start, Math.min(bytes.byteLength, start + CHUNK_SIZE));
    statements.push(
      env.DB.prepare(`INSERT INTO storage_chunks (blob_key, seq, data) VALUES (?, ?, ?)`).bind(key, seq, bytesToBase64(chunk)),
    );
  }
  for (let i = 0; i < statements.length; i += WRITE_BATCH) {
    await env.DB.batch(statements.slice(i, i + WRITE_BATCH));
  }
  // Metadata is written last, so a partial upload never looks like a complete object.
  await env.DB.prepare(
    `INSERT INTO storage_blobs (key, content_type, size_bytes, chunk_count, created_at) VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(key, contentType, bytes.byteLength, chunkCount, nowIso())
    .run();
}

/** Reads a stored object back into memory. Returns null when the key is unknown or corrupt. */
export async function getBlob(env: Bindings, key: string): Promise<BlobObject | null> {
  if (!key) return null;
  const meta = await env.DB.prepare(`SELECT content_type, size_bytes, chunk_count FROM storage_blobs WHERE key = ?`)
    .bind(key)
    .first<{ content_type: string; size_bytes: number; chunk_count: number }>();
  if (!meta) return null;
  const rows = await env.DB.prepare(`SELECT seq, data FROM storage_chunks WHERE blob_key = ? ORDER BY seq ASC`)
    .bind(key)
    .all<{ seq: number; data: string }>();
  if (rows.results.length === 0) return null;

  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  for (const row of rows.results) {
    let chunk: Uint8Array<ArrayBuffer>;
    try {
      const decoded = base64ToBytes(String(row.data || ''));
      chunk = new Uint8Array(decoded.byteLength);
      chunk.set(decoded);
    } catch {
      console.warn('stored blob chunk could not be decoded', key, row.seq);
      return null;
    }
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const data = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    data,
    contentType: meta.content_type || 'application/octet-stream',
    sizeBytes: Number(meta.size_bytes || total),
  };
}

/** Deletes one stored object and all of its chunks. */
export async function deleteBlob(env: Bindings, key: string): Promise<void> {
  if (!key) return;
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM storage_chunks WHERE blob_key = ?`).bind(key),
    env.DB.prepare(`DELETE FROM storage_blobs WHERE key = ?`).bind(key),
  ]);
}

/** Deletes many stored objects efficiently. Unknown keys are ignored. */
export async function deleteBlobs(env: Bindings, keys: string[]): Promise<void> {
  const unique = [...new Set(keys.filter((key) => typeof key === 'string' && key.length > 0))];
  for (let i = 0; i < unique.length; i += DELETE_BATCH) {
    const batch = unique.slice(i, i + DELETE_BATCH);
    const placeholders = batch.map(() => '?').join(', ');
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM storage_chunks WHERE blob_key IN (${placeholders})`).bind(...batch),
      env.DB.prepare(`DELETE FROM storage_blobs WHERE key IN (${placeholders})`).bind(...batch),
    ]);
  }
}

export async function blobExists(env: Bindings, key: string): Promise<boolean> {
  if (!key) return false;
  const row = await env.DB.prepare(`SELECT 1 AS ok FROM storage_blobs WHERE key = ? LIMIT 1`).bind(key).first<{ ok: number }>();
  return Boolean(row);
}

/** Lightweight health probe for the admin dashboard. */
export async function storageHealthy(env: Bindings): Promise<boolean> {
  await env.DB.prepare(`SELECT key FROM storage_blobs LIMIT 1`).first<{ key: string }>();
  return true;
}
