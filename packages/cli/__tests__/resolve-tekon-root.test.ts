import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { resolveTekonRoot, resolveTekonUiRoot } from '../src/lib/utils.js';

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tekon-cli-root-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('resolveTekonRoot vs resolveTekonUiRoot (MF-12)', () => {
  it('resolveTekonRoot refuses dev source checkout fallback when TEKON_HOME is unset and ~/.tekon is missing or incomplete', () => {
    const emptyHome = makeTmp();
    vi.stubEnv('TEKON_HOME', '');
    vi.stubEnv('HOME', emptyHome);

    expect(() => resolveTekonRoot()).toThrow(/tekon update 仅操作 ~\/\.tekon/);

    // Even an incomplete ~/.tekon (without packages/web/package.json) must be rejected
    mkdirSync(join(emptyHome, '.tekon'), { recursive: true });
    expect(() => resolveTekonRoot()).toThrow(/tekon update 仅操作 ~\/\.tekon/);

    // Meanwhile resolveTekonUiRoot falls back to the local monorepo checkout
    const uiRoot = resolveTekonUiRoot();
    expect(uiRoot).not.toBe(join(emptyHome, '.tekon'));
  });

  it('resolveTekonRoot accepts complete ~/.tekon or explicit TEKON_HOME', () => {
    const fakeHome = makeTmp();
    const installDir = join(fakeHome, '.tekon');
    mkdirSync(join(installDir, 'packages', 'web'), { recursive: true });
    writeFileSync(join(installDir, 'package.json'), '{"version":"0.43.0"}', 'utf8');
    writeFileSync(join(installDir, 'packages', 'web', 'package.json'), '{}', 'utf8');

    vi.stubEnv('TEKON_HOME', '');
    vi.stubEnv('HOME', fakeHome);
    expect(resolveTekonRoot()).toBe(installDir);
    expect(resolveTekonUiRoot()).toBe(installDir);

    const customHome = makeTmp();
    vi.stubEnv('TEKON_HOME', customHome);
    expect(resolveTekonRoot()).toBe(customHome);
    expect(resolveTekonUiRoot()).toBe(customHome);
  });
});
