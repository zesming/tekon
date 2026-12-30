import { createHash } from 'node:crypto';

export type ArtifactDescriptorKind =
  | 'inline'
  | 'evidence'
  | 'output_doc'
  | 'git_bundle';

export type ArtifactTransportLocation =
  | { type: 'inline' }
  | { type: 'evidence_store'; relPath: string }
  | { type: 'hub_worker_artifact'; artifactId: string }
  | { type: 'git_ref'; ref: string; commit: string };

export interface ArtifactDescriptor {
  kind: ArtifactDescriptorKind;
  sha256: string;
  sizeBytes: number;
  location: ArtifactTransportLocation;
}

export function computeArtifactSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function describeArtifactBytes(
  kind: ArtifactDescriptorKind,
  bytes: Buffer,
  location: ArtifactTransportLocation,
): ArtifactDescriptor {
  return {
    kind,
    sha256: computeArtifactSha256(bytes),
    sizeBytes: bytes.byteLength,
    location,
  };
}

export function toWorkerArtifactDescriptor(record: {
  id: string;
  kind: 'git_bundle' | 'evidence' | 'output_doc';
  sha256: string;
  sizeBytes: number;
}): ArtifactDescriptor {
  return {
    kind: record.kind,
    sha256: record.sha256,
    sizeBytes: record.sizeBytes,
    location: { type: 'hub_worker_artifact', artifactId: record.id },
  };
}

export function toEvidenceArtifactDescriptor(record: {
  filePath: string;
  sha256: string;
  sizeBytes: number;
}): ArtifactDescriptor {
  return {
    kind: 'evidence',
    sha256: record.sha256,
    sizeBytes: record.sizeBytes,
    location: { type: 'evidence_store', relPath: record.filePath },
  };
}

function locationsEqual(
  a: ArtifactTransportLocation,
  b: ArtifactTransportLocation,
): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case 'inline':
      return true;
    case 'evidence_store':
      return b.type === 'evidence_store' && a.relPath === b.relPath;
    case 'hub_worker_artifact':
      return b.type === 'hub_worker_artifact' && a.artifactId === b.artifactId;
    case 'git_ref':
      return b.type === 'git_ref' && a.ref === b.ref && a.commit === b.commit;
  }
}

/**
 * Verifies a claimed ArtifactDescriptor against Hub-computed actual bytes/metadata.
 * Throws `ARTIFACT_DESCRIPTOR_MISMATCH` on any mismatch in kind, sha256, sizeBytes, or location.
 */
export function assertArtifactDescriptorMatches(
  claimed: Partial<ArtifactDescriptor> | null | undefined,
  actual: ArtifactDescriptor,
  options: { checkLocation?: boolean } = {},
): void {
  if (!claimed || typeof claimed !== 'object') {
    throw new Error('ARTIFACT_DESCRIPTOR_MISMATCH: 缺少有效的产物描述符。');
  }
  if (claimed.kind !== actual.kind) {
    throw new Error(
      `ARTIFACT_DESCRIPTOR_MISMATCH: 产物类型不匹配 (claimed=${String(claimed.kind)}, actual=${actual.kind})。`,
    );
  }
  if (
    typeof claimed.sha256 !== 'string' ||
    claimed.sha256.toLowerCase() !== actual.sha256.toLowerCase()
  ) {
    throw new Error(
      `ARTIFACT_DESCRIPTOR_MISMATCH: 产物 SHA-256 校验不匹配。`,
    );
  }
  if (
    typeof claimed.sizeBytes !== 'number' ||
    !Number.isInteger(claimed.sizeBytes) ||
    claimed.sizeBytes !== actual.sizeBytes
  ) {
    throw new Error(
      `ARTIFACT_DESCRIPTOR_MISMATCH: 产物字节大小不匹配 (claimed=${String(claimed.sizeBytes)}, actual=${actual.sizeBytes})。`,
    );
  }
  if (options.checkLocation !== false) {
    if (!claimed.location || !locationsEqual(claimed.location, actual.location)) {
      throw new Error('ARTIFACT_DESCRIPTOR_MISMATCH: 产物位置描述符缺失或不匹配。');
    }
  }
}
