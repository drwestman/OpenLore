import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_MCP_PERMISSION_RULE,
  ensureAntigravityMcpPermission,
  runAntigravitySettingsCli,
} from './antigravity-settings.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BUILT_HELPER = join(REPO_ROOT, 'dist', 'cli', 'install', 'antigravity-settings.js');
const INSTALL_SH = join(REPO_ROOT, 'install.sh');

describe('ensureAntigravityMcpPermission', () => {
  let home: string;
  let settingsPath: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'openlore-agy-settings-'));
    settingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('creates missing settings.json with user-only permissions and the MCP rule', async () => {
    const result = ensureAntigravityMcpPermission(settingsPath);
    expect(result.status).toBe('created');

    const parsed = JSON.parse(await readFile(settingsPath, 'utf8'));
    expect(parsed).toEqual({
      permissions: {
        allow: [ANTIGRAVITY_MCP_PERMISSION_RULE],
      },
    });

    if (process.platform !== 'win32') {
      expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(settingsPath))).mode & 0o077).toBe(0);
    }
  });

  it('preserves existing keys, rules, formatting, CRLF/4-space style, and file mode', async () => {
    await mkdir(dirname(settingsPath), { recursive: true });
    const original = [
      '{',
      '    "model": "gemini-3.1-pro",',
      '    "permissions": {',
      '        "deny": [',
      '            "command(*)"',
      '        ],',
      '        "allow": [',
      '            "read_file(*)"',
      '        ]',
      '    },',
      '    "telemetry": false',
      '}',
      '',
    ].join('\r\n');
    await writeFile(settingsPath, original, 'utf8');
    if (process.platform !== 'win32') {
      await chmod(settingsPath, 0o640);
    }

    const result = ensureAntigravityMcpPermission(settingsPath);
    expect(result.status).toBe('updated');

    const updated = await readFile(settingsPath, 'utf8');
    expect(updated).toContain('\r\n');
    expect(updated).toContain('    "model": "gemini-3.1-pro"');
    expect(updated).toContain('    "telemetry": false');
    expect(JSON.parse(updated)).toEqual({
      model: 'gemini-3.1-pro',
      permissions: {
        deny: ['command(*)'],
        allow: ['read_file(*)', ANTIGRAVITY_MCP_PERMISSION_RULE],
      },
      telemetry: false,
    });
    if (process.platform !== 'win32') {
      expect((await stat(settingsPath)).mode & 0o777).toBe(0o640);
    }
  });

  it('adds permissions.allow when permissions key is absent or empty', async () => {
    await mkdir(dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, '{\n  "theme": "dark"\n}\n', 'utf8');

    const result = ensureAntigravityMcpPermission(settingsPath);
    expect(result.status).toBe('updated');
    expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual({
      theme: 'dark',
      permissions: { allow: [ANTIGRAVITY_MCP_PERMISSION_RULE] },
    });
  });

  it('is idempotent and leaves the file untouched when already allowed', async () => {
    ensureAntigravityMcpPermission(settingsPath);
    const beforeBytes = await readFile(settingsPath, 'utf8');
    const beforeStat = await stat(settingsPath);

    // Ensure mtime granularity can distinguish a spurious rewrite.
    await new Promise((resolve) => setTimeout(resolve, 25));

    const second = ensureAntigravityMcpPermission(settingsPath);
    expect(second.status).toBe('already_allowed');
    expect(await readFile(settingsPath, 'utf8')).toBe(beforeBytes);
    expect((await stat(settingsPath)).mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it.each([
    ['invalid JSON syntax', '{ invalid json'],
    ['empty file', ''],
    ['JSONC comments', '{\n  // user comment\n  "model": "x"\n}\n'],
    ['UTF-8 BOM', '\uFEFF{}'],
    ['array root', '["mcp(openlore/*)"]\n'],
    ['null root', 'null\n'],
    ['non-object permissions', '{"permissions": null}\n'],
    ['array permissions', '{"permissions": []}\n'],
    ['non-array permissions.allow', '{"permissions": {"allow": "mcp(openlore/*)"}}\n'],
    ['null permissions.allow', '{"permissions": {"allow": null}}\n'],
  ])('refuses %s without modifying the file', async (_label, content) => {
    await mkdir(dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, content, 'utf8');

    expect(() => ensureAntigravityMcpPermission(settingsPath)).toThrow(/Refusing to modify/);
    expect(await readFile(settingsPath, 'utf8')).toBe(content);
    expect(await readdir(dirname(settingsPath))).toEqual(['settings.json']);
  });

  it('refuses empty settingsPath or rule', () => {
    expect(() => ensureAntigravityMcpPermission('', 'mcp(openlore/*)')).toThrow(/non-empty settings path/);
    expect(() => ensureAntigravityMcpPermission(settingsPath, '   ')).toThrow(/non-empty permission rule/);
  });

  it('refuses a directory at settings.json without modifying it', async () => {
    await mkdir(settingsPath, { recursive: true });
    expect(() => ensureAntigravityMcpPermission(settingsPath)).toThrow(/Expected regular file/);
    expect((await stat(settingsPath)).isDirectory()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('refuses a dangling symlink without creating its target', async () => {
    await mkdir(dirname(settingsPath), { recursive: true });
    const missingTarget = join(home, 'dotfiles-missing.json');
    await symlink(missingTarget, settingsPath);

    expect(() => ensureAntigravityMcpPermission(settingsPath)).toThrow(/dangling symlink/);
    expect(existsSync(missingTarget)).toBe(false);
    expect((await lstat(settingsPath)).isSymbolicLink()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('updates the resolved target of a valid symlink in place without replacing the symlink', async () => {
    await mkdir(dirname(settingsPath), { recursive: true });
    const targetFile = join(home, 'dotfiles-settings.json');
    await writeFile(targetFile, '{\n  "model": "default"\n}\n', 'utf8');
    await chmod(targetFile, 0o640);
    await symlink(targetFile, settingsPath);

    const result = ensureAntigravityMcpPermission(settingsPath);
    expect(result.status).toBe('updated');
    expect((await lstat(settingsPath)).isSymbolicLink()).toBe(true);
    expect(await readlink(settingsPath)).toBe(targetFile);
    expect(JSON.parse(await readFile(targetFile, 'utf8'))).toEqual({
      model: 'default',
      permissions: { allow: [ANTIGRAVITY_MCP_PERMISSION_RULE] },
    });
    expect((await stat(targetFile)).mode & 0o777).toBe(0o640);
  });
});

describe('runAntigravitySettingsCli', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'openlore-agy-cli-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('prints status to stdout on success and clean error to stderr on refusal', async () => {
    const settingsPath = join(home, 'settings.json');
    let out = '';
    let err = '';
    const code1 = runAntigravitySettingsCli([settingsPath, ANTIGRAVITY_MCP_PERMISSION_RULE], {
      stdout: (t) => { out += t; },
      stderr: (t) => { err += t; },
    });
    expect(code1).toBe(0);
    expect(out).toBe('created\n');
    expect(err).toBe('');

    await writeFile(settingsPath, '{bad', 'utf8');
    out = '';
    err = '';
    const code2 = runAntigravitySettingsCli([settingsPath, ANTIGRAVITY_MCP_PERMISSION_RULE], {
      stdout: (t) => { out += t; },
      stderr: (t) => { err += t; },
    });
    expect(code2).toBe(1);
    expect(out).toBe('');
    expect(err).toContain('Refusing to modify');
  });

  it('returns exit code 2 on invalid CLI arguments', () => {
    let err = '';
    expect(
      runAntigravitySettingsCli([], {
        stdout: () => {},
        stderr: (t) => { err += t; },
      }),
    ).toBe(2);
    expect(err).toContain('Usage:');
  });
});

describe.skipIf(!existsSync(BUILT_HELPER) || process.platform === 'win32')('install.sh ensure_antigravity_mcp_permission integration', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'openlore-install-sh-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const invokeBashHelper = (settingsPath: string, rule = ANTIGRAVITY_MCP_PERMISSION_RULE): string =>
    execFileSync(
      'bash',
      ['-c', 'source "$1" && ensure_antigravity_mcp_permission "$2" "$3" "$4"', '_', INSTALL_SH, settingsPath, rule, BUILT_HELPER],
      { encoding: 'utf8' },
    ).trim();

  it('creates, preserves/updates, and is idempotent through install.sh', async () => {
    const settingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json');

    expect(invokeBashHelper(settingsPath)).toBe('created');
    expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual({
      permissions: { allow: [ANTIGRAVITY_MCP_PERMISSION_RULE] },
    });
    expect(invokeBashHelper(settingsPath)).toBe('already_allowed');

    await writeFile(settingsPath, '{\n  "custom": true\n}\n', 'utf8');
    expect(invokeBashHelper(settingsPath)).toBe('updated');
    expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual({
      custom: true,
      permissions: { allow: [ANTIGRAVITY_MCP_PERMISSION_RULE] },
    });
  });

  it('exits non-zero without overwriting invalid JSON when invoked via install.sh', async () => {
    const settingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json');
    await mkdir(dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, '{"permissions": "not-an-object"}\n', 'utf8');

    expect(() => invokeBashHelper(settingsPath)).toThrow();
    expect(await readFile(settingsPath, 'utf8')).toBe('{"permissions": "not-an-object"}\n');
  });
});
