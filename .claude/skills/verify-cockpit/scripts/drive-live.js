'use strict';
// Drives /live in headless Chromium the way the operator does: New Chat -> panel -> type into the terminal.
// Usage: NODE_PATH="$(npm root -g)" node drive-live.js <RUN dir> [chat title]
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const run = process.argv[2], title = process.argv[3] || 'ckv throwaway';
const env = Object.fromEntries(fs.readFileSync(path.join(run, 'run.env'), 'utf8').trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)));
const out = name => path.join(env.EVIDENCE, name);
const typed = 'hello from ckv ' + Date.now();

(async () => {
  const browser = await chromium.launch();
  const result = { url: env.URL, title, typed, steps: [] };
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const step = async (name, action) => { await action(); await page.screenshot({ path: out(name + '.png') }); result.steps.push(name); };
    await step('01-live', async () => {
      await page.goto(env.URL + '/live');
      await page.waitForFunction(() => typeof TOKEN === 'string' && TOKEN.length > 0);
    });
    await step('02-new-chat-modal', async () => {
      await page.getByRole('button', { name: '+ New Chat' }).click();
      await page.locator('#mTitle').fill(title);
    });
    await step('03-panel-open', async () => {
      const created = page.waitForResponse(r => r.url().endsWith('/api/chats') && r.request().method() === 'POST');
      await page.locator('#mCreate').click();
      const response = await created;
      result.createStatus = response.status();
      const body = await response.json();
      result.chat = body.name;
      if (!result.chat) throw new Error('create failed: ' + JSON.stringify(body));
      await page.locator('#panel.open').waitFor();
    });
    await step('04-typed', async () => {
      await page.locator('#screen').click();
      await page.keyboard.type(typed);
      await page.waitForFunction(text => document.getElementById('screen').textContent.includes(text), typed, { timeout: 15000 });
    });
    // Second view of the side effect: the pane itself, read through the API with the page's token.
    result.paneHasText = await page.evaluate(async ({ chat, text }) => {
      const r = await fetch(`/api/chats/${chat}/screen`, { headers: { 'x-cockpit-token': TOKEN } });
      return (await r.text()).includes(text);
    }, { chat: result.chat, text: typed });
    await step('05-card', async () => {
      await page.locator('#screen').blur();
      await page.locator('#panel').getByRole('button', { name: 'Close', exact: true }).click();
      await page.locator(`.card[data-chat="${result.chat}"]`).first().waitFor({ timeout: 15000 }).catch(() => { result.cardMissing = true; });
    });
    result.ok = result.createStatus === 201 && result.paneHasText && !result.cardMissing;
  } catch (error) {
    result.ok = false;
    result.error = String(error && error.stack || error);
  } finally {
    fs.writeFileSync(out('result.json'), JSON.stringify(result, null, 2));
    await browser.close();
  }
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
})();
