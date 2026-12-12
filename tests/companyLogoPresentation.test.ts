import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const component = '../web/src/components/common/CompanyLogo.tsx';
const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const react = webRequire('react') as { createElement(type: unknown, props?: { ticker: string }): unknown };
const server = webRequire('react-dom/server') as { renderToStaticMarkup(el: unknown): string };
const reference = JSON.parse(readFileSync('fixtures/company_logo_presentation.json', 'utf8')) as {
  swatches: Record<string, Record<string, number>>;
  native: string[];
  inline: string[];
  monograms: Record<string, string>;
};
interface LogoModule {
  CompanyLogo: unknown;
  CompanyLogoFilters: unknown;
}

describe('Frameless ticker marks', () => {
  it('uses the same open box for pictures, macro symbols and text fallbacks', async () => {
    const { CompanyLogo } = await import(/* @vite-ignore */ component) as LogoModule;
    const tickers = [...reference.native, ...reference.inline, ...Object.keys(reference.monograms)];
    for (const ticker of tickers) {
      const html = server.renderToStaticMarkup(react.createElement(CompanyLogo, { ticker }));
      expect(html).toContain('qot-company-logo');
      expect(html).not.toMatch(/rounded|border-|shadow|bg-|overflow-hidden|<rect|clip-path/);
      if (reference.native.includes(ticker)) {
        expect(html).toContain('object-contain');
        expect(html).not.toContain('--qot-matte');
      } else if (reference.inline.includes(ticker)) {
        expect(html).toContain('<svg');
      } else {
        const label = reference.monograms[ticker];
        if (!label) throw new Error('Missing expected label for ' + ticker);
        expect(html).toContain('>' + label + '</span>');
      }
    }
  });

  it('removes each sampled backing and keeps the mark opaque, including aliases and sponsor symbols', async () => {
    const { CompanyLogo, CompanyLogoFilters } = await import(/* @vite-ignore */ component) as LogoModule;
    const defs = server.renderToStaticMarkup(react.createElement(CompanyLogoFilters));
    const filters = new Map([...defs.matchAll(/<filter id="([^"]+)"[^>]*>(.*?)<\/filter>/g)]
      .map(([, id, body]) => [id, body]));
    for (const [ticker, pixels] of Object.entries(reference.swatches)) {
      const html = server.renderToStaticMarkup(react.createElement(CompanyLogo, { ticker }));
      const id = /url\(#([\w-]+)\)/.exec(html)?.[1];
      const filter = filters.get(id);
      if (!id || !filter) throw new Error('Missing local filter for ' + ticker);
      const matrix = /values="([^"]+)"/.exec(filter)?.[1]?.split(/\s+/).map(Number);
      if (!matrix || matrix.length !== 20) throw new Error('Invalid matrix for ' + ticker);
      const flood = /flood-color="#([\da-f]{6})"/.exec(filter)?.[1];
      for (const [hex, expected] of Object.entries(pixels)) {
        // Apply the SVG alpha row to an independent source sample in sRGB space.
        const input = [...Buffer.from(hex.padEnd(8, 'f'), 'hex')].map((byte) => byte / 255);
        if (flood) {
          for (const [i, byte] of Buffer.from(flood, 'hex').entries()) {
            input[i] = Math.abs(Number(input[i]) - byte / 255);
          }
        }
        input.push(1);
        const alpha = matrix.slice(15).reduce((total, weight, i) => total + weight * Number(input[i]), 0);
        expect(Math.abs(Math.min(1, Math.max(alpha, 0)) - expected), ticker).toBeLessThan(1e-9);
      }
    }
  });
});
