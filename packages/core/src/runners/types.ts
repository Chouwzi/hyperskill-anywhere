import type { CheckStatus } from '../course/types';

export type LocalCheckStatus = CheckStatus | 'Error';

export interface TestCaseResult {
  name: string;
  passed: boolean;
  message?: string;
  expected?: string;
  actual?: string;
  durationMs?: number;
}

export interface LocalCheckResult {
  passed: boolean;
  status: LocalCheckStatus;
  message: string;
  details?: string;
  expected?: string;
  actual?: string;
  testResults: TestCaseResult[];
  durationMs: number;
  /** True for remote-graded tasks (CodeTask, RemoteEduTask, QuizTask, Shell EduTask) */
  noLocalCheck?: boolean;
}

export interface CommandExecOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  stdin?: string;
  timeoutMs?: number;
}

export interface CommandExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut?: boolean;
}

export type CommandExecutor = (
  command: string,
  args: string[],
  options: CommandExecOptions,
) => Promise<CommandExecResult>;
