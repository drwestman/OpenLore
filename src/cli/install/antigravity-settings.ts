/**
 * Manage Antigravity CLI user settings (`~/.gemini/antigravity-cli/settings.json`)
 * for global checkout installs (`install.sh`).
 *
 * Lives in `src/cli/install/` so TypeScript checking, ESLint, Vitest, and
 * OpenLore's call-graph impact analysis cover its dependency on
 * `editJsonPreservingFormat` directly.
 */

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { editJsonPreservingFormat } from './json-managed.js';

export const ANTIGRAVITY_MCP_PERMISSION_RULE = 'mcp(openlore/*)';

export type AntigravitySettingsStatus = 'created' | 'updated' | 'already_allowed';

export interface EnsureAntigravityPermissionResult {
  status: AntigravitySettingsStatus;
  targetPath: string;
}

interface ExistingSettingsFile {
  targetPath: string;
  fileMode: number;
  raw: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveExistingSettings(settingsPath: string): ExistingSettingsFile {
  let targetPath = settingsPath;
  let fileMode = 0o600;
  let raw: string | null = null;

  try {
    const linkStat = lstatSync(settingsPath);
    if (linkStat.isSymbolicLink()) {
      targetPath = realpathSync(settingsPath);
    }
    const targetStat = statSync(targetPath);
    if (!targetStat.isFile()) {
      throw new Error(`Expected regular file at ${settingsPath}.`);
    }
    fileMode = targetStat.mode & 0o777;
    raw = readFileSync(targetPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      throw err;
    }
    let isDanglingSymlink: boolean;
    try {
      isDanglingSymlink = lstatSync(settingsPath).isSymbolicLink();
    } catch {
      isDanglingSymlink = false;
    }
    if (isDanglingSymlink) {
      throw new Error(`Refusing to overwrite dangling symlink at ${settingsPath}.`, { cause: err });
    }
  }

  return { targetPath, fileMode, raw };
}

function buildUpdatedSettingsText(settingsPath: string, raw: string, rule: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Refusing to modify ${settingsPath}: file is not valid JSON (${detail}).`, {
      cause: err,
    });
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Refusing to modify ${settingsPath}: top-level JSON value must be an object.`);
  }
  if (parsed.permissions !== undefined && !isPlainObject(parsed.permissions)) {
    throw new Error(`Refusing to modify ${settingsPath}: "permissions" must be a JSON object.`);
  }

  const existingAllow = isPlainObject(parsed.permissions) ? parsed.permissions.allow : undefined;
  if (existingAllow !== undefined && !Array.isArray(existingAllow)) {
    throw new Error(`Refusing to modify ${settingsPath}: "permissions.allow" must be a JSON array.`);
  }
  if (Array.isArray(existingAllow) && existingAllow.includes(rule)) {
    return null;
  }

  const nextAllow = [...(existingAllow ?? []), rule];
  const nextText = editJsonPreservingFormat(raw, [
    { path: ['permissions', 'allow'], value: nextAllow },
  ]);

  const verify = JSON.parse(nextText) as { permissions?: { allow?: unknown } };
  if (!Array.isArray(verify?.permissions?.allow) || !verify.permissions.allow.includes(rule)) {
    throw new Error(`Failed to verify updated permissions.allow for ${settingsPath}.`);
  }
  return nextText;
}

function writeFileAtomically(targetPath: string, content: string, fileMode: number): void {
  const targetDir = dirname(targetPath);
  const tmpPath = join(
    targetDir,
    `.${basename(targetPath)}.openlore.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: fileMode, flag: 'wx' });
    if (process.platform !== 'win32') {
      chmodSync(tmpPath, fileMode);
    }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors if the temp file was not created or already moved.
    }
    throw err;
  }
}

/**
 * Ensure `rule` is present in `permissions.allow` inside `settingsPath`.
 *
 * Missing files are created with mode `0600` (and parent directories `0700`).
 * Existing valid JSON objects preserve unrelated keys, formatting, and file mode.
 * Valid symlinks update their resolved regular-file target in place; dangling
 * symlinks, non-regular files, invalid JSON, and malformed `permissions` fields
 * are refused without modifying disk state.
 */
export function ensureAntigravityMcpPermission(
  settingsPath: string,
  rule: string = ANTIGRAVITY_MCP_PERMISSION_RULE,
): EnsureAntigravityPermissionResult {
  if (!settingsPath || settingsPath.trim().length === 0) {
    throw new Error('Expected non-empty settings path.');
  }
  if (!rule || rule.trim().length === 0) {
    throw new Error('Expected non-empty permission rule.');
  }

  const { targetPath, fileMode, raw } = resolveExistingSettings(settingsPath);
  if (raw === null) {
    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
    const nextText = JSON.stringify({ permissions: { allow: [rule] } }, null, 2) + '\n';
    writeFileAtomically(targetPath, nextText, 0o600);
    return { status: 'created', targetPath };
  }

  const nextText = buildUpdatedSettingsText(settingsPath, raw, rule);
  if (nextText === null) {
    return { status: 'already_allowed', targetPath };
  }

  writeFileAtomically(targetPath, nextText, fileMode);
  return { status: 'updated', targetPath };
}

/** CLI entrypoint invoked by `install.sh` against the built `dist/` module. */
export function runAntigravitySettingsCli(
  argv: readonly string[],
  io: { stdout: (text: string) => void; stderr: (text: string) => void } = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): number {
  const [settingsPath, rule = ANTIGRAVITY_MCP_PERMISSION_RULE] = argv;
  if (!settingsPath || argv.length > 2) {
    io.stderr('Usage: antigravity-settings.js <settings-path> [permission-rule]\n');
    return 2;
  }
  try {
    const { status } = ensureAntigravityMcpPermission(settingsPath, rule);
    io.stdout(`${status}\n`);
    return 0;
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

const entryPath = process.argv[1];
if (entryPath) {
  try {
    if (realpathSync(entryPath) === realpathSync(fileURLToPath(import.meta.url))) {
      process.exitCode = runAntigravitySettingsCli(process.argv.slice(2));
    }
  } catch {
    // Ignore when argv[1] does not resolve to an on-disk module (e.g. test runners).
  }
}
