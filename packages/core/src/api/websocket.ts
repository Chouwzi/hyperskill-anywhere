import type { HyperskillApiClient } from './client';
import type { StepikBasedSubmission } from './types';

export const CODE_TASK_CHECK_TIMEOUT_SEC = 120;
export const CENTRIFUGO_WS_URL = 'wss://hyperskill.org/ws/connection/websocket?cf_protocol_version=v2';

export interface PollingOptions {
  timeoutSec?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });

/**
 * Exponential backoff polling algorithm from HyperskillCheckConnector.periodicallyCheckSubmissionResult():
 * sleeps 1s, 2s, 4s, 8s, 16s, 32s, 64s (while delaySec < 120s).
 */
export async function pollSubmissionResult(
  api: Pick<HyperskillApiClient, 'getSubmission'>,
  initialSubmission: StepikBasedSubmission,
  options: PollingOptions = {},
): Promise<StepikBasedSubmission> {
  const timeoutSec = options.timeoutSec ?? CODE_TASK_CHECK_TIMEOUT_SEC;
  const sleep = options.sleepImpl ?? defaultSleep;

  let delaySec = 1;
  let current = initialSubmission;
  while (delaySec < timeoutSec && current.status === 'evaluation') {
    await sleep(delaySec * 1000);
    delaySec *= 2;
    current = await api.getSubmission(current.id);
  }
  return current;
}

export interface WebSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: unknown) => void): void;
}

export type WebSocketCtorLike = new (url: string) => WebSocketLike;

export interface WebSocketGradingOptions {
  api: HyperskillApiClient;
  userId: number;
  submitOverHttp: () => Promise<StepikBasedSubmission>;
  timeoutSec?: number;
  wsUrl?: string;
  webSocketCtor?: WebSocketCtorLike;
  sleepImpl?: (ms: number) => Promise<void>;
}

type WsState =
  | { kind: 'initial' }
  | { kind: 'connecting' }
  | { kind: 'subscribing' }
  | { kind: 'waiting'; submission: StepikBasedSubmission };

/**
 * Centrifugo v2 WebSocket real-time grading state machine matching
 * HyperskillCheckConnector.checkCodeTaskWithWebSockets() with clean HTTP polling fallback.
 */
export async function submitAndWaitViaCentrifugo(
  options: WebSocketGradingOptions,
): Promise<StepikBasedSubmission> {
  const timeoutSec = options.timeoutSec ?? CODE_TASK_CHECK_TIMEOUT_SEC;
  const wsCtor =
    options.webSocketCtor ??
    (typeof globalThis.WebSocket === 'function'
      ? (globalThis.WebSocket as unknown as WebSocketCtorLike)
      : undefined);

  if (!wsCtor) {
    const initial = await options.submitOverHttp();
    return pollSubmissionResult(options.api, initial, {
      timeoutSec,
      sleepImpl: options.sleepImpl,
    });
  }

  let wsToken: string;
  try {
    const tokenResp = await options.api.getWebSocketToken();
    wsToken = tokenResp.token;
    if (!wsToken) throw new Error('Empty WebSocket token');
  } catch {
    const initial = await options.submitOverHttp();
    return pollSubmissionResult(options.api, initial, {
      timeoutSec,
      sleepImpl: options.sleepImpl,
    });
  }

  const wsUrl = options.wsUrl ?? CENTRIFUGO_WS_URL;
  let state: WsState = { kind: 'initial' };
  const getSubmitted = (): StepikBasedSubmission | undefined =>
    state.kind === 'waiting' ? state.submission : undefined;

  const wsOutcome = await new Promise<
    { ok: true; submission: StepikBasedSubmission } | { ok: false; submitted?: StepikBasedSubmission }
  >((resolve) => {
    let finished = false;
    let ws: WebSocketLike;

    const finish = (
      outcome:
        | { ok: true; submission: StepikBasedSubmission }
        | { ok: false; submitted?: StepikBasedSubmission },
    ) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        // Ignore close errors
      }
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        submitted: getSubmitted(),
      });
    }, timeoutSec * 1000);
    timer.unref();

    try {
      ws = new wsCtor(wsUrl);
    } catch {
      finish({ ok: false });
      return;
    }

    ws.addEventListener('open', () => {
      state = { kind: 'connecting' };
      ws.send(JSON.stringify({ id: 1, connect: { token: wsToken } }));
    });

    ws.addEventListener('message', async (ev: unknown) => {
      if (finished) return;
      const rawData = (ev as { data?: unknown })?.data;
      const text = typeof rawData === 'string' ? rawData : String(rawData ?? '');
      // Centrifugo v2 may batch newline-delimited JSON frames
      const lines = text.split('\n').filter((l) => l.trim().length > 0);

      for (const line of lines) {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (msg.error) {
          finish({
            ok: false,
            submitted: getSubmitted(),
          });
          return;
        }

        if (state.kind === 'connecting' && msg.id === 1) {
          state = { kind: 'subscribing' };
          ws.send(
            JSON.stringify({
              id: 2,
              method: 1,
              subscribe: { channel: `submission#${options.userId}-0` },
            }),
          );
          continue;
        }

        if (state.kind === 'subscribing' && msg.id === 2) {
          try {
            const submission = await options.submitOverHttp();
            if (submission.status && submission.status !== 'evaluation') {
              finish({ ok: true, submission });
              return;
            }
            state = { kind: 'waiting', submission };
          } catch {
            finish({ ok: false });
          }
          continue;
        }

        if (state.kind === 'waiting') {
          const push = msg.push as { pub?: { data?: { submissions?: StepikBasedSubmission[] } } } | undefined;
          const pushedSubs = push?.pub?.data?.submissions;
          if (Array.isArray(pushedSubs)) {
            const waitingId = state.submission.id;
            const match = pushedSubs.find((s) => s.id === waitingId);
            if (match && match.status !== 'evaluation') {
              finish({ ok: true, submission: match });
              return;
            }
          }
        }
      }
    });

    ws.addEventListener('error', () => {
      finish({
        ok: false,
        submitted: getSubmitted(),
      });
    });

    ws.addEventListener('close', () => {
      finish({
        ok: false,
        submitted: getSubmitted(),
      });
    });
  });

  if (wsOutcome.ok) {
    return wsOutcome.submission;
  }

  // Fallback: if WS died before submitting, submit now; otherwise poll existing submission
  const submission = wsOutcome.submitted ?? (await options.submitOverHttp());
  return pollSubmissionResult(options.api, submission, {
    timeoutSec,
    sleepImpl: options.sleepImpl,
  });
}
