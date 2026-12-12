import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const cases = JSON.parse(await readFile(new URL('../fixtures/instrument_search_ui.json', import.meta.url), 'utf8'));

export async function checkInstrumentSearch(browser, openWorkspace, viewport, screenshotPath) {
  const { context, page, errors } = await openWorkspace(browser, viewport, false);
  page.setDefaultTimeout(5000);
  const snapshot = name => page.screenshot({ path: join(screenshotPath, name + '.png'), animations: 'disabled' });
  const dialog = page.locator('.qot-search');
  const input = page.getByLabel('Buscar instrumentos', { exact: true });
  const row = key => dialog.locator('[data-instrument="' + key + '"]');
  const star = key => row(key).locator('.is-star');
  const trigger = page.getByRole('button', { name: 'Cambiar símbolo', exact: true });
  const options = page.getByRole('button', { name: 'Ir a Opciones', exact: true });
  const calls = [];
  try {
    await page.route('**/api/bars?*', route => {
      const params = new URL(route.request().url()).searchParams;
      return params.get('market') === 'US' && params.get('symbol') === 'SPY' && params.get('timeframe') === '1D'
        ? route.fulfill({ json: cases.spyDaily }) : route.fallback();
    });
    await page.route('**/api/options/underlyings*', route => route.fulfill({ json: cases.universe }));
    await page.route('**/api/instruments/search?*', async route => {
      const q = new URL(route.request().url()).searchParams.get('q');
      calls.push(q);
      const hit = cases.results[q];
      const status = q === 'AR:PRUE' ? 429 : q === 'US:NVDA' ? 503 : 200;
      await route.fulfill({ status, json: { status: status === 200 ? 'OK' : 'PARTIAL', results: hit ? [hit] : [] } });
    });
    await trigger.click();
    await input.waitFor();
    assert.equal(await input.evaluate(el => el === document.activeElement), true);
    const close = (await page.locator('.qot-summary-price').innerText()).replace('ARS', '').trim();
    assert.ok(close && close !== '—');
    assert.equal(await row('AR:GGAL').locator('.is-quote span').first().innerText(), close);
    assert.match(await row('AR:GGAL').innerText(), /Últ. cierre/);
    assert.equal(await row('US:GGAL').locator('.is-quote span').first().innerText(), '—');
    await dialog.locator('[data-category="lider"]').click();
    await input.fill('NVDA');
    for (const [key, currency] of Object.entries(cases.sameSymbol)) {
      assert.ok((await row(key).innerText()).includes(currency));
    }
    await star('AR:NVDA').click();
    assert.equal(await star('AR:NVDA').getAttribute('aria-pressed'), 'true');
    assert.equal(await star('US:NVDA').getAttribute('aria-pressed'), 'false');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.ok(await trigger.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Control+k');
    await input.fill('us:nvda');
    await dialog.getByText('Solo catálogo local', { exact: true }).waitFor();
    assert.equal(await row('AR:NVDA').count(), 0);
    await row('US:NVDA').waitFor();
    await input.fill('ar: prue');
    await row('AR:PRUE').waitFor();
    assert.match(await dialog.locator('[role=status]').textContent(), /Límite/);
    await input.fill('QTEST');
    await row('US:QTEST').waitFor();
    await input.fill('a');
    assert.equal(await row('US:QTEST').count(), 0);
    await input.fill('QTEST');
    await row('US:QTEST').waitFor();
    await star('US:QTEST').click();
    await input.focus();
    const bars = page.waitForRequest(req => {
      const url = new URL(req.url());
      return url.pathname === '/api/bars' && url.searchParams.get('market') === 'US' && url.searchParams.get('symbol') === 'QTEST';
    });
    await page.keyboard.press('Enter');
    await bars;
    await page.locator('.qot-summary-symbol').filter({ hasText: 'QTEST' }).waitFor();
    assert.equal(await options.isDisabled(), true);
    assert.equal(await page.getByText('Ticket de Orden Simulada', { exact: true }).count(), 0);
    assert.equal(calls.filter(q => q === 'QTEST').length, 1);
    await page.reload();
    await trigger.waitFor();
    await page.keyboard.press('/');
    await input.waitFor();
    for (const key of ['AR:NVDA', 'US:QTEST']) assert.equal(await star(key).getAttribute('aria-pressed'), 'true');
    assert.equal(await dialog.locator('.is-saved-row').filter({ hasText: 'QTEST' }).count(), 2);
    await star('US:QTEST').click();
    await input.fill('US:SPY');
    await input.press('Enter');
    await page.locator('.qot-summary-symbol').filter({ hasText: 'SPY' }).waitFor();
    await page.keyboard.press('Control+k');
    await row('US:SPY').getByText('Últ. cierre', { exact: true }).waitFor();
    assert.equal(await row('US:SPY').locator('.is-quote span').first().innerText(),
      (await page.locator('.qot-summary-price').innerText()).replace('USD', '').trim());
    assert.equal(await row('US:GGAL').locator('.is-quote span').first().innerText(), '—');
    assert.equal(await row('US:SPY').locator('.is-quote span').first().innerText(), cases.spyClose);
    assert.equal(await row('AR:GGAL').locator('.is-quote span').first().innerText(), close);
    assert.notEqual(close, cases.spyClose);
    await star('US:SPY').click();
    await star('AR:GGAL').click();
    await dialog.locator('.is-row img').first().waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('.is-row img')].every(img => img.naturalWidth > 0));
    await snapshot('buscador');
    await input.fill('US:GGAL');
    await row('US:GGAL').locator('.is-instrument').click();
    await options.click();
    await page.getByRole('button', { name: 'Ver gráfico de US:GGAL', exact: true }).first().waitFor();
    await page.getByRole('button', { name: 'Cambiar subyacente' }).click();
    await input.fill('AR:GGAL');
    await row('AR:GGAL').getByRole('button', { name: 'Usar en Opciones AR:GGAL' }).click();
    await page.getByRole('button', { name: 'Ver gráfico de AR:GGAL', exact: true }).first().waitFor();
    await page.keyboard.press('Control+k');
    await input.fill('US:SPY');
    await row('US:SPY').getByRole('button', { name: 'Abrir gráfico US:SPY' }).click();
    await page.locator('.qot-summary-symbol').filter({ hasText: 'SPY' }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.keyboard.press('Control+k');
    await dialog.locator('[data-category="favorites"]').click();
    await row('US:SPY').waitFor();
    assert.equal(await row('US:QTEST').count(), 0);
    assert.ok(await dialog.evaluate(el => el.clientWidth >= el.scrollWidth && el.offsetHeight <= innerHeight));
    await snapshot('buscador-movil');
    await input.fill('NVDA');
    await input.press('ArrowDown');
    assert.equal(await dialog.locator('[data-active="true"]').getAttribute('data-instrument'), 'US:NVDA');
    await input.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
    console.log('Instrument search OK · global, favorites, remote, cache, quota, options, mobile, keyboard, local logos');
  } catch (error) {
    await snapshot('search-error');
    throw error;
  } finally {
    await context.close();
  }
}
