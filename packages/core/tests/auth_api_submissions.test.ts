import { describe, it, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AuthManager,
  buildAuthorizeUrl,
  buildCodeTaskSubmissionPayload,
  buildEduTaskSubmissionPayload,
  buildQuizSubmissionPayload,
  buildRedirectUri,
  buildRemoteEduTaskSubmissionPayload,
  computeS256Challenge,
  CredentialStore,
  generatePkcePair,
  getEduSubmissionRejectionReason,
  HYPERSKILL_CLIENT_ID,
  HyperskillApiClient,
  HyperskillAuthError,
  interpretSubmissionResult,
  parseCodeOrRedirectUrl,
  parseProjectIdOrUrl,
  pollSubmissionResult,
  selectCodeSubmissionLanguage,
  startOAuthLoopbackServer,
  submitAndWaitViaCentrifugo,
  validateOAuthCallbackRequest,
  type FetchLike,
  type WebSocketLike,
} from '../src';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('OAuth2 PKCE S256 & callback security', () => {
  it('generates valid S256 PKCE pairs and strict 127.0.0.1:63342..63362 authorize URLs', () => {
    const pkce = generatePkcePair();
    assert.equal(pkce.codeChallenge, computeS256Challenge(pkce.codeVerifier));
    assert.ok(!pkce.codeChallenge.includes('='));
    assert.ok(!pkce.codeChallenge.includes('+'));
    assert.ok(!pkce.codeChallenge.includes('/'));

    // Known RFC 7636 S256 test vector
    assert.equal(
      computeS256Challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );

    const redirectUri = buildRedirectUri(63342);
    assert.equal(redirectUri, 'http://127.0.0.1:63342/api/hyperskill/oauth');
    assert.throws(() => buildRedirectUri(8080), HyperskillAuthError);
    assert.throws(() => buildRedirectUri(63363), HyperskillAuthError);

    const authUrl = new URL(
      buildAuthorizeUrl({
        redirectUri,
        state: pkce.state,
        codeChallenge: pkce.codeChallenge,
      }),
    );
    assert.equal(authUrl.origin, 'https://hyperskill.org');
    assert.equal(authUrl.pathname, '/oauth2/authorize/');
    assert.equal(authUrl.searchParams.get('client_id'), HYPERSKILL_CLIENT_ID);
    assert.equal(authUrl.searchParams.get('scope'), 'read write');
    assert.equal(authUrl.searchParams.get('grant_type'), 'code');
    assert.equal(authUrl.searchParams.get('response_type'), 'code');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  });

  it('rejects non-empty Origin header, mismatched state, and OAuth errors on callback', () => {
    const expectedState = 'expected_state_token_123';

    // Non-empty Origin -> REJECT
    const originBlocked = validateOAuthCallbackRequest({
      url: `/api/hyperskill/oauth?code=abc&state=${expectedState}`,
      originHeader: 'https://evil.example',
      expectedState,
    });
    assert.equal(originBlocked.valid, false);
    assert.equal(originBlocked.errorCode, 'FORBIDDEN_ORIGIN');

    // Mismatched state -> REJECT
    const badState = validateOAuthCallbackRequest({
      url: '/api/hyperskill/oauth?code=abc&state=wrong_state',
      expectedState,
    });
    assert.equal(badState.valid, false);
    assert.equal(badState.errorCode, 'STATE_MISMATCH');

    // OAuth error -> REJECT
    const denied = validateOAuthCallbackRequest({
      url: '/api/hyperskill/oauth?error=access_denied',
      expectedState,
    });
    assert.equal(denied.valid, false);
    assert.equal(denied.errorCode, 'OAUTH_ERROR');

    // Valid callback (even with reversed query parameter order) -> ACCEPT
    const ok = validateOAuthCallbackRequest({
      url: `/api/hyperskill/oauth?state=${expectedState}&code=good_auth_code`,
      expectedState,
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.code, 'good_auth_code');
  });

  it('runs loopback OAuth server enforcing Origin and state checks over real HTTP', async () => {
    const state = 'loopback_state_xyz';
    const handle = await startOAuthLoopbackServer({ expectedState: state, timeoutMs: 5000 });
    try {
      assert.ok(handle.port >= 63342 && handle.port <= 63362);

      // Cross-origin probe gets 403
      const csrfResp = await fetch(`${handle.redirectUri}?code=stolen&state=${state}`, {
        headers: { Origin: 'https://attacker.test' },
      });
      assert.equal(csrfResp.status, 403);

      // Valid browser redirect gets 200 and resolves waitForCode
      const goodResp = await fetch(`${handle.redirectUri}?code=valid_code_777&state=${state}`);
      assert.equal(goodResp.status, 200);
      const received = await handle.waitForCode;
      assert.equal(received.code, 'valid_code_777');
    } finally {
      await handle.close();
    }
  });

  it('rejects guest accounts, persists manual PKCE state, refreshes proactively & reactively, and clears on invalid_grant', async () => {
    const cfgDir = await makeTempDir('hs-auth-store-');
    const store = new CredentialStore(cfgDir);

    // 1. Guest profile rejection
    const guestFetch: FetchLike = async () =>
      new Response(JSON.stringify({ profiles: [{ id: 1, fullname: 'Guest', is_guest: true }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    const guestAuth = new AuthManager({ store, fetchImpl: guestFetch });
    await assert.rejects(
      () => guestAuth.loginWithToken({ accessToken: 'fake-guest-tok' }),
      (err: unknown) => err instanceof HyperskillAuthError && err.code === 'GUEST_ACCOUNT',
    );
    assert.equal(await store.loadCredentials(), null);

    // 2. Manual PKCE pending file + URL paste completion
    let tokenCalls = 0;
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes('/oauth2/token/')) {
        tokenCalls++;
        if (tokenCalls === 1) {
          return new Response(
            JSON.stringify({ access_token: 'tok-v1', refresh_token: 'ref-v1', expires_in: 300 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (tokenCalls === 2) {
          return new Response(
            JSON.stringify({ access_token: 'tok-v2', refresh_token: 'ref-v2', expires_in: 36000 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ error: 'invalid_grant' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/profiles/current')) {
        return new Response(
          JSON.stringify({
            profiles: [{ id: 42, fullname: 'Test Learner', username: 'learner42', is_guest: false, project: 383 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200 });
    };

    const auth = new AuthManager({ store, fetchImpl: mockFetch });
    const pending = await auth.startManualLogin();
    const pastedUrl = `${pending.redirectUri}?code=manual_code_99&state=${pending.state}`;
    assert.equal(parseCodeOrRedirectUrl(pastedUrl, pending.state).code, 'manual_code_99');

    const creds = await auth.completeManualLogin(pastedUrl);
    assert.equal(creds.user?.id, 42);
    assert.equal(await store.loadPendingAuth(), null);

    // Proactive refresh triggers because expires_in was 300s (< 600s buffer!)
    const freshToken = await auth.getValidAccessToken();
    assert.equal(freshToken, 'tok-v2');

    // Revoked refresh token (`invalid_grant`) clears stored credentials!
    await assert.rejects(
      () => auth.refreshTokens(),
      (err: unknown) => err instanceof HyperskillAuthError && err.code === 'INVALID_GRANT',
    );
    assert.equal(await store.loadCredentials(), null);
  });

  it('performs single reactive 401 retry in HyperskillApiClient and appends ide_rpc_port', async () => {
    const cfgDir = await makeTempDir('hs-api-retry-');
    const store = new CredentialStore(cfgDir);
    await store.saveCredentials({
      accessToken: 'stale-token',
      refreshToken: 'valid-refresh',
      expiresAt: Math.floor(Date.now() / 1000) + 7200,
    });

    const seenUrls: string[] = [];
    const seenAuthHeaders: string[] = [];
    let profileAttempts = 0;

    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      const authHeader = (init?.headers as Record<string, string>)?.Authorization ?? '';
      if (url.includes('/oauth2/token/')) {
        return new Response(
          JSON.stringify({ access_token: 'refreshed-token', refresh_token: 'valid-refresh', expires_in: 36000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/profiles/current')) {
        seenAuthHeaders.push(authHeader);
        profileAttempts++;
        if (profileAttempts === 1) {
          return new Response('Access denied', { status: 401 });
        }
        return new Response(
          JSON.stringify({ profiles: [{ id: 7, fullname: 'Retry OK', email: 'test@example.com', is_guest: false, project: null }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200 });
    };

    const auth = new AuthManager({ store, fetchImpl });
    const api = new HyperskillApiClient({ auth, fetchImpl, ideRpcPort: 63342 });
    const profile = await api.getCurrentProfile();
    assert.equal(profile.id, 7);
    assert.deepEqual(seenAuthHeaders, ['Bearer stale-token', 'Bearer refreshed-token']);
    assert.ok(seenUrls.some((u) => u.includes('ide_rpc_port=63342')));
  });
});

describe('Submissions payloads, WebSocket state machine, and helpers', () => {
  it('constructs exact EduTask, RemoteEduTask, CodeTask, and QuizReply payloads', () => {
    // EduTask: score is string "1"|"0", version is 21, no check_profile
    const eduPass = buildEduTaskSubmissionPayload(
      111,
      [
        { name: 'src/Main.java', text: 'class Main {}\n', is_visible: true },
        { name: 'test/Tests.java', text: 'class Tests {}\n', is_visible: false },
      ],
      { status: 'Solved', message: 'Congratulations!' },
    );
    assert.deepEqual(eduPass, {
      attempt: 111,
      reply: {
        score: '1',
        solution: [
          { name: 'src/Main.java', text: 'class Main {}\n', is_visible: true },
          { name: 'test/Tests.java', text: 'class Tests {}\n', is_visible: false },
        ],
        feedback: { message: 'Congratulations!' },
        version: 21,
      },
    });
    assert.equal('check_profile' in eduPass.reply, false);

    const eduFail = buildEduTaskSubmissionPayload(112, [], { status: 'Failed', message: 'Wrong answer' });
    assert.equal((eduFail.reply as { score: string }).score, '0');

    // RemoteEduTask: score is "", check_profile present, feedback null, version 21
    const remoteEdu = buildRemoteEduTaskSubmissionPayload(222, [], 'java_17_profile');
    assert.equal((remoteEdu.reply as { score: string }).score, '');
    assert.equal((remoteEdu.reply as { check_profile: string }).check_profile, 'java_17_profile');
    assert.equal((remoteEdu.reply as { version: number }).version, 21);

    // CodeTask: code normalized to LF, version 21
    const codeSub = buildCodeTaskSubmissionPayload(333, 'print(1)\r\nprint(2)\r\n', 'python3.10');
    assert.deepEqual(codeSub, {
      attempt: 333,
      reply: { code: 'print(1)\nprint(2)\n', language: 'python3.10', version: 21 },
    });

    // QuizReply: MUST OMIT `version` even if accidentally injected!
    const quizSub = buildQuizSubmissionPayload(
      444,
      { choices: [false, true, false], version: 21 } as unknown as { choices: boolean[] },
    );
    assert.equal('version' in quizSub.reply, false);
    assert.deepEqual(quizSub, { attempt: 444, reply: { choices: [false, true, false] } });

    // Server rejection & status interpretation
    assert.equal(
      getEduSubmissionRejectionReason({ id: 1, attempt: 1, status: 'rejected', hint: 'Tampered test' }, 'Solved'),
      'Tampered test',
    );
    assert.equal(
      getEduSubmissionRejectionReason({ id: 1, attempt: 1, status: 'correct' }, 'Solved'),
      null,
    );
    assert.equal(interpretSubmissionResult({ id: 1, attempt: 1, status: 'wrong', hint: 'Try again' }).status, 'Failed');
    assert.equal(interpretSubmissionResult({ id: 1, attempt: 1, status: 'correct' }).status, 'Solved');
  });

  it('parses project IDs/URLs and selects highest code_templates language version', () => {
    assert.deepEqual(parseProjectIdOrUrl('383'), { projectId: 383 });
    assert.deepEqual(
      parseProjectIdOrUrl('https://hyperskill.org/projects/383/stages/2286/implement'),
      { projectId: 383, stageId: 2286 },
    );
    assert.equal(
      selectCodeSubmissionLanguage('java', { java11: '...', java17: '...', python3: '...' }),
      'java17',
    );
  });

  it('drives Centrifugo v2 WebSocket state machine and falls back cleanly to exponential polling', async () => {
    // 1. Happy path via mock Centrifugo v2 WebSocket
    const sentFrames: Array<Record<string, unknown>> = [];

    class MockCentrifugoWs implements WebSocketLike {
      private listeners: Record<string, Array<(ev: unknown) => void>> = {};
      constructor(_url: string) {
        queueMicrotask(() => this.emit('open', {}));
      }
      addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: unknown) => void): void {
        (this.listeners[type] ??= []).push(listener);
      }
      send(data: string): void {
        const frame = JSON.parse(data) as Record<string, unknown>;
        sentFrames.push(frame);
        if (frame.id === 1) {
          queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id: 1, connect: {} }) }));
        } else if (frame.id === 2) {
          queueMicrotask(() => {
            this.emit('message', { data: JSON.stringify({ id: 2, subscribe: {} }) });
            setTimeout(() => {
              this.emit('message', {
                data: JSON.stringify({
                  push: {
                    pub: {
                      data: {
                        submissions: [{ id: 555, attempt: 10, status: 'correct', hint: 'Great!' }],
                      },
                    },
                  },
                }),
              });
            }, 15);
          });
        }
      }
      close(): void {
        // no-op
      }
      private emit(type: string, ev: unknown): void {
        for (const fn of this.listeners[type] ?? []) fn(ev);
      }
    }

    const fakeApi = {
      getWebSocketToken: async () => ({ token: 'ws-tok-123', url: 'wss://hyperskill.org/ws' }),
      getSubmission: async () => ({ id: 555, attempt: 10, status: 'correct' }),
    } as unknown as HyperskillApiClient;

    const wsResult = await submitAndWaitViaCentrifugo({
      api: fakeApi,
      userId: 99,
      webSocketCtor: MockCentrifugoWs,
      submitOverHttp: async () => ({ id: 555, attempt: 10, status: 'evaluation' }),
    });
    assert.equal(wsResult.status, 'correct');
    assert.deepEqual(sentFrames[0], { id: 1, connect: { token: 'ws-tok-123' } });
    assert.deepEqual(sentFrames[1], { id: 2, method: 1, subscribe: { channel: 'submission#99-0' } });

    // 2. Exponential backoff polling schedule (1s, 2s, 4s...)
    const delays: number[] = [];
    let polls = 0;
    const polled = await pollSubmissionResult(
      {
        getSubmission: async (id) => {
          polls++;
          return { id, attempt: 1, status: polls >= 3 ? 'correct' : 'evaluation' };
        },
      },
      { id: 777, attempt: 1, status: 'evaluation' },
      { sleepImpl: async (ms) => { delays.push(ms); } },
    );
    assert.equal(polled.status, 'correct');
    assert.deepEqual(delays, [1000, 2000, 4000]);
  });
});
