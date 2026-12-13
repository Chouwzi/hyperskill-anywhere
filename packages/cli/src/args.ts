export interface ParsedCliArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
  json: boolean;
  cwd: string;
  help: boolean;
  version: boolean;
}

const VALUE_FLAGS = new Set([
  'cwd',
  'code',
  'token',
  'dir',
  'stage',
  'strategy',
  'limit',
  'cursor',
  'search',
  'file',
]);

const REPEATABLE_FLAGS = new Set(['file']);

export function parseCliArgs(argv: string[], defaultCwd: string = process.cwd()): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  let json = false;
  let cwd = defaultCwd;
  let help = false;
  let version = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      version = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      let key: string;
      let val: string | boolean;
      if (eqIdx >= 0) {
        key = arg.slice(2, eqIdx);
        val = arg.slice(eqIdx + 1);
      } else {
        key = arg.slice(2);
        if (VALUE_FLAGS.has(key) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          val = argv[++i];
        } else {
          val = true;
        }
      }

      if (key === 'cwd' && typeof val === 'string') {
        cwd = val;
      } else if (REPEATABLE_FLAGS.has(key) && typeof val === 'string') {
        const existing = flags[key];
        if (Array.isArray(existing)) {
          existing.push(val);
        } else if (typeof existing === 'string') {
          flags[key] = [existing, val];
        } else {
          flags[key] = [val];
        }
      } else {
        flags[key] = val;
      }
      continue;
    }

    positionals.push(arg);
  }

  const command = (positionals[0] ?? '').toLowerCase();
  const restPositionals = positionals.slice(1);

  return {
    command,
    positionals: restPositionals,
    flags,
    json,
    cwd,
    help,
    version,
  };
}

export function getStringFlag(
  flags: Record<string, string | boolean | string[]>,
  key: string,
): string | undefined {
  const val = flags[key];
  if (typeof val === 'string') return val;
  if (Array.isArray(val) && val.length > 0) return val[0];
  return undefined;
}

export function getStringArrayFlag(
  flags: Record<string, string | boolean | string[]>,
  key: string,
): string[] {
  const val = flags[key];
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') return [val];
  return [];
}

export function getBoolFlag(
  flags: Record<string, string | boolean | string[]>,
  key: string,
): boolean {
  return flags[key] === true;
}

export function getIntFlag(
  flags: Record<string, string | boolean | string[]>,
  key: string,
): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    throw new Error(`Flag --${key} expects an integer, got "${raw}"`);
  }
  return parsed;
}
