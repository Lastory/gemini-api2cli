/**
 * @license
 * Copyright 2026 gemini-api2cli contributors
 * SPDX-License-Identifier: LicenseRef-CNC-1.0
 */

import { EventEmitter } from 'node:events';
import type {
  SpawnOptions,
  ChildProcessWithoutNullStreams,
} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import express from 'express';
import { OAuth2Client } from 'google-auth-library';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPromptApiRouter,
  PROMPT_API_OPENAI_COMPLETIONS_ROUTE,
  PROMPT_API_STANDARD_CHAT_COMPLETIONS_ROUTE,
  PROMPT_API_CONSOLE_ROUTE,
  PROMPT_API_CREDENTIAL_ROUTE,
  PROMPT_API_CREDENTIALS_ROUTE,
  PROMPT_API_CREDENTIAL_LOGIN_ROUTE,
  PROMPT_API_CREDENTIAL_LOGIN_COMPLETE_ROUTE,
  PROMPT_API_CREDENTIAL_LOGIN_STATUS_ROUTE,
  PROMPT_API_CURRENT_CREDENTIAL_ROUTE,
  PROMPT_API_CURRENT_MODEL_ROUTE,
  PROMPT_API_HEALTH_ROUTE,
  PROMPT_API_MODELS_ROUTE,
  PROMPT_API_OPENAI_MODELS_ROUTE,
  PROMPT_API_QUOTA_ROUTE,
  PROMPT_API_QUOTAS_ROUTE,
  PROMPT_API_INPUT_COMPARISON_ROUTE,
  applyCredentialCooldown,
  isCooledDown,
  parseQuotaResetTimeStamp,
  parseRetryDelayMs,
  type PromptApiDependencies,
  type PromptApiState,
} from './promptApi.js';
import { PromptCredentialStore } from './promptCredentialStore.js';
import type { AcpProcessPool } from './acpProcessPool.js';
import { CodeAssistServer } from '@google/gemini-cli-core';

// Set a fixed auth token for tests so the auth middleware passes.
const TEST_TOKEN = 'test-token-for-tests';
process.env['GEMINI_PROMPT_API_TOKEN'] = TEST_TOKEN;

type MockChildProcess = ChildProcessWithoutNullStreams &
  EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    emitClose: (exitCode: number | null) => void;
  };

function createMockChildProcess(): MockChildProcess {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let closed = false;

  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr],
    pid: 1234,
    spawnfile: process.execPath,
    spawnargs: [],
    connected: false,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    [Symbol.dispose]: vi.fn(),
    kill: vi.fn(() => {
      if (closed) {
        return true;
      }
      closed = true;
      child.killed = true;
      stdout.end();
      stderr.end();
      emitter.emit('close', null);
      return true;
    }),
    disconnect: vi.fn(),
    send: vi.fn(),
    ref: vi.fn(),
    unref: vi.fn(),
    emitClose: (exitCode: number | null) => {
      if (closed) {
        return;
      }
      closed = true;
      child.exitCode = exitCode;
      stdout.end();
      stderr.end();
      emitter.emit('close', exitCode);
    },
  });

  return child as unknown as MockChildProcess;
}

type MockSpawnOptions = Pick<SpawnOptions, 'cwd' | 'env'>;

function createTestApp(overrides: PromptApiDependencies): express.Express {
  const app = express();
  app.use(express.json());
  // Inject the test auth token into every request so auth middleware passes.
  app.use((req, _res, next) => {
    if (!req.headers['authorization']) {
      req.headers['authorization'] = `Bearer ${TEST_TOKEN}`;
    }
    next();
  });
  app.use(createPromptApiRouter(overrides));
  return app;
}

describe('Prompt API routes', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const tempDir of tempDirs) {
      rmSync(tempDir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it.skip('returns aggregated assistant text for JSON chat requests (legacy one-shot CLI mode)', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const credentialStoreRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
    );
    tempDirs.push(credentialStoreRoot);
    const sourceGeminiCliHome = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-home-'),
    );
    tempDirs.push(sourceGeminiCliHome);
    const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
    writeFileSync(fakeCliEntry, '// fake cli entry\n');
    const sourceGeminiDir = path.join(sourceGeminiCliHome, '.gemini');
    mkdirSync(sourceGeminiDir, { recursive: true });
    writeFileSync(
      path.join(sourceGeminiDir, 'oauth_creds.json'),
      JSON.stringify({ access_token: 'test-token' }),
      { encoding: 'utf8', flag: 'w' },
    );
    writeFileSync(
      path.join(sourceGeminiDir, 'gemini-credentials.json'),
      'encrypted-credentials',
      { encoding: 'utf8', flag: 'w' },
    );

    let capturedPromptOverridePath: string | undefined;
    let capturedSystemPrompt: string | undefined;
    let capturedCwd: string | undefined;
    let capturedGeminiCliHome: string | undefined;
    let capturedOauthCreds: string | undefined;
    let capturedEncryptedCredentials: string | undefined;
    let capturedGoogleAuthEnv: string | undefined;
    let capturedArgs: string[] = [];

    const spawnProcess = ((
      command: string,
      argsOrOptions?: readonly string[] | MockSpawnOptions,
      maybeOptions?: MockSpawnOptions,
    ) => {
      expect(command).toBe(process.execPath);
      let args: readonly string[] = [];
      let options: MockSpawnOptions | undefined;
      if (Array.isArray(argsOrOptions)) {
        args = argsOrOptions;
        options = maybeOptions;
      } else {
        options = argsOrOptions as MockSpawnOptions | undefined;
      }
      capturedArgs = [...args];
      const rawCwd = options?.cwd;
      capturedCwd = typeof rawCwd === 'string' ? rawCwd : rawCwd?.toString();

      const env = options?.env;
      capturedPromptOverridePath = env?.['GEMINI_SYSTEM_MD'];
      capturedGeminiCliHome = env?.['GEMINI_CLI_HOME'];
      capturedGoogleAuthEnv = env?.['GOOGLE_GENAI_USE_GCA'];
      capturedSystemPrompt = capturedPromptOverridePath
        ? readFileSync(capturedPromptOverridePath, 'utf8')
        : undefined;
      if (capturedGeminiCliHome) {
        const isolatedGeminiDir = path.join(capturedGeminiCliHome, '.gemini');
        const isolatedOauthCreds = path.join(
          isolatedGeminiDir,
          'oauth_creds.json',
        );
        const isolatedEncryptedCreds = path.join(
          isolatedGeminiDir,
          'gemini-credentials.json',
        );
        capturedOauthCreds = existsSync(isolatedOauthCreds)
          ? readFileSync(isolatedOauthCreds, 'utf8')
          : undefined;
        capturedEncryptedCredentials = existsSync(isolatedEncryptedCreds)
          ? readFileSync(isolatedEncryptedCreds, 'utf8')
          : undefined;
      }

      const child = createMockChildProcess();
      setTimeout(() => {
        child.stdout.write(
          `${JSON.stringify({
            type: 'init',
            timestamp: '2026-03-23T00:00:00.000Z',
          })}\n`,
        );
        child.stdout.write(
          `${JSON.stringify({
            type: 'message',
            role: 'assistant',
            content: 'Hello ',
            delta: true,
          })}\n`,
        );
        child.stdout.write(
          `${JSON.stringify({
            type: 'message',
            role: 'assistant',
            content: 'world',
            delta: true,
          })}\n`,
        );
        child.emitClose(0);
      }, 0);
      return child;
    }) as unknown as PromptApiDependencies['spawnProcess'];

    const app = createTestApp({
      workspaceRoot,
      cliEntryPath: fakeCliEntry,
      spawnProcess,
      sourceGeminiCliHome,
      credentialStoreRoot,
      timeoutMs: 5000,
    });

    process.env['GEMINI_SYSTEM_MD'] = 'C:\\should-not-pass.md';
    const response = await request(app)
      .post(PROMPT_API_OPENAI_COMPLETIONS_ROUTE)
      .send({
        messages: [
          { role: 'system', content: 'You are a very focused assistant.' },
          { role: 'user', content: 'Say hello' },
        ],
        model: 'gemini-2.5-pro',
      });
    delete process.env['GEMINI_SYSTEM_MD'];

    expect(response.status).toBe(200);
    expect(response.body.object).toBe('chat.completion');
    expect(response.body.choices[0].message.content).toBe('Hello world');
    expect(response.body.choices[0].finish_reason).toBe('stop');
    expect(capturedSystemPrompt).toBe('You are a very focused assistant.');
    expect(capturedCwd).toBeDefined();
    expect(capturedCwd).not.toBe(workspaceRoot);
    expect(capturedGeminiCliHome).toBeDefined();
    expect(capturedGeminiCliHome).not.toBe(sourceGeminiCliHome);
    expect(capturedOauthCreds).toContain('test-token');
    expect(capturedEncryptedCredentials).toBe('encrypted-credentials');
    expect(capturedGoogleAuthEnv).toBe('true');
    expect(capturedArgs).toEqual(
      expect.arrayContaining([
        '--prompt',
        'Say hello',
        '--output-format',
        'stream-json',
        '--model',
        'gemini-2.5-pro',
      ]),
    );
    expect(capturedPromptOverridePath).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(existsSync(capturedPromptOverridePath!)).toBe(false);
    expect(existsSync(capturedGeminiCliHome!)).toBe(false);
  });

  it('lists and updates the default prompt API model', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
    writeFileSync(fakeCliEntry, '// fake cli entry\n');

    const spawnProcess = ((
      _command?: string,
      _argsOrOptions?: readonly string[] | MockSpawnOptions,
      _maybeOptions?: MockSpawnOptions,
    ) => {
      const child = createMockChildProcess();
      setTimeout(() => {
        child.stdout.write(
          `${JSON.stringify({
            type: 'message',
            role: 'assistant',
            content: 'ok',
            delta: true,
          })}\n`,
        );
        child.emitClose(0);
      }, 0);
      return child;
    }) as unknown as PromptApiDependencies['spawnProcess'];

    const app = createTestApp({
      workspaceRoot,
      cliEntryPath: fakeCliEntry,
      spawnProcess,
      timeoutMs: 5000,
    });

    const healthResponse = await request(app).get(PROMPT_API_HEALTH_ROUTE);
    expect(healthResponse.status).toBe(200);
    expect(healthResponse.body.sessionPolicy).toBe('per-request');

    const modelsResponse = await request(app).get(PROMPT_API_MODELS_ROUTE);
    expect(modelsResponse.status).toBe(200);
    expect(modelsResponse.body.currentModel).toMatchObject({
      id: 'gemini-3.8-flash',
      label: 'gemini-3.8-flash',
      known: true,
    });
    expect(modelsResponse.body.sessionPolicy).toBe('per-request');
    expect(modelsResponse.body.object).toBe('list');
    expect(Array.isArray(modelsResponse.body.data)).toBe(true);
    expect(modelsResponse.body.data.length).toBeGreaterThan(0);
    expect(modelsResponse.body.data[0]).toMatchObject({
      id: expect.any(String),
      object: 'model',
      created: 1700000000,
      owned_by: 'google',
    });
    expect(Array.isArray(modelsResponse.body.models)).toBe(true);
    expect(modelsResponse.body.models.length).toBeGreaterThan(0);
    expect(modelsResponse.body.models).toContainEqual(
      expect.objectContaining({
        id: 'gemini-4-carbon',
        label: 'Gemini 4 Carbon',
        kind: 'pro',
      }),
    );
    expect(modelsResponse.body.models).toContainEqual(
      expect.objectContaining({
        id: 'gemini-4-argon',
        label: 'Gemini 4 Argon',
        kind: 'pro',
      }),
    );
    expect(modelsResponse.body.models).toContainEqual(
      expect.objectContaining({
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        kind: 'flash',
        isPreview: false,
      }),
    );
    expect(modelsResponse.body.models).toContainEqual(
      expect.objectContaining({
        id: 'gemini-4-hydrogen',
        label: 'Gemini 4 Hydrogen',
        kind: 'flash',
        isPreview: false,
      }),
    );
    expect(modelsResponse.body.aliases).toEqual([]);

    const carbonUpdateResponse = await request(app)
      .put(PROMPT_API_CURRENT_MODEL_ROUTE)
      .send({ model: 'gemini-4-carbon' });
    expect(carbonUpdateResponse.status).toBe(200);
    expect(carbonUpdateResponse.body.currentModel).toMatchObject({
      id: 'gemini-4-carbon',
      label: 'Gemini 4 Carbon',
      kind: 'pro',
      known: true,
    });

    const argonUpdateResponse = await request(app)
      .put(PROMPT_API_CURRENT_MODEL_ROUTE)
      .send({ model: 'gemini-4-argon' });
    expect(argonUpdateResponse.status).toBe(200);
    expect(argonUpdateResponse.body.currentModel).toMatchObject({
      id: 'gemini-4-argon',
      label: 'Gemini 4 Argon',
      kind: 'pro',
      known: true,
    });

    const updateResponse = await request(app)
      .put(PROMPT_API_CURRENT_MODEL_ROUTE)
      .send({ model: 'gemini-4-hydrogen' });
    expect(updateResponse.status).toBe(200);
    expect(updateResponse.body.currentModel).toMatchObject({
      id: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen',
      kind: 'flash',
      known: true,
    });

    const currentResponse = await request(app).get(
      PROMPT_API_CURRENT_MODEL_ROUTE,
    );
    expect(currentResponse.status).toBe(200);
    expect(currentResponse.body.currentModel).toMatchObject({
      id: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen',
      kind: 'flash',
      known: true,
    });
  });

  it('logs in and switches credentials without requiring chat requests to specify them', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const credentialStoreRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
    );
    tempDirs.push(credentialStoreRoot);
    const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
    writeFileSync(fakeCliEntry, '// fake cli entry\n');

    const spawnProcess = ((
      _command?: string,
      _argsOrOptions?: readonly string[] | MockSpawnOptions,
      _maybeOptions?: MockSpawnOptions,
    ) => {
      const child = createMockChildProcess();

      setTimeout(() => {
        child.stdout.write(
          `${JSON.stringify({
            type: 'message',
            role: 'assistant',
            content: 'ok',
            delta: true,
          })}\n`,
        );
        child.emitClose(0);
      }, 0);
      return child;
    }) as unknown as PromptApiDependencies['spawnProcess'];

    const app = createTestApp({
      workspaceRoot,
      cliEntryPath: fakeCliEntry,
      credentialStoreRoot,
      spawnProcess,
      timeoutMs: 5000,
    });

    vi.spyOn(OAuth2Client.prototype, 'getToken').mockImplementation(
      (async () => ({
        tokens: {
          access_token: 'credential-token',
          refresh_token: 'credential-refresh-token',
          token_type: 'Bearer',
        },
        res: undefined,
      })) as never,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ email: 'tester@example.com' }),
      }),
    );

    const loginResponse = await request(app)
      .post(PROMPT_API_CREDENTIAL_LOGIN_ROUTE)
      .send({ label: 'Primary Google' });
    expect(loginResponse.status).toBe(202);
    expect(loginResponse.body.credential).toMatchObject({
      label: 'Primary Google',
      isCurrent: false,
    });
    expect(loginResponse.body.login.status).toBe('awaiting_callback');
    expect(loginResponse.body.login.authUrl).toContain('https://');
    expect(loginResponse.body.login.redirectUri).toContain('http://127.0.0.1:');

    const loginStatusResponse = await request(app).get(
      PROMPT_API_CREDENTIAL_LOGIN_STATUS_ROUTE.replace(
        ':loginId',
        loginResponse.body.login.loginId as string,
      ),
    );
    expect(loginStatusResponse.status).toBe(200);
    expect(loginStatusResponse.body.login.status).toBe('awaiting_callback');

    const authUrl = new URL(loginResponse.body.login.authUrl as string);
    const state = authUrl.searchParams.get('state');
    const callbackUrl = `${loginResponse.body.login.redirectUri}?code=test-auth-code&state=${state}`;

    const completeResponse = await request(app)
      .post(
        PROMPT_API_CREDENTIAL_LOGIN_COMPLETE_ROUTE.replace(
          ':loginId',
          loginResponse.body.login.loginId as string,
        ),
      )
      .send({ callbackUrl });
    expect(completeResponse.status).toBe(200);
    expect(completeResponse.body.login.status).toBe('succeeded');

    const credentialsResponse = await request(app).get(
      PROMPT_API_CREDENTIALS_ROUTE,
    );
    expect(credentialsResponse.status).toBe(200);
    expect(credentialsResponse.body.credentials).toHaveLength(1);
    expect(credentialsResponse.body.credentials[0]).toMatchObject({
      email: 'tester@example.com',
      isCurrent: true,
    });
    const credentialId = credentialsResponse.body.credentials[0].id as string;

    const currentCredentialResponse = await request(app).get(
      PROMPT_API_CURRENT_CREDENTIAL_ROUTE,
    );
    expect(currentCredentialResponse.status).toBe(200);
    expect(currentCredentialResponse.body.currentCredential).toMatchObject({
      id: credentialId,
      email: 'tester@example.com',
      isCurrent: true,
    });

    const switchResponse = await request(app)
      .put(PROMPT_API_CURRENT_CREDENTIAL_ROUTE)
      .send({ credentialId });
    expect(switchResponse.status).toBe(200);
    expect(switchResponse.body.currentCredential.id).toBe(credentialId);
  });

  it('returns quota data for all credentials or a specific credential', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const credentialStoreRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
    );
    tempDirs.push(credentialStoreRoot);
    const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
    writeFileSync(fakeCliEntry, '// fake cli entry\n');

    const credentialStore = new PromptCredentialStore(credentialStoreRoot);
    const primaryCredential = await credentialStore.createCredential(
      'Primary Google',
      'cred-primary',
    );
    const primaryGeminiDir = path.join(
      credentialStore.getCredentialHomeDir(primaryCredential.id),
      '.gemini',
    );
    mkdirSync(primaryGeminiDir, { recursive: true });
    writeFileSync(
      path.join(primaryGeminiDir, 'oauth_creds.json'),
      JSON.stringify({
        access_token: 'quota-token',
        refresh_token: 'quota-refresh-token',
        token_type: 'Bearer',
      }),
    );
    writeFileSync(
      path.join(primaryGeminiDir, 'google_accounts.json'),
      JSON.stringify({ active: 'quota@example.com', old: [] }),
    );
    await credentialStore.markCredentialLoggedIn(primaryCredential.id);
    await credentialStore.setCurrentCredential(primaryCredential.id);

    await credentialStore.createCredential(
      'Secondary Google',
      'cred-secondary',
    );

    vi.spyOn(CodeAssistServer.prototype, 'loadCodeAssist').mockResolvedValue({
      currentTier: { id: 'standard-tier', name: 'Standard' },
      cloudaicompanionProject: 'test-project',
      paidTier: {
        id: 'paid-tier',
        name: 'Paid',
        availableCredits: [
          { creditType: 'GOOGLE_ONE_AI', creditAmount: '321' },
        ],
      },
    });
    vi.spyOn(CodeAssistServer.prototype, 'retrieveUserQuota').mockResolvedValue(
      {
        buckets: [
          {
            modelId: 'gemini-2.5-pro',
            remainingAmount: '75',
            remainingFraction: 0.75,
            resetTime: '2026-03-25T00:00:00.000Z',
            tokenType: 'TOKENS',
          },
        ],
      },
    );

    const app = createTestApp({
      workspaceRoot,
      cliEntryPath: fakeCliEntry,
      credentialStoreRoot,
      timeoutMs: 5000,
    });

    const allQuotasResponse = await request(app).get(PROMPT_API_QUOTAS_ROUTE);
    expect(allQuotasResponse.status).toBe(200);
    expect(allQuotasResponse.body.currentCredentialId).toBe('cred-primary');
    expect(allQuotasResponse.body.quotas).toHaveLength(2);
    const primaryQuota = allQuotasResponse.body.quotas.find(
      (quota: { credential?: { id?: string } }) =>
        quota.credential?.id === 'cred-primary',
    );
    const secondaryQuota = allQuotasResponse.body.quotas.find(
      (quota: { credential?: { id?: string } }) =>
        quota.credential?.id === 'cred-secondary',
    );
    expect(primaryQuota).toBeDefined();
    expect(secondaryQuota).toBeDefined();
    expect(primaryQuota).toMatchObject({
      status: 'ok',
      projectId: 'test-project',
      userTier: 'paid-tier',
      userTierName: 'Paid',
      creditBalance: 321,
    });
    expect(primaryQuota!.quotaSummary).toMatchObject({
      totals: {
        remaining: 75,
        limit: 100,
        resetTime: '2026-03-25T00:00:00.000Z',
      },
    });
    expect(secondaryQuota).toMatchObject({
      credential: {
        id: 'cred-secondary',
      },
      status: 'not_logged_in',
    });

    const singleQuotaResponse = await request(app).get(
      PROMPT_API_QUOTA_ROUTE.replace(':credentialId', 'cred-primary'),
    );
    expect(singleQuotaResponse.status).toBe(200);
    expect(singleQuotaResponse.body).toMatchObject({
      status: 'ok',
      credential: {
        id: 'cred-primary',
        isCurrent: true,
      },
      projectId: 'test-project',
      userTier: 'paid-tier',
      creditBalance: 321,
    });
    expect(singleQuotaResponse.body.quota.buckets).toHaveLength(1);
  });

  it('keeps quota totals nullable when only remainingFraction is returned', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const credentialStoreRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
    );
    tempDirs.push(credentialStoreRoot);
    const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
    writeFileSync(fakeCliEntry, '// fake cli entry\n');

    const credentialStore = new PromptCredentialStore(credentialStoreRoot);
    const credential = await credentialStore.createCredential(
      'Fraction Only',
      'cred-fraction-only',
    );
    const geminiDir = path.join(
      credentialStore.getCredentialHomeDir(credential.id),
      '.gemini',
    );
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(
      path.join(geminiDir, 'oauth_creds.json'),
      JSON.stringify({
        access_token: 'fraction-token',
        refresh_token: 'fraction-refresh-token',
        token_type: 'Bearer',
      }),
    );
    await credentialStore.markCredentialLoggedIn(credential.id);
    await credentialStore.setCurrentCredential(credential.id);

    vi.spyOn(CodeAssistServer.prototype, 'loadCodeAssist').mockResolvedValue({
      currentTier: { id: 'google-one-ai-pro', name: 'Google One AI Pro' },
      cloudaicompanionProject: 'fraction-project',
    });
    vi.spyOn(CodeAssistServer.prototype, 'retrieveUserQuota').mockResolvedValue(
      {
        buckets: [
          {
            modelId: 'gemini-2.5-pro',
            remainingFraction: 1,
            resetTime: '2026-03-25T08:48:48.000Z',
            tokenType: 'TOKENS',
          },
          {
            modelId: 'gemini-2.5-flash',
            remainingFraction: 1,
            resetTime: '2026-03-25T08:48:48.000Z',
            tokenType: 'TOKENS',
          },
        ],
      },
    );

    const app = createTestApp({
      workspaceRoot,
      cliEntryPath: fakeCliEntry,
      credentialStoreRoot,
      timeoutMs: 5000,
    });

    const response = await request(app).get(
      PROMPT_API_QUOTA_ROUTE.replace(':credentialId', credential.id),
    );

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
    expect(response.body.quotaSummary.totals).toMatchObject({
      remaining: null,
      limit: null,
      minRemainingFractionPercent: 100,
      maxRemainingFractionPercent: 100,
      allModelsFull: true,
      modelCount: 2,
      resetTime: '2026-03-25T08:48:48.000Z',
    });
    expect(response.body.quotaSummary.models).toHaveLength(2);
  });

  it('serves the management console and deletes credentials through the API', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const credentialStoreRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
    );
    tempDirs.push(credentialStoreRoot);
    const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
    writeFileSync(fakeCliEntry, '// fake cli entry\n');

    const credentialStore = new PromptCredentialStore(credentialStoreRoot);
    const credential = await credentialStore.createCredential(
      'Delete Me',
      'cred-delete',
    );
    await credentialStore.setCurrentCredential(credential.id);

    const app = createTestApp({
      workspaceRoot,
      cliEntryPath: fakeCliEntry,
      credentialStoreRoot,
      timeoutMs: 5000,
    });

    const consoleResponse = await request(app).get(PROMPT_API_CONSOLE_ROUTE);
    expect(consoleResponse.status).toBe(200);
    expect(consoleResponse.headers['content-type']).toContain('text/html');
    expect(consoleResponse.text).toContain('Gemini');
    expect(consoleResponse.text).toContain('/v1/openai/v1/chat/completions');
    expect(consoleResponse.text).toContain(
      "api('/v1/acp/workers/' + encodeURIComponent(credentialId)",
    );

    const deleteOneResponse = await request(app).delete(
      PROMPT_API_CREDENTIAL_ROUTE.replace(':credentialId', credential.id),
    );
    expect(deleteOneResponse.status).toBe(200);
    expect(deleteOneResponse.body.deletedCredentialId).toBe('cred-delete');

    const credentialsAfterDelete = await request(app).get(
      PROMPT_API_CREDENTIALS_ROUTE,
    );
    expect(credentialsAfterDelete.status).toBe(200);
    expect(credentialsAfterDelete.body.credentials).toHaveLength(0);

    await credentialStore.createCredential('Delete All', 'cred-delete-all');
    await credentialStore.setCurrentCredential('cred-delete-all');

    const deleteAllResponse = await request(app).delete(
      PROMPT_API_CREDENTIALS_ROUTE,
    );
    expect(deleteAllResponse.status).toBe(200);
    expect(deleteAllResponse.body.currentCredentialId).toBeNull();
    expect(deleteAllResponse.body.credentials).toHaveLength(0);
  });

  it('manages credential disabled state via PATCH /v1/credentials/:credentialId', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const credentialStoreRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
    );
    tempDirs.push(credentialStoreRoot);

    const credentialStore = new PromptCredentialStore(credentialStoreRoot);
    await credentialStore.createCredential('Cred One', 'cred-1');
    await credentialStore.createCredential('Cred Two', 'cred-2');
    await credentialStore.setCurrentCredential('cred-1');

    const app = createTestApp({
      sourceGeminiCliHome: workspaceRoot,
      credentialStoreRoot,
    });

    // Initial check: neither is disabled
    const listRes1 = await request(app).get(PROMPT_API_CREDENTIALS_ROUTE);
    expect(listRes1.status).toBe(200);
    expect(listRes1.body.currentCredentialId).toBe('cred-1');
    expect(listRes1.body.credentials[0].disabled).toBe(false);
    expect(listRes1.body.credentials[1].disabled).toBe(false);

    // Disable cred-2 via PATCH
    const patchRes1 = await request(app)
      .patch(PROMPT_API_CREDENTIAL_ROUTE.replace(':credentialId', 'cred-2'))
      .send({ disabled: true });
    expect(patchRes1.status).toBe(200);
    expect(patchRes1.body.credential.id).toBe('cred-2');
    expect(patchRes1.body.credential.disabled).toBe(true);

    // Trying to select disabled cred-2 as current should be rejected with 400
    const switchDisabledRes = await request(app)
      .put(PROMPT_API_CURRENT_CREDENTIAL_ROUTE)
      .send({ credentialId: 'cred-2' });
    expect(switchDisabledRes.status).toBe(400);
    expect(switchDisabledRes.body.error).toContain(
      'Cannot set disabled credential',
    );

    // Disabling current credential cred-1 should automatically clear currentCredentialId
    const patchRes2 = await request(app)
      .patch(PROMPT_API_CREDENTIAL_ROUTE.replace(':credentialId', 'cred-1'))
      .send({ disabled: true });
    expect(patchRes2.status).toBe(200);
    expect(patchRes2.body.credential.disabled).toBe(true);

    const listRes2 = await request(app).get(PROMPT_API_CREDENTIALS_ROUTE);
    expect(listRes2.body.currentCredentialId).toBeNull();

    // Re-enable cred-2
    const enableRes = await request(app)
      .patch(PROMPT_API_CREDENTIAL_ROUTE.replace(':credentialId', 'cred-2'))
      .send({ disabled: false });
    expect(enableRes.status).toBe(200);
    expect(enableRes.body.credential.disabled).toBe(false);

    // Now cred-2 can be set as current
    const switchRes = await request(app)
      .put(PROMPT_API_CURRENT_CREDENTIAL_ROUTE)
      .send({ credentialId: 'cred-2' });
    expect(switchRes.status).toBe(200);
    expect(switchRes.body.currentCredential.id).toBe('cred-2');

    // Reject non-boolean disabled
    const badReq = await request(app)
      .patch(PROMPT_API_CREDENTIAL_ROUTE.replace(':credentialId', 'cred-2'))
      .send({ disabled: 'not-a-bool' });
    expect(badReq.status).toBe(400);

    // Verify console text contains the updated button labels
    const consoleResponse = await request(app).get(PROMPT_API_CONSOLE_ROUTE);
    expect(consoleResponse.status).toBe(200);
    expect(consoleResponse.text).toContain('选中');
    expect(consoleResponse.text).toContain('可用测试');
    expect(consoleResponse.text).toContain('额度');
    expect(consoleResponse.text).toContain('禁用');
    expect(consoleResponse.text).toContain('启用');
  });

  it('skips disabled credentials during credential rotation', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const credentialStoreRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
    );
    tempDirs.push(credentialStoreRoot);
    const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
    writeFileSync(fakeCliEntry, 'console.log("ok");');

    const credentialStore = new PromptCredentialStore(credentialStoreRoot);
    await credentialStore.createCredential('Cred 1', 'rot-1');
    await credentialStore.createCredential('Cred 2', 'rot-2');
    await credentialStore.setCredentialDisabled('rot-1', true);

    const mockWorker = {
      credentialId: 'default',
      createSession: vi.fn().mockResolvedValue('test-session-rotation'),
      setSessionModel: vi.fn().mockResolvedValue(undefined),
      prompt: vi.fn().mockImplementation((_sessionId, _blocks, onUpdate) => {
        if (onUpdate) {
          onUpdate({
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'rotation test reply' },
            },
          });
        }
        return Promise.resolve({ stopReason: 'end_turn' });
      }),
      cancelPrompt: vi.fn(),
      destroySession: vi.fn(),
    };

    const mockPool = {
      getOrCreate: vi.fn().mockResolvedValue(mockWorker),
      getAnyIdleWorker: vi.fn().mockReturnValue(undefined),
      destroy: vi.fn().mockResolvedValue(undefined),
      destroyAll: vi.fn().mockResolvedValue(undefined),
      warmUp: vi.fn().mockResolvedValue(undefined),
    } as unknown as AcpProcessPool;

    const app = createTestApp({
      cliEntryPath: fakeCliEntry,
      spawnProcess: vi.fn(),
      credentialStoreRoot,
      timeoutMs: 5000,
      acpPool: mockPool,
    });

    // Enable rotation
    await request(app).put('/v1/settings').send({ rotationEnabled: true });

    // Send a chat request
    const chatRes = await request(app)
      .post('/v1/chat/completions')
      .send({
        messages: [{ role: 'user', content: 'hello' }],
      });
    expect(chatRes.status).toBe(200);

    // Verify mockPool.getOrCreate was called with rot-2, NOT rot-1 (which is disabled)
    const calls = (mockPool.getOrCreate as ReturnType<typeof vi.fn>).mock.calls;
    const usedCredIds = calls.map((c: unknown[]) => c[0]);
    expect(usedCredIds).toContain('rot-2');
    expect(usedCredIds).not.toContain('rot-1');
  });

  it('rotates across credentials per request in strict mode even when an idle worker exists', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const credentialStoreRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
    );
    tempDirs.push(credentialStoreRoot);
    const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
    writeFileSync(fakeCliEntry, 'console.log("ok");');

    const credentialStore = new PromptCredentialStore(credentialStoreRoot);
    await credentialStore.createCredential('Cred 1', 'rot-strict-1');
    await credentialStore.createCredential('Cred 2', 'rot-strict-2');

    const mockWorker1 = {
      credentialId: 'rot-strict-1',
      createSession: vi.fn().mockResolvedValue('test-session-1'),
      setSessionModel: vi.fn().mockResolvedValue(undefined),
      prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
      cancelPrompt: vi.fn(),
      destroySession: vi.fn(),
    };

    const mockWorker2 = {
      credentialId: 'rot-strict-2',
      createSession: vi.fn().mockResolvedValue('test-session-2'),
      setSessionModel: vi.fn().mockResolvedValue(undefined),
      prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
      cancelPrompt: vi.fn(),
      destroySession: vi.fn(),
    };

    const mockPool = {
      getOrCreate: vi
        .fn()
        .mockImplementation((credId: string) =>
          Promise.resolve(
            credId === 'rot-strict-1' ? mockWorker1 : mockWorker2,
          ),
        ),
      // Idle worker exists for rot-strict-1!
      getAnyIdleWorker: vi.fn().mockReturnValue({
        credentialId: 'rot-strict-1',
        state: 'ready',
        sessionCount: 0,
      }),
      destroy: vi.fn().mockResolvedValue(undefined),
      destroyAll: vi.fn().mockResolvedValue(undefined),
      warmUp: vi.fn().mockResolvedValue(undefined),
    } as unknown as AcpProcessPool;

    const app = createTestApp({
      cliEntryPath: fakeCliEntry,
      spawnProcess: vi.fn(),
      credentialStoreRoot,
      timeoutMs: 5000,
      acpPool: mockPool,
    });

    // Set rotationMode to strict
    await request(app).put('/v1/settings').send({ rotationMode: 'strict' });

    // Allow background pre-warm to settle
    await new Promise((resolve) => setTimeout(resolve, 50));
    (mockPool.getOrCreate as ReturnType<typeof vi.fn>).mockClear();

    // Request 1
    const res1 = await request(app)
      .post('/v1/chat/completions')
      .send({ messages: [{ role: 'user', content: 'hello 1' }] });
    expect(res1.status).toBe(200);

    // Request 2
    const res2 = await request(app)
      .post('/v1/chat/completions')
      .send({ messages: [{ role: 'user', content: 'hello 2' }] });
    expect(res2.status).toBe(200);

    const calls = (mockPool.getOrCreate as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.length).toBe(2);
    expect(calls[0][0]).not.toBe(calls[1][0]);
    expect(['rot-strict-1', 'rot-strict-2']).toContain(calls[0][0]);
    expect(['rot-strict-1', 'rot-strict-2']).toContain(calls[1][0]);
  });

  it('reuses idle worker in elastic mode instead of rotating to next credential', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const credentialStoreRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
    );
    tempDirs.push(credentialStoreRoot);
    const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
    writeFileSync(fakeCliEntry, 'console.log("ok");');

    const credentialStore = new PromptCredentialStore(credentialStoreRoot);
    await credentialStore.createCredential('Cred 1', 'rot-elastic-1');
    await credentialStore.createCredential('Cred 2', 'rot-elastic-2');

    const mockWorker = {
      credentialId: 'rot-elastic-1',
      createSession: vi.fn().mockResolvedValue('test-session-elastic'),
      setSessionModel: vi.fn().mockResolvedValue(undefined),
      prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
      cancelPrompt: vi.fn(),
      destroySession: vi.fn(),
    };

    const mockPool = {
      getOrCreate: vi.fn().mockResolvedValue(mockWorker),
      // Idle worker exists for rot-elastic-1
      getAnyIdleWorker: vi.fn().mockReturnValue({
        credentialId: 'rot-elastic-1',
        state: 'ready',
        sessionCount: 0,
      }),
      destroy: vi.fn().mockResolvedValue(undefined),
      destroyAll: vi.fn().mockResolvedValue(undefined),
      warmUp: vi.fn().mockResolvedValue(undefined),
    } as unknown as AcpProcessPool;

    const app = createTestApp({
      cliEntryPath: fakeCliEntry,
      spawnProcess: vi.fn(),
      credentialStoreRoot,
      timeoutMs: 5000,
      acpPool: mockPool,
    });

    // Set rotationMode to elastic
    await request(app).put('/v1/settings').send({ rotationMode: 'elastic' });

    // Allow background pre-warm to settle
    await new Promise((resolve) => setTimeout(resolve, 50));
    (mockPool.getOrCreate as ReturnType<typeof vi.fn>).mockClear();

    // Request 1
    const res1 = await request(app)
      .post('/v1/chat/completions')
      .send({ messages: [{ role: 'user', content: 'hello 1' }] });
    expect(res1.status).toBe(200);

    // Request 2
    const res2 = await request(app)
      .post('/v1/chat/completions')
      .send({ messages: [{ role: 'user', content: 'hello 2' }] });
    expect(res2.status).toBe(200);

    const calls = (mockPool.getOrCreate as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.length).toBe(2);
    // In elastic mode, both requests should reuse rot-elastic-1 since getAnyIdleWorker returned it
    expect(calls[0][0]).toBe('rot-elastic-1');
    expect(calls[1][0]).toBe('rot-elastic-1');
  });

  it('deletes an individual ACP worker via DELETE /v1/acp/workers/:credentialId and all workers via DELETE /v1/acp/workers', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const credentialStoreRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
    );
    tempDirs.push(credentialStoreRoot);
    const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
    writeFileSync(fakeCliEntry, '// fake cli entry\n');

    const mockAcpPool = {
      destroy: vi.fn().mockResolvedValue(undefined),
      destroyAll: vi.fn().mockResolvedValue(undefined),
    } as unknown as AcpProcessPool;

    const app = createTestApp({
      workspaceRoot,
      cliEntryPath: fakeCliEntry,
      credentialStoreRoot,
      timeoutMs: 5000,
      acpPool: mockAcpPool,
    });

    const singleRes = await request(app).delete(
      '/v1/acp/workers/worker-cred-123',
    );
    expect(singleRes.status).toBe(200);
    expect(singleRes.body).toEqual({ ok: true });
    expect(mockAcpPool.destroy).toHaveBeenCalledWith('worker-cred-123');

    const allRes = await request(app).delete('/v1/acp/workers');
    expect(allRes.status).toBe(200);
    expect(allRes.body).toEqual({ ok: true });
    expect(mockAcpPool.destroyAll).toHaveBeenCalled();
  });

  it.skip('streams SSE output via OpenAI-compatible route and reports errors (legacy one-shot CLI mode)', async () => {
    const workspaceRoot = mkdtempSync(
      path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
    );
    tempDirs.push(workspaceRoot);
    const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
    writeFileSync(fakeCliEntry, '// fake cli entry\n');

    const spawnProcess = ((
      _command?: string,
      _argsOrOptions?: readonly string[] | MockSpawnOptions,
      _maybeOptions?: MockSpawnOptions,
    ) => {
      const child = createMockChildProcess();
      setTimeout(() => {
        child.stdout.write(
          `${JSON.stringify({
            type: 'init',
            timestamp: '2026-03-23T00:00:00.000Z',
            session_id: 'test-session',
          })}\n`,
        );
        child.stdout.write(
          `${JSON.stringify({
            type: 'message',
            role: 'assistant',
            content: 'Partial answer',
            delta: true,
          })}\n`,
        );
        child.stderr.write('Authentication failed');
        child.emitClose(1);
      }, 0);
      return child;
    }) as unknown as PromptApiDependencies['spawnProcess'];

    const app = createTestApp({
      workspaceRoot,
      cliEntryPath: fakeCliEntry,
      spawnProcess,
      timeoutMs: 5000,
    });

    const response = await request(app)
      .post(PROMPT_API_OPENAI_COMPLETIONS_ROUTE)
      .send({
        messages: [
          { role: 'system', content: 'You are a streaming assistant.' },
          { role: 'user', content: 'Say hello' },
        ],
        stream: true,
      });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');

    const lines = response.text
      .trim()
      .split('\n')
      .filter((l: string) => l.startsWith('data: ') && l !== 'data: [DONE]');
    expect(lines.length).toBeGreaterThanOrEqual(2);

    // First data line should contain the partial answer chunk
    const firstChunk = JSON.parse(lines[0].replace('data: ', ''));
    expect(firstChunk.object).toBe('chat.completion.chunk');
    expect(firstChunk.choices[0].delta.content).toBe('Partial answer');

    // Last line should contain the error
    const lastChunk = JSON.parse(lines[lines.length - 1].replace('data: ', ''));
    expect(lastChunk.choices[0].delta.content).toContain('Error');
  });

  describe('ACP request timeout handling', () => {
    let workspaceRoot: string;
    let credentialStoreRoot: string;
    let fakeCliEntry: string;

    beforeEach(() => {
      workspaceRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
      );
      tempDirs.push(workspaceRoot);
      credentialStoreRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
      );
      tempDirs.push(credentialStoreRoot);
      fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
      writeFileSync(fakeCliEntry, '// fake cli entry\n');
    });

    it('cancels prompt and returns 500 when JSON request exceeds timeoutMs', async () => {
      let promptCancelled = false;
      let sessionDestroyed = false;
      const mockWorker = {
        credentialId: 'default',
        createSession: vi.fn().mockResolvedValue('session-json-timeout'),
        setSessionModel: vi.fn().mockResolvedValue(undefined),
        prompt: vi.fn().mockImplementation(() => new Promise(() => {})),
        cancelPrompt: vi.fn().mockImplementation(async () => {
          promptCancelled = true;
        }),
        destroySession: vi.fn().mockImplementation(() => {
          sessionDestroyed = true;
        }),
      };

      const mockAcpPool = {
        getOrCreate: vi.fn().mockResolvedValue(mockWorker),
        getAnyIdleWorker: vi.fn().mockReturnValue(undefined),
      } as unknown as AcpProcessPool;

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
        timeoutMs: 50,
        acpPool: mockAcpPool,
      });

      const response = await request(app)
        .post(PROMPT_API_OPENAI_COMPLETIONS_ROUTE)
        .send({
          messages: [{ role: 'user', content: 'hello' }],
          model: 'gemini-2.5-flash',
        });

      expect(response.status).toBe(500);
      expect(response.body.error.message).toContain(
        'Request timed out after 50ms.',
      );
      expect(mockWorker.cancelPrompt).toHaveBeenCalledWith(
        'session-json-timeout',
      );
      expect(promptCancelled).toBe(true);
      expect(sessionDestroyed).toBe(true);
    });

    it('cancels prompt, writes stream error, and stops heartbeat when streaming request exceeds timeoutMs', async () => {
      let promptCancelled = false;
      let sessionDestroyed = false;
      const mockWorker = {
        credentialId: 'default',
        createSession: vi.fn().mockResolvedValue('session-stream-timeout'),
        setSessionModel: vi.fn().mockResolvedValue(undefined),
        prompt: vi.fn().mockImplementation((_sessionId, _blocks, onUpdate) => {
          onUpdate({
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Partial output before timeout' },
            },
          });
          return new Promise(() => {});
        }),
        cancelPrompt: vi.fn().mockImplementation(async () => {
          promptCancelled = true;
        }),
        destroySession: vi.fn().mockImplementation(() => {
          sessionDestroyed = true;
        }),
      };

      const mockAcpPool = {
        getOrCreate: vi.fn().mockResolvedValue(mockWorker),
        getAnyIdleWorker: vi.fn().mockReturnValue(undefined),
      } as unknown as AcpProcessPool;

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
        timeoutMs: 50,
        acpPool: mockAcpPool,
      });

      const response = await request(app)
        .post(PROMPT_API_OPENAI_COMPLETIONS_ROUTE)
        .send({
          messages: [{ role: 'user', content: 'stream hello' }],
          model: 'gemini-2.5-flash',
          stream: true,
        });

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('text/event-stream');
      expect(response.text).toContain('Partial output before timeout');
      expect(response.text).toContain('Request timed out after 50ms.');
      expect(mockWorker.cancelPrompt).toHaveBeenCalledWith(
        'session-stream-timeout',
      );
      expect(promptCancelled).toBe(true);
      expect(sessionDestroyed).toBe(true);
    });

    it('respects state.settings.timeoutMs over deps.timeoutMs when updated via settings', async () => {
      let promptCancelled = false;
      const mockWorker = {
        credentialId: 'default',
        createSession: vi.fn().mockResolvedValue('session-settings-timeout'),
        setSessionModel: vi.fn().mockResolvedValue(undefined),
        prompt: vi.fn().mockImplementation(() => new Promise(() => {})),
        cancelPrompt: vi.fn().mockImplementation(async () => {
          promptCancelled = true;
        }),
        destroySession: vi.fn(),
      };

      const mockAcpPool = {
        getOrCreate: vi.fn().mockResolvedValue(mockWorker),
        getAnyIdleWorker: vi.fn().mockReturnValue(undefined),
      } as unknown as AcpProcessPool;

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
        timeoutMs: 10000,
        acpPool: mockAcpPool,
      });

      // Update settings with a short timeout of 50ms
      const settingsRes = await request(app)
        .put('/v1/settings')
        .send({ timeoutMs: 50 });
      expect(settingsRes.status).toBe(200);
      expect(settingsRes.body.settings.timeoutMs).toBe(50);

      const response = await request(app)
        .post(PROMPT_API_OPENAI_COMPLETIONS_ROUTE)
        .send({
          messages: [{ role: 'user', content: 'hello' }],
          model: 'gemini-2.5-flash',
        });

      expect(response.status).toBe(500);
      expect(response.body.error.message).toContain(
        'Request timed out after 50ms.',
      );
      expect(mockWorker.cancelPrompt).toHaveBeenCalledWith(
        'session-settings-timeout',
      );
      expect(promptCancelled).toBe(true);
    });
  });

  describe('Settings preconfiguration via environment variables', () => {
    let workspaceRoot: string;
    let credentialStoreRoot: string;
    let fakeCliEntry: string;

    beforeEach(() => {
      workspaceRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
      );
      tempDirs.push(workspaceRoot);
      credentialStoreRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
      );
      tempDirs.push(credentialStoreRoot);
      fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
      writeFileSync(fakeCliEntry, '// fake cli entry\n');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('uses default settings when env variables are not provided', async () => {
      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
      });

      const res = await request(app).get('/v1/settings');
      expect(res.status).toBe(200);
      expect(res.body.settings.rotationMode).toBe('strict');
      expect(res.body.settings.rotationEnabled).toBe(true);
      expect(res.body.settings.retryEnabled).toBe(true);
      expect(res.body.settings.retryCount).toBe(3);
      expect(res.body.settings.inputComparisonEnabled).toBe(false);
    });

    it('applies rotation, retry, and retry count overrides from env variables', async () => {
      vi.stubEnv('GEMINI_PROMPT_API_ROTATION_ENABLED', 'false');
      vi.stubEnv('GEMINI_PROMPT_API_RETRY_ENABLED', '0');
      vi.stubEnv('GEMINI_PROMPT_API_RETRY_COUNT', '5');

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
      });

      const res = await request(app).get('/v1/settings');
      expect(res.status).toBe(200);
      expect(res.body.settings.rotationMode).toBe('none');
      expect(res.body.settings.rotationEnabled).toBe(false);
      expect(res.body.settings.retryEnabled).toBe(false);
      expect(res.body.settings.retryCount).toBe(5);
    });

    it('clamps retryCount between 1 and 10 and handles invalid inputs gracefully', async () => {
      vi.stubEnv('GEMINI_PROMPT_API_RETRY_COUNT', '0');

      const appMin = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
      });

      const resMin = await request(appMin).get('/v1/settings');
      expect(resMin.status).toBe(200);
      expect(resMin.body.settings.retryCount).toBe(1);

      vi.stubEnv('GEMINI_PROMPT_API_RETRY_COUNT', '99');
      const appMax = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
      });
      const resMax = await request(appMax).get('/v1/settings');
      expect(resMax.status).toBe(200);
      expect(resMax.body.settings.retryCount).toBe(10);

      vi.stubEnv('GEMINI_PROMPT_API_RETRY_COUNT', 'invalid');
      const appInvalid = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
      });
      const resInvalid = await request(appInvalid).get('/v1/settings');
      expect(resInvalid.status).toBe(200);
      expect(resInvalid.body.settings.retryCount).toBe(3);
    });

    it('applies timeout override from GEMINI_PROMPT_API_TIMEOUT_MS env variable (legacy fallback)', async () => {
      vi.stubEnv('GEMINI_PROMPT_API_TIMEOUT_MS', '45000');

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
      });

      const res = await request(app).get('/v1/settings');
      expect(res.status).toBe(200);
      expect(res.body.settings.timeoutMs).toBe(45000);
      expect(res.body.defaultTimeoutMs).toBe(45000);
    });

    it('applies all A2A_CONSOLE_* environment variables correctly', async () => {
      vi.stubEnv('A2A_CONSOLE_ROTATION_ENABLED', 'false');
      vi.stubEnv('A2A_CONSOLE_RETRY_ENABLED', 'false');
      vi.stubEnv('A2A_CONSOLE_RETRY_COUNT', '7');
      vi.stubEnv('A2A_CONSOLE_TIMEOUT_SEC', '45');
      vi.stubEnv('A2A_CONSOLE_MAX_WORKERS', '5');
      vi.stubEnv('A2A_CONSOLE_FAILOVER_WORKERS', '2');
      vi.stubEnv('A2A_CONSOLE_IDLE_TIMEOUT_SEC', '30');
      vi.stubEnv('A2A_CONSOLE_KEEPALIVE_SEC', '180');
      vi.stubEnv('A2A_CONSOLE_MCP_ENABLED', 'true');
      vi.stubEnv('A2A_CONSOLE_EXTENSIONS_ENABLED', 'true');
      vi.stubEnv('A2A_CONSOLE_SKILLS_ENABLED', 'true');
      vi.stubEnv('A2A_CONSOLE_INPUT_COMPARISON_ENABLED', 'true');
      vi.stubEnv('A2A_CONSOLE_PROXY_URL', 'http://127.0.0.1:8888');

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
      });

      const res = await request(app).get('/v1/settings');
      expect(res.status).toBe(200);
      expect(res.body.settings.rotationMode).toBe('none');
      expect(res.body.settings.rotationEnabled).toBe(false);
      expect(res.body.settings.retryEnabled).toBe(false);
      expect(res.body.settings.retryCount).toBe(7);
      expect(res.body.settings.timeoutMs).toBe(45000);
      expect(res.body.defaultTimeoutMs).toBe(45000);
      expect(res.body.settings.maxWorkers).toBe(5);
      expect(res.body.settings.failoverWorkers).toBe(2);
      expect(res.body.settings.acpIdleTimeoutMs).toBe(30000);
      expect(res.body.settings.acpKeepaliveIntervalMs).toBe(180000);
      expect(res.body.settings.mcpEnabled).toBe(true);
      expect(res.body.settings.extensionsEnabled).toBe(true);
      expect(res.body.settings.skillsEnabled).toBe(true);
      expect(res.body.settings.inputComparisonEnabled).toBe(true);
      expect(res.body.settings.proxyUrl).toBe('http://127.0.0.1:8888');
    });

    it('prefers A2A_CONSOLE_* over legacy GEMINI_PROMPT_API_* when both are set', async () => {
      vi.stubEnv('A2A_CONSOLE_RETRY_COUNT', '6');
      vi.stubEnv('GEMINI_PROMPT_API_RETRY_COUNT', '2');
      vi.stubEnv('A2A_CONSOLE_TIMEOUT_SEC', '30');
      vi.stubEnv('GEMINI_PROMPT_API_TIMEOUT_MS', '10000');

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
      });

      const res = await request(app).get('/v1/settings');
      expect(res.status).toBe(200);
      expect(res.body.settings.retryCount).toBe(6);
      expect(res.body.settings.timeoutMs).toBe(30000);
      expect(res.body.defaultTimeoutMs).toBe(30000);
    });

    it('applies A2A_CONSOLE_ROTATION_MODE and updates via PUT /v1/settings', async () => {
      vi.stubEnv('A2A_CONSOLE_ROTATION_MODE', 'elastic');

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
      });

      const res = await request(app).get('/v1/settings');
      expect(res.status).toBe(200);
      expect(res.body.settings.rotationMode).toBe('elastic');
      expect(res.body.settings.rotationEnabled).toBe(true);

      // PUT none
      const putNone = await request(app)
        .put('/v1/settings')
        .send({ rotationMode: 'none' });
      expect(putNone.status).toBe(200);
      expect(putNone.body.settings.rotationMode).toBe('none');
      expect(putNone.body.settings.rotationEnabled).toBe(false);

      // PUT strict
      const putStrict = await request(app)
        .put('/v1/settings')
        .send({ rotationMode: 'strict' });
      expect(putStrict.status).toBe(200);
      expect(putStrict.body.settings.rotationMode).toBe('strict');
      expect(putStrict.body.settings.rotationEnabled).toBe(true);

      // PUT backward-compatible rotationEnabled: false
      const putLegacy = await request(app)
        .put('/v1/settings')
        .send({ rotationEnabled: false });
      expect(putLegacy.status).toBe(200);
      expect(putLegacy.body.settings.rotationMode).toBe('none');
      expect(putLegacy.body.settings.rotationEnabled).toBe(false);

      // PUT invalid mode
      const putInvalid = await request(app)
        .put('/v1/settings')
        .send({ rotationMode: 'unsupported' });
      expect(putInvalid.status).toBe(400);
      expect(putInvalid.body.error).toContain('rotationMode');
    });
  });

  describe('ACP generation config forwarding', () => {
    let workspaceRoot: string;
    let credentialStoreRoot: string;
    let fakeCliEntry: string;

    beforeEach(() => {
      workspaceRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
      );
      tempDirs.push(workspaceRoot);
      credentialStoreRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-credentials-'),
      );
      tempDirs.push(credentialStoreRoot);
      fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
      writeFileSync(fakeCliEntry, '// fake cli entry\n');
    });

    it('forwards generationConfig to worker.prompt in JSON requests', async () => {
      let capturedMeta: unknown;
      const mockWorker = {
        credentialId: 'default',
        createSession: vi.fn().mockResolvedValue('session-json-cfg'),
        setSessionModel: vi.fn().mockResolvedValue(undefined),
        prompt: vi
          .fn()
          .mockImplementation((_sessionId, _blocks, onUpdate, meta) => {
            capturedMeta = meta;
            if (onUpdate) {
              onUpdate({
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Hello response' },
                },
              });
            }
            return Promise.resolve({ stopReason: 'end_turn' });
          }),
        cancelPrompt: vi.fn(),
        destroySession: vi.fn(),
      };

      const mockAcpPool = {
        getOrCreate: vi.fn().mockResolvedValue(mockWorker),
        getAnyIdleWorker: vi.fn().mockReturnValue(undefined),
      } as unknown as AcpProcessPool;

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
        acpPool: mockAcpPool,
      });

      const response = await request(app)
        .post(PROMPT_API_OPENAI_COMPLETIONS_ROUTE)
        .send({
          messages: [{ role: 'user', content: 'hello' }],
          model: 'gemini-3.1-pro-preview',
          max_tokens: 16000,
          reasoning_effort: 'low',
        });

      expect(response.status).toBe(200);
      expect(mockWorker.prompt).toHaveBeenCalled();
      expect(capturedMeta).toEqual({
        generationConfig: {
          maxOutputTokens: 16000,
          thinkingConfig: {
            thinkingLevel: 'LOW',
            includeThoughts: true,
          },
        },
      });
    });

    it('forwards generationConfig to worker.prompt in streaming requests', async () => {
      let capturedMeta: unknown;
      const mockWorker = {
        credentialId: 'default',
        createSession: vi.fn().mockResolvedValue('session-stream-cfg'),
        setSessionModel: vi.fn().mockResolvedValue(undefined),
        prompt: vi
          .fn()
          .mockImplementation((_sessionId, _blocks, onUpdate, meta) => {
            capturedMeta = meta;
            if (onUpdate) {
              onUpdate({
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Streaming chunk' },
                },
              });
            }
            return Promise.resolve({ stopReason: 'end_turn' });
          }),
        cancelPrompt: vi.fn(),
        destroySession: vi.fn(),
      };

      const mockAcpPool = {
        getOrCreate: vi.fn().mockResolvedValue(mockWorker),
        getAnyIdleWorker: vi.fn().mockReturnValue(undefined),
      } as unknown as AcpProcessPool;

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
        acpPool: mockAcpPool,
      });

      const response = await request(app)
        .post(PROMPT_API_OPENAI_COMPLETIONS_ROUTE)
        .send({
          messages: [{ role: 'user', content: 'hello' }],
          model: 'gemini-3.1-pro-preview',
          max_tokens: 16000,
          reasoning_effort: 'low',
          stream: true,
        });

      expect(response.status).toBe(200);
      expect(mockWorker.prompt).toHaveBeenCalled();
      expect(capturedMeta).toEqual({
        generationConfig: {
          maxOutputTokens: 16000,
          thinkingConfig: {
            thinkingLevel: 'LOW',
            includeThoughts: true,
          },
        },
      });
    });

    it('does not record input comparison when disabled (default)', async () => {
      const mockWorker = {
        prompt: vi.fn().mockResolvedValue({
          text: 'Hello from mock worker',
          promptTokens: 10,
          candidatesTokens: 5,
          totalTokens: 15,
        }),
        cancelPrompt: vi.fn(),
        destroySession: vi.fn(),
      };

      const mockAcpPool = {
        getOrCreate: vi.fn().mockResolvedValue(mockWorker),
        getAnyIdleWorker: vi.fn().mockReturnValue(undefined),
      } as unknown as AcpProcessPool;

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
        acpPool: mockAcpPool,
      });

      const initRes = await request(app).get(PROMPT_API_INPUT_COMPARISON_ROUTE);
      expect(initRes.status).toBe(200);
      expect(initRes.body.enabled).toBe(false);
      expect(initRes.body.hasEnoughData).toBe(false);

      await request(app)
        .post(PROMPT_API_OPENAI_COMPLETIONS_ROUTE)
        .send({
          messages: [{ role: 'user', content: 'Say foo' }],
          model: 'gemini-2.5-flash',
        });

      const afterRes = await request(app).get(
        PROMPT_API_INPUT_COMPARISON_ROUTE,
      );
      expect(afterRes.status).toBe(200);
      expect(afterRes.body.enabled).toBe(false);
      expect(afterRes.body.hasEnoughData).toBe(false);
      expect(afterRes.body.latest).toBeUndefined();
    });

    it('tracks input comparison across consecutive chat requests and allows clearing', async () => {
      vi.stubEnv('A2A_CONSOLE_INPUT_COMPARISON_ENABLED', 'true');

      const mockWorker = {
        prompt: vi.fn().mockResolvedValue({
          text: 'Hello from mock worker',
          promptTokens: 10,
          candidatesTokens: 5,
          totalTokens: 15,
        }),
        cancelPrompt: vi.fn(),
        destroySession: vi.fn(),
      };

      const mockAcpPool = {
        getOrCreate: vi.fn().mockResolvedValue(mockWorker),
        getAnyIdleWorker: vi.fn().mockReturnValue(undefined),
      } as unknown as AcpProcessPool;

      const app = createTestApp({
        workspaceRoot,
        cliEntryPath: fakeCliEntry,
        credentialStoreRoot,
        acpPool: mockAcpPool,
      });

      // 1. Initial check - should be empty but enabled
      const initRes = await request(app).get(PROMPT_API_INPUT_COMPARISON_ROUTE);
      expect(initRes.status).toBe(200);
      expect(initRes.body.enabled).toBe(true);
      expect(initRes.body.hasEnoughData).toBe(false);

      // 2. First request
      await request(app)
        .post(PROMPT_API_OPENAI_COMPLETIONS_ROUTE)
        .send({
          messages: [
            { role: 'system', content: 'You are a test assistant.' },
            { role: 'user', content: 'Say foo' },
          ],
          model: 'gemini-2.5-flash',
        });

      // 3. Second request with common prefix
      await request(app)
        .post(PROMPT_API_OPENAI_COMPLETIONS_ROUTE)
        .send({
          messages: [
            { role: 'system', content: 'You are a test assistant.' },
            { role: 'user', content: 'Say bar' },
          ],
          model: 'gemini-2.5-flash',
        });

      // 4. Comparison check
      const compRes = await request(app).get(PROMPT_API_INPUT_COMPARISON_ROUTE);
      expect(compRes.status).toBe(200);
      expect(compRes.body.enabled).toBe(true);
      expect(compRes.body.hasEnoughData).toBe(true);
      expect(compRes.body.commonPrefix).toContain(
        '[System Instruction]\nYou are a test assistant.\n[End System Instruction]\nSay ',
      );
      expect(compRes.body.previousRemainder).toBe('foo');
      expect(compRes.body.latestRemainder).toBe('bar');
      expect(compRes.body.previous.model).toBe('gemini-2.5-flash');
      expect(compRes.body.latest.model).toBe('gemini-2.5-flash');

      // 5. Clear
      const clearRes = await request(app).delete(
        PROMPT_API_INPUT_COMPARISON_ROUTE,
      );
      expect(clearRes.status).toBe(200);
      expect(clearRes.body.ok).toBe(true);

      // 6. After clear
      const postClearRes = await request(app).get(
        PROMPT_API_INPUT_COMPARISON_ROUTE,
      );
      expect(postClearRes.status).toBe(200);
      expect(postClearRes.body.enabled).toBe(true);
      expect(postClearRes.body.hasEnoughData).toBe(false);

      // 7. Toggle off via PUT /v1/settings
      const putRes = await request(app)
        .put('/v1/settings')
        .send({ inputComparisonEnabled: false });
      expect(putRes.status).toBe(200);
      expect(putRes.body.settings.inputComparisonEnabled).toBe(false);

      const disabledRes = await request(app).get(
        PROMPT_API_INPUT_COMPARISON_ROUTE,
      );
      expect(disabledRes.body.enabled).toBe(false);
    });
  });

  describe('OpenAI-compatible unified and alias routes', () => {
    it('returns model list in OpenAI format on standard and alias paths', async () => {
      const workspaceRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
      );
      tempDirs.push(workspaceRoot);
      const credentialStoreRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-creds-'),
      );
      tempDirs.push(credentialStoreRoot);
      const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
      writeFileSync(fakeCliEntry, 'console.log("ok");');

      const app = createTestApp({
        cliEntryPath: fakeCliEntry,
        spawnProcess: vi.fn(),
        credentialStoreRoot,
        timeoutMs: 5000,
      });

      for (const route of [
        PROMPT_API_MODELS_ROUTE,
        '/models',
        PROMPT_API_OPENAI_MODELS_ROUTE,
        '/v1/openai/models',
      ]) {
        const res = await request(app).get(route);
        expect(res.status).toBe(200);
        expect(res.body.object).toBe('list');
        expect(Array.isArray(res.body.data)).toBe(true);
        expect(res.body.data.length).toBeGreaterThan(0);
        const flashModel = res.body.data.find(
          (m: { id: string }) => m.id === 'gemini-3.8-flash',
        );
        expect(flashModel).toBeDefined();
        expect(flashModel).toMatchObject({
          id: 'gemini-3.8-flash',
          object: 'model',
          created: 1700000000,
          owned_by: 'google',
        });
        expect(
          res.body.data.find(
            (m: { id: string }) => m.id === 'gemini-4-hydrogen',
          ),
        ).toBeDefined();
        expect(
          res.body.data.find((m: { id: string }) => m.id === 'gemini-4-neon'),
        ).toBeDefined();
        expect(
          res.body.data.find((m: { id: string }) => m.id === 'pro'),
        ).toBeUndefined();
        expect(
          res.body.data.find((m: { id: string }) => m.id === 'flash'),
        ).toBeUndefined();
        expect(
          res.body.data.find((m: { id: string }) => m.id === 'flash-lite'),
        ).toBeUndefined();
      }
    });

    it('retrieves single model info and returns 404 for unknown models', async () => {
      const workspaceRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
      );
      tempDirs.push(workspaceRoot);
      const credentialStoreRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-creds-'),
      );
      tempDirs.push(credentialStoreRoot);
      const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
      writeFileSync(fakeCliEntry, 'console.log("ok");');

      const app = createTestApp({
        cliEntryPath: fakeCliEntry,
        spawnProcess: vi.fn(),
        credentialStoreRoot,
        timeoutMs: 5000,
      });

      for (const prefix of [
        '/v1/models',
        '/models',
        '/v1/openai/v1/models',
        '/v1/openai/models',
      ]) {
        const res = await request(app).get(`${prefix}/gemini-3.8-flash`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          id: 'gemini-3.8-flash',
          object: 'model',
          created: 1700000000,
          owned_by: 'google',
        });

        const notFoundRes = await request(app).get(
          `${prefix}/unknown-model-xyz`,
        );
        expect(notFoundRes.status).toBe(404);
        expect(notFoundRes.body.error.message).toContain('not found');
      }
    });

    it('handles chat completions on standard /v1/chat/completions and alias routes', async () => {
      const workspaceRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-workspace-'),
      );
      tempDirs.push(workspaceRoot);
      const credentialStoreRoot = mkdtempSync(
        path.join(tmpdir(), 'gemini-prompt-api-creds-'),
      );
      tempDirs.push(credentialStoreRoot);
      const fakeCliEntry = path.join(workspaceRoot, 'fake-cli.js');
      writeFileSync(fakeCliEntry, 'console.log("ok");');

      const mockWorker = {
        credentialId: 'default',
        createSession: vi.fn().mockResolvedValue('test-session-unified'),
        setSessionModel: vi.fn().mockResolvedValue(undefined),
        prompt: vi.fn().mockImplementation((_sessionId, _blocks, onUpdate) => {
          if (onUpdate) {
            onUpdate({
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Response from model' },
              },
            });
          }
          return Promise.resolve({ stopReason: 'end_turn' });
        }),
        cancelPrompt: vi.fn(),
        destroySession: vi.fn(),
      };

      const mockPool = {
        getOrCreate: vi.fn().mockResolvedValue(mockWorker),
        getAnyIdleWorker: vi.fn().mockReturnValue(undefined),
      } as unknown as AcpProcessPool;

      const app = createTestApp({
        cliEntryPath: fakeCliEntry,
        spawnProcess: vi.fn(),
        credentialStoreRoot,
        timeoutMs: 5000,
        acpPool: mockPool,
      });

      for (const route of [
        PROMPT_API_STANDARD_CHAT_COMPLETIONS_ROUTE,
        '/chat/completions',
        '/v1/openai/chat/completions',
        PROMPT_API_OPENAI_COMPLETIONS_ROUTE,
      ]) {
        const res = await request(app)
          .post(route)
          .send({
            messages: [{ role: 'user', content: 'hello' }],
            model: 'gemini-2.5-flash',
          });

        expect(res.status).toBe(200);
        expect(res.body.object).toBe('chat.completion');
        expect(res.body.choices[0].message.content).toBe('Response from model');
      }
    });
  });

  describe('applyCredentialCooldown & Quota handling (Scheme B)', () => {
    it('parseQuotaResetTimeStamp extracts exact timestamp from ErrorInfo details', () => {
      const errorMsg = JSON.stringify({
        error: {
          code: 429,
          status: 'RESOURCE_EXHAUSTED',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'QUOTA_EXHAUSTED',
              metadata: { quotaResetTimeStamp: '2026-09-26T23:00:00Z' },
            },
          ],
        },
      });
      const ts = parseQuotaResetTimeStamp(errorMsg);
      expect(ts).toBe(Date.parse('2026-09-26T23:00:00Z'));
    });

    it('parseQuotaResetTimeStamp returns undefined for plain 429 or errors without details (e.g. Vertex AI)', () => {
      const vertexErr =
        '{"code":429,"message":"Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details."}';
      expect(parseQuotaResetTimeStamp(vertexErr)).toBeUndefined();

      const genericErr =
        '{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Resource exhausted"}';
      expect(parseQuotaResetTimeStamp(genericErr)).toBeUndefined();
    });

    it('parseRetryDelayMs parses RetryInfo retryDelay', () => {
      const errWithRetryInfo = JSON.stringify({
        error: {
          code: 429,
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.RetryInfo',
              retryDelay: '30s',
            },
          ],
        },
      });
      expect(parseRetryDelayMs(errWithRetryInfo)).toBe(30_000);

      const errWithMs = JSON.stringify({
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.RetryInfo',
            retryDelay: '500ms',
          },
        ],
      });
      expect(parseRetryDelayMs(errWithMs)).toBe(500);
    });

    it('parseRetryDelayMs parses ErrorInfo metadata.quotaResetDelay', () => {
      const errWithQuotaDelay = JSON.stringify({
        error: {
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              metadata: { quotaResetDelay: '1500ms' },
            },
          ],
        },
      });
      expect(parseRetryDelayMs(errWithQuotaDelay)).toBe(1500);
    });

    it('parseRetryDelayMs parses "Please retry in X" regex from message', () => {
      const plainMsg = 'Error: Rate limit exceeded. Please retry in 20s.';
      expect(parseRetryDelayMs(plainMsg)).toBe(20_000);
    });

    it('applyCredentialCooldown does NOT cool down on plain 429 without timestamps (Vertex AI / transient)', () => {
      const state = {
        credentialCooldowns: new Map<string, number>(),
      } as unknown as PromptApiState;

      const vertexErr = new Error(
        '{"code":429,"message":"Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details."}',
      );

      applyCredentialCooldown(
        state,
        'cred-vertex-1',
        'gemini-3.1-pro-preview',
        vertexErr,
      );

      expect(
        isCooledDown(state, 'cred-vertex-1', 'gemini-3.1-pro-preview'),
      ).toBe(false);
      expect(state.credentialCooldowns.size).toBe(0);
    });

    it('applyCredentialCooldown applies exact timestamp cooldown when Google provides quotaResetTimeStamp', () => {
      const state = {
        credentialCooldowns: new Map<string, number>(),
      } as unknown as PromptApiState;

      const futureTime = Date.now() + 10 * 60_000;
      const futureIso = new Date(futureTime).toISOString();
      const codeAssistErr = new Error(
        JSON.stringify({
          error: {
            code: 429,
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                metadata: { quotaResetTimeStamp: futureIso },
              },
            ],
          },
        }),
      );

      applyCredentialCooldown(
        state,
        'cred-oauth-1',
        'gemini-2.5-pro',
        codeAssistErr,
      );

      expect(isCooledDown(state, 'cred-oauth-1', 'gemini-2.5-pro')).toBe(true);
      // Other models on same credential should not be cooled down
      expect(isCooledDown(state, 'cred-oauth-1', 'gemini-2.5-flash')).toBe(
        false,
      );
    });

    it('applyCredentialCooldown applies delay cooldown when retryDelay is present', () => {
      const state = {
        credentialCooldowns: new Map<string, number>(),
      } as unknown as PromptApiState;

      const delayErr = new Error('Rate limit exceeded. Please retry in 45s.');
      applyCredentialCooldown(
        state,
        'cred-vertex-2',
        'gemini-2.5-flash',
        delayErr,
      );

      expect(isCooledDown(state, 'cred-vertex-2', 'gemini-2.5-flash')).toBe(
        true,
      );
      expect(isCooledDown(state, 'cred-vertex-2', 'gemini-2.5-pro')).toBe(
        false,
      );
    });

    it('applyCredentialCooldown marks credential-wide cooldown on permanent auth failures', () => {
      const state = {
        credentialCooldowns: new Map<string, number>(),
      } as unknown as PromptApiState;

      const authErr = new Error('HTTP 401: Unauthorized: invalid_grant');
      applyCredentialCooldown(state, 'cred-bad-1', 'gemini-2.5-pro', authErr);

      // Credential-wide blocks any model
      expect(isCooledDown(state, 'cred-bad-1', 'gemini-2.5-pro')).toBe(true);
      expect(isCooledDown(state, 'cred-bad-1', 'gemini-2.5-flash')).toBe(true);
      expect(isCooledDown(state, 'cred-bad-1', 'any-other-model')).toBe(true);
    });

    it('applyCredentialCooldown does NOT cool down on 5xx upstream errors', () => {
      const state = {
        credentialCooldowns: new Map<string, number>(),
      } as unknown as PromptApiState;

      const upstreamErr = new Error(
        'HTTP 503: The service is temporarily unavailable',
      );
      applyCredentialCooldown(state, 'cred-1', 'gemini-2.5-pro', upstreamErr);

      expect(isCooledDown(state, 'cred-1', 'gemini-2.5-pro')).toBe(false);
      expect(state.credentialCooldowns.size).toBe(0);
    });
  });
});
