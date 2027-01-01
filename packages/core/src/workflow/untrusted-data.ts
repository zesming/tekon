import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';

export const DEFAULT_UNTRUSTED_ITEM_MAX_BYTES = 32 * 1024; // 32 KiB per item
export const DEFAULT_UNTRUSTED_COLLECTION_MAX_ITEMS = 20;
export const DEFAULT_UNTRUSTED_COLLECTION_MAX_TOTAL_BYTES = 256 * 1024; // 256 KiB total

export type UntrustedOriginKind = 'remote_worker' | 'external_handoff' | 'unknown_legacy';

export type UntrustedFieldKind =
  | 'artifact_content'
  | 'artifact_content_unavailable'
  | 'artifact_summary'
  | 'worker_result_summary'
  | 'worker_result_document'
  | 'worker_error_message'
  | 'context_entry';

export interface UntrustedRemoteSourceRef {
  workerId?: string | null;
  jobId?: string | null;
  artifactId?: string | null;
  contextEntryId?: string | null;
  externalTaskId?: string | null;
  nodeId?: string | null;
  attempt?: number | null;
  docKey?: string | null;
}

export interface UntrustedRemoteDataEnvelope {
  trustLevel: 'untrusted';
  origin: UntrustedOriginKind;
  fieldKind: UntrustedFieldKind;
  sourceRef: UntrustedRemoteSourceRef;
  instructionHandling: 'DATA_ONLY_NEVER_EXECUTE';
  hashScope: 'persisted_utf8_pre_truncation';
  rawSha256: string | null;
  rawByteLength: number;
  content: string;
  truncated: boolean;
  contentUnavailable?: boolean;
}

/**
 * Truncates a UTF-8 string cleanly at a valid Unicode code-point boundary so
 * Buffer.byteLength(result, 'utf8') <= maxBytes and no surrogate pair or multi-byte
 * sequence is ever split.
 */
export function truncateUtf8Safe(
  input: string,
  maxBytes: number,
): { content: string; rawByteLength: number; truncated: boolean } {
  const buf = Buffer.from(input, 'utf8');
  const rawByteLength = buf.length;
  if (rawByteLength <= maxBytes) {
    return { content: input, rawByteLength, truncated: false };
  }
  if (maxBytes <= 0) {
    return { content: '', rawByteLength, truncated: rawByteLength > 0 };
  }
  // Walk back from maxBytes so we do not cut inside a UTF-8 multi-byte continuation byte (0b10xxxxxx).
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  // Verify the leading byte at `end` starts a sequence that fits completely within `maxBytes`.
  // Since buf[end] is the first byte of the NEXT code point (not included in buf.subarray(0, end)),
  // buf.subarray(0, end) is guaranteed to end cleanly on a code-point boundary!
  return {
    content: buf.subarray(0, end).toString('utf8'),
    rawByteLength,
    truncated: true,
  };
}

export function wrapUntrustedRemoteData(input: {
  origin: UntrustedOriginKind;
  fieldKind: UntrustedFieldKind;
  sourceRef: UntrustedRemoteSourceRef;
  rawContent: string;
  maxBytes?: number;
}): UntrustedRemoteDataEnvelope {
  const maxBytes = input.maxBytes ?? DEFAULT_UNTRUSTED_ITEM_MAX_BYTES;
  const rawBuf = Buffer.from(input.rawContent, 'utf8');
  const rawSha256 = createHash('sha256').update(rawBuf).digest('hex');
  const { content, rawByteLength, truncated } = truncateUtf8Safe(input.rawContent, maxBytes);
  return {
    trustLevel: 'untrusted',
    origin: input.origin,
    fieldKind: input.fieldKind,
    sourceRef: input.sourceRef,
    instructionHandling: 'DATA_ONLY_NEVER_EXECUTE',
    hashScope: 'persisted_utf8_pre_truncation',
    rawSha256,
    rawByteLength,
    content,
    truncated,
  };
}

export function wrapUntrustedRemoteFile(input: {
  origin: UntrustedOriginKind;
  fieldKind: UntrustedFieldKind;
  sourceRef: UntrustedRemoteSourceRef;
  filePath: string;
  maxBytes?: number;
}): UntrustedRemoteDataEnvelope | null {
  const maxBytes = input.maxBytes ?? DEFAULT_UNTRUSTED_ITEM_MAX_BYTES;
  let fd: number | null = null;
  try {
    fd = openSync(input.filePath, 'r');
    const hash = createHash('sha256');
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    const previewChunks: Buffer[] = [];
    let previewBytes = 0;
    let rawByteLength = 0;
    while (true) {
      const n = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n <= 0) break;
      const slice = chunkBuf.subarray(0, n);
      hash.update(slice);
      rawByteLength += n;
      if (previewBytes < maxBytes + 4) {
        const take = Math.min(n, maxBytes + 4 - previewBytes);
        previewChunks.push(Buffer.from(slice.subarray(0, take)));
        previewBytes += take;
      }
    }
    const rawSha256 = hash.digest('hex');
    const previewBuf = Buffer.concat(previewChunks);
    const truncated = rawByteLength > maxBytes;
    let end = Math.min(previewBuf.length, maxBytes);
    if (truncated) {
      while (end > 0 && (previewBuf[end]! & 0xc0) === 0x80) {
        end -= 1;
      }
    }
    return {
      trustLevel: 'untrusted',
      origin: input.origin,
      fieldKind: input.fieldKind,
      sourceRef: input.sourceRef,
      instructionHandling: 'DATA_ONLY_NEVER_EXECUTE',
      hashScope: 'persisted_utf8_pre_truncation',
      rawSha256,
      rawByteLength,
      content: previewBuf.subarray(0, end).toString('utf8'),
      truncated,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function wrapUntrustedUnavailableArtifact(input: {
  origin: UntrustedOriginKind;
  sourceRef: UntrustedRemoteSourceRef;
}): UntrustedRemoteDataEnvelope {
  return {
    trustLevel: 'untrusted',
    origin: input.origin,
    fieldKind: 'artifact_content_unavailable',
    sourceRef: input.sourceRef,
    instructionHandling: 'DATA_ONLY_NEVER_EXECUTE',
    hashScope: 'persisted_utf8_pre_truncation',
    rawSha256: null,
    rawByteLength: 0,
    content: '',
    truncated: false,
    contentUnavailable: true,
  };
}

export function capUntrustedRemoteOutputCollection(
  items: UntrustedRemoteDataEnvelope[],
  options: { maxItems?: number; maxTotalBytes?: number } = {},
): { items: UntrustedRemoteDataEnvelope[]; totalCount: number; collectionTruncated: boolean } {
  const maxItems = options.maxItems ?? DEFAULT_UNTRUSTED_COLLECTION_MAX_ITEMS;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_UNTRUSTED_COLLECTION_MAX_TOTAL_BYTES;
  const selected: UntrustedRemoteDataEnvelope[] = [];
  let totalBytes = 0;
  let collectionTruncated = false;

  for (const item of items) {
    if (selected.length >= maxItems) {
      collectionTruncated = true;
      break;
    }
    const itemBytes = Buffer.byteLength(item.content, 'utf8');
    if (totalBytes + itemBytes > maxTotalBytes) {
      const remaining = maxTotalBytes - totalBytes;
      if (remaining > 0) {
        const sliced = truncateUtf8Safe(item.content, remaining);
        selected.push({
          ...item,
          content: sliced.content,
          truncated: true,
        });
        totalBytes += Buffer.byteLength(sliced.content, 'utf8');
      }
      collectionTruncated = true;
      break;
    }
    selected.push(item);
    totalBytes += itemBytes;
  }

  return {
    items: selected,
    totalCount: items.length,
    collectionTruncated,
  };
}
