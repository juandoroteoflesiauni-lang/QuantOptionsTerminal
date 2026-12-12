import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const component = '../web/src/components/common/CompanyLogo.tsx';
const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const react = webRequire('react') as { createElement(type: unknown, props: { ticker: string }): unknown };
const server = webRequire('react-dom/server') as { renderToStaticMarkup(el: unknown): string };
const catalog = JSON.parse(readFileSync('fixtures/company_logo_reference.json', 'utf8')) as {
  byma: string[]; cedears: Record<string, string>; us: string[];
};
const coverage = JSON.parse(readFileSync('fixtures/company_logo_sources.json', 'utf8')) as {
  coverage: { byma: number; cedears: number; us: number };
  unverified: string[];
  sponsors: Record<string, string>;
  assets: Record<string, { source: string; sha256: string }>;
};

interface LogoModule {
  CompanyLogo: unknown;
  normalizeLogoTicker: (input: string) => string;
  resolveCompanyLogo: (input: string) => string | null;
}

describe('Local issuer logos', () => {
  it('covers both market catalogs and every CEDEAR, including qualified selector keys', async () => {
    const { CompanyLogo, resolveCompanyLogo } = await import(/* @vite-ignore */ component) as LogoModule;
    const symbols = [...catalog.byma, ...Object.keys(catalog.cedears)].map((symbol) => 'AR:' + symbol)
      .concat(catalog.us.map((symbol) => 'US:' + symbol));
    expect(coverage.coverage).toEqual({ byma: catalog.byma.length, cedears: Object.keys(catalog.cedears).length, us: catalog.us.length });
    expect(coverage.unverified).toEqual([]);
    const used = new Set<string>();
    for (const key of symbols) {
      const asset = resolveCompanyLogo(key);
      if (!asset) throw new Error('Missing identity for ' + key);
      used.add(asset);
      const html = server.renderToStaticMarkup(react.createElement(CompanyLogo, { ticker: key }));
      expect(html).toContain('src="/assets/qot-logo-' + asset.toLowerCase() + '.png"');
      expect(html).not.toContain('https://');
    }
    expect(used).toEqual(new Set(Object.keys(coverage.assets)));
    for (const [symbol, us] of Object.entries(catalog.cedears)) {
      expect(resolveCompanyLogo('AR:' + symbol)).toBe(resolveCompanyLogo('US:' + us));
    }
    for (const [ticker, sponsor] of Object.entries(coverage.sponsors)) {
      expect(resolveCompanyLogo('US:' + ticker)).toBe(sponsor);
    }
  });

  it('keeps real PNG assets and reviewed origins in sync with the coverage report', () => {
    const files = new Set(readdirSync('web/public/assets').filter((s) => s.startsWith('qot-logo-')));
    for (const [ticker, asset] of Object.entries(coverage.assets)) {
      const file = 'qot-logo-' + ticker.toLowerCase() + '.png';
      expect(files.delete(file)).toBe(true);
      const bytes = readFileSync('web/public/assets/' + file);
      expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(asset.sha256);
      expect(asset.source).toMatch(/^https:\/\//);
    }
    expect(files.size).toBe(0);
  });

  it('handles aliases and falls back locally without confusing a US ticker with an AR company', async () => {
    const { CompanyLogo, normalizeLogoTicker, resolveCompanyLogo } = await import(/* @vite-ignore */ component) as LogoModule;
    expect(normalizeLogoTicker(' AR:ggal.ba:24hs ')).toBe('GGAL');
    expect(normalizeLogoTicker('AR:YPFV42000D')).toBe('YPFD');
    expect(normalizeLogoTicker('AR:GFGC5000AB')).toBe('GGAL');
    expect(resolveCompanyLogo('US:YPF')).toBe(resolveCompanyLogo('AR:YPFD'));
    expect(resolveCompanyLogo('US:BRK-B')).toBe(resolveCompanyLogo('AR:BRKB'));
    expect(resolveCompanyLogo('US:AGRO')).toBeNull();
    expect(resolveCompanyLogo('AR:AGRO')).toBe('AGRO');
    expect(resolveCompanyLogo('US:../../unknown')).toBeNull();
    const html = server.renderToStaticMarkup(react.createElement(CompanyLogo, { ticker: 'US:UNKNOWN' }));
    expect(html).not.toContain('<img');
    expect(html).toContain('UNK');
  });
});
