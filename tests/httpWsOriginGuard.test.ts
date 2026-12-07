import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';

vi.mock('../src/server/marketRuntime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/server/marketRuntime.js')>();
  return {
    ...actual,
    loadRuntimeAuth: () => ({ apiKey: '', secrets: [] }),
    MarketRuntime: class {
      getOratsClient = vi.fn(() => null);
      addWsListener = vi.fn(() => vi.fn());
      stopWs = vi.fn();
    },
  };
});

function createOfflineServer(env: NodeJS.ProcessEnv) {
  return createHttpWsServer({
    env,
    runtime: new MarketRuntime(),
    startRuntimeWs: false,
    enableBackgroundWarmup: false,
  });
}

async function attemptUpgrade(env: NodeJS.ProcessEnv, origin?: string) {
  const server = createOfflineServer(env);
  const socket = new Socket();
  const closeSocket = vi.spyOn(socket, 'end').mockReturnValue(socket);
  const handleUpgrade = vi.spyOn(server.wss, 'handleUpgrade').mockImplementation(() => undefined);
  const request = new IncomingMessage(socket);
  request.url = '/ws';
  if (origin !== undefined) request.headers.origin = origin;

  try {
    server.httpServer.emit('upgrade', request, socket, Buffer.alloc(0));
    return { closeSocket, handleUpgrade };
  } finally {
    socket.destroy();
    await server.stop();
  }
}

describe('ALLOWED_ORIGINS WebSocket upgrade guard', () => {
  it.each([
    { label: 'absent', env: {} },
    { label: 'empty', env: { ALLOWED_ORIGINS: '' } },
    { label: 'only spaces and commas', env: { ALLOWED_ORIGINS: ' ,  , ' } },
  ])('allows an upgrade without Origin when the allowlist is $label', async ({ env }) => {
    const { closeSocket, handleUpgrade } = await attemptUpgrade(env);

    expect(handleUpgrade).toHaveBeenCalledTimes(1);
    expect(closeSocket).not.toHaveBeenCalled();
  });

  it('matches the normalized origin from a comma-separated allowlist', async () => {
    const { closeSocket, handleUpgrade } = await attemptUpgrade(
      { ALLOWED_ORIGINS: 'http://other.example, , HtTpS://Terminal.Example/  ' },
      'HTTPS://TERMINAL.example',
    );

    expect(handleUpgrade).toHaveBeenCalledTimes(1);
    expect(closeSocket).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'different', origin: 'https://terminal.example.evil.example' },
    { label: 'on another port', origin: 'https://terminal.example:8443' },
    { label: 'missing', origin: undefined },
    { label: 'malformed', origin: 'not a URL' },
  ])('closes with 403 when Origin is $label', async ({ origin }) => {
    const { closeSocket, handleUpgrade } = await attemptUpgrade(
      { ALLOWED_ORIGINS: 'https://terminal.example' },
      origin,
    );

    expect(closeSocket).toHaveBeenCalledExactlyOnceWith('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    expect(handleUpgrade).not.toHaveBeenCalled();
  });

  it.each(['https://[', 'ftp://terminal.example', 'https://terminal.example/path'])(
    'fails during creation for invalid allowlist entry %s',
    (invalidOrigin) => {
      expect(() => createOfflineServer({ ALLOWED_ORIGINS: `https://terminal.example, ${invalidOrigin}` }))
        .toThrow('Invalid ALLOWED_ORIGINS entry #2: expected an HTTP(S) origin');
    },
  );
});
