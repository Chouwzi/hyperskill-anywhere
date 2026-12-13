export interface AnsiStyler {
  bold(s: string): string;
  dim(s: string): string;
  red(s: string): string;
  green(s: string): string;
  yellow(s: string): string;
  blue(s: string): string;
  cyan(s: string): string;
  magenta(s: string): string;
}

export function createStyler(enabled: boolean): AnsiStyler {
  const wrap = (code: string) => (s: string) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    blue: wrap('34'),
    magenta: wrap('35'),
    cyan: wrap('36'),
  };
}

export function shouldUseColor(isTty: boolean): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false;
  if (process.env.FORCE_COLOR === '0') return false;
  if (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== '') return true;
  return isTty;
}

export function colorizeUnifiedDiff(diffText: string, s: AnsiStyler): string {
  return diffText
    .split('\n')
    .map((line) => {
      if (line.startsWith('+++') || line.startsWith('---')) return s.bold(line);
      if (line.startsWith('@@')) return s.cyan(line);
      if (line.startsWith('+')) return s.green(line);
      if (line.startsWith('-')) return s.red(line);
      return line;
    })
    .join('\n');
}

export function formatStatusBadge(status: string, s: AnsiStyler): string {
  switch (status) {
    case 'Solved':
    case 'correct':
      return s.green('✓ Solved');
    case 'Failed':
    case 'wrong':
      return s.red('✗ Failed');
    case 'evaluation':
      return s.yellow('… Evaluating');
    default:
      return s.dim('○ Unchecked');
  }
}

export function formatDiffStatusBadge(status: string, s: AnsiStyler): string {
  switch (status) {
    case 'ADDED':
      return s.green('[ADDED]    ');
    case 'DELETED':
      return s.red('[DELETED]  ');
    case 'MODIFIED':
      return s.yellow('[MODIFIED] ');
    default:
      return s.dim('[UNCHANGED]');
  }
}
