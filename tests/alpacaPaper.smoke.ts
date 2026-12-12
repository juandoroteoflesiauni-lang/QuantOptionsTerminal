import { describe, expect, it } from 'vitest';
import { AlpacaBrokerClient } from '../src/server/execution/alpacaBrokerClient.js';
import { loadAlpacaConfig } from '../src/server/execution/alpacaConfig.js';

describe.skipIf(process.env['ALPACA_PAPER_SMOKE'] !== '1')('Alpaca Paper read-only smoke', () => {
  it('reads the Paper account, positions, and open orders', async () => {
    const key = process.env['ALPACA_PAPER_KEY_ID'];
    const secret = process.env['ALPACA_PAPER_SECRET_KEY'];
    if (!key || !secret) throw new Error('ALPACA_PAPER_CREDENTIALS_REQUIRED');
    const client = new AlpacaBrokerClient(loadAlpacaConfig({
      ALPACA_PAPER_KEY_ID: key, ALPACA_PAPER_SECRET_KEY: secret, EXEC_ALLOW_LIVE: 'false',
    }));
    const [account, positions, orders] = await Promise.all([
      client.getAccount('PAPER'), client.listPositions('PAPER'), client.listOpenOrders('PAPER'),
    ]);
    expect(typeof account['equity']).toBe('string');
    expect(Array.isArray(positions)).toBe(true);
    expect(Array.isArray(orders)).toBe(true);
  });
});
