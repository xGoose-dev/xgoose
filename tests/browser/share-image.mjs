import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {chromium, expect as baseExpect} from '@playwright/test';

const expect = baseExpect.configure({timeout: 15000});
const shortQuestion = 'Compare Chicago and Los Angeles.';
const longQuestion = 'Compare the cost of living across 24 Chicago and Los Angeles neighborhoods.';
const conclusion = 'Compare rent, commute, and recurring costs before choosing a neighborhood.';
const neighborhoods = [
  'Hyde Park', 'Logan Square', 'Pilsen', 'Bridgeport', 'Uptown', 'Edgewater',
  'Rogers Park', 'Avondale', 'Ravenswood', 'Lincoln Square', 'Andersonville', 'Lakeview',
  'Koreatown', 'Westlake', 'Los Feliz', 'Silver Lake', 'Echo Park', 'Atwater Village',
  'Highland Park', 'Eagle Rock', 'Palms', 'Mar Vista', 'North Hollywood', 'Studio City',
];
const neighborhoodNotes = [
  '先在同一周、同一网站上收集相同户型的公寓。记录挂牌租金、停车、储物间、洗衣和水电费。把一次性费用摊入租期，并分别计算续租首年和次年的预算。',
  '工作日早晚各走一趟实际通勤路线，留出一段时间观察换乘与等候。周末找同样的三种日常开销作比较，例如超市、健身房和外出用餐。查看步行范围内有哪些替代选择，避免把一次打车或特殊折扣当成平常的费用。',
  '**Budget worksheet:** Compare monthly rent, utility estimates, commute time, and realistic car or transit costs. '
    + 'Recheck how the result changes if the office moves or one household member changes their schedule.',
];
const longResponse = [
  '# 芝加哥与洛杉矶的生活成本',
  ...neighborhoods.flatMap(neighborhood => [`## ${neighborhood}`, ...neighborhoodNotes]),
  '## Final check',
  conclusion,
].join('\n\n');

const profile = await mkdtemp(resolve(tmpdir(), 'xgoose-share-image-'));
const dist = resolve('apps/chrome/dist');
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: true,
  acceptDownloads: true,
  permissions: ['clipboard-read', 'clipboard-write'],
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
});
context.setDefaultTimeout(15000);

try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', {timeout: 30000});
  await expect.poll(() => worker.evaluate(() => Boolean(chrome.storage?.local))).toBe(true);
  await worker.evaluate(async longResponse => {
    const original = fetch;
    const requests = [];
    const finish = [];
    // A reply is either text, held open until the test finishes it, or one tool call.
    const responses = [
      'The first reply is plain chat.',
      {tool: 'page_info'},
      '# Chicago or Los Angeles?\n\n**Chicago offers more room in the same budget.**\n\n## What matters\n\n- Rent and transit cost less, according to [Zillow rental data](https://www.zillow.com/chicago-il/rentals/).\n- Los Angeles offers mild winters.\n\n| City | One-bedroom rent |\n|---|---|\n| Chicago | $1,900 |\n| Los Angeles | $2,700 |\n\n## Next step\n\nCompare total monthly costs for the neighborhoods you would actually consider.',
      'The next reply is plain chat again.',
      longResponse,
      Array(7).fill(longResponse).join("\n\n"),
      'This incomplete draft should stay in the transcript.',
    ];
    const encode = new TextEncoder();
    const frame = (delta, reason = null) => `data: ${JSON.stringify({
      choices: [{index: 0, delta, finish_reason: reason}],
    })}\n\n`;
    globalThis.shareFixture = {requests, finish};
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === 'share-provider.fixture.test' && url.pathname.endsWith('/chat/completions')) {
        const index = requests.length;
        requests.push(await request.json());
        const reply = responses[index];
        if (reply.tool) {
          const call = {index: 0, id: `call-${index}`, type: 'function', function: {name: reply.tool, arguments: '{}'}};
          return new Response(frame({role: 'assistant', tool_calls: [call]}) + frame({}, 'tool_calls') + 'data: [DONE]\n\n', {
            headers: {'content-type': 'text/event-stream'},
          });
        }
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(encode.encode(frame({content: reply})));
            finish[index] = () => {
              controller.enqueue(encode.encode(frame({}, 'stop') + 'data: [DONE]\n\n'));
              controller.close();
            };
          },
        });
        return new Response(body, {headers: {'content-type': 'text/event-stream'}});
      }
      if (url.hostname === 'api.xgoose.org') {
        return Response.json({items: [], data: [], acknowledged: []});
      }
      return original(input, init);
    };
    await chrome.storage.local.set({'xgoose.settings': {
      provider: 'openai-compat', model: 'fixture-model', language: 'en', thinking: false,
      analyticsEnabled: false, launcherVisibility: 'always',
      apiKeys: {'openai-compat': 'fixture-key'},
      baseUrls: {'openai-compat': 'https://share-provider.fixture.test/v1'},
    }});
  }, longResponse);

  const url = 'http://localhost:8127/';
  await context.route(`${url}**`, route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>Share image fixture</title>',
  }));
  const page = await context.newPage();
  const openPanel = async () => {
    await page.locator('#xgoose-root').waitFor({state: 'attached'});
    if (await page.locator('.toggle').isVisible()) await page.locator('.toggle').click();
  };
  const send = async text => {
    await page.locator('.in-text').fill(text);
    await page.locator('.btn-send').click();
  };
  const finish = index => worker.evaluate(index => shareFixture.finish[index](), index);
  const replies = page.locator('.msg-ai');
  const shares = page.locator('.btn-share-image');
  // The button under the Chicago answer, the second reply of the conversation.
  const share = shares.nth(1);
  const downloadPng = async (button, savePath) => {
    const [image] = await Promise.all([page.waitForEvent('download'), button.click()]);
    assert.match(image.suggestedFilename(), /\.png$/i);
    const bytes = await readFile(await image.path());
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    if (savePath) await image.saveAs(savePath);
    return {bytes, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20)};
  };

  await page.goto(url);
  await openPanel();
  await send('Give me a plain chat reply.');
  await expect(replies.first()).toContainText('The first reply is plain chat.');
  await send(shortQuestion);
  await expect(page.locator('.queued-pill')).toHaveCount(1);
  await expect(shares).toHaveCount(0);
  await finish(0);

  // Each answer gets its button once it is finished, not while it is still being written.
  await expect(replies.nth(1)).toContainText('Chicago or Los Angeles?');
  await expect(shares).toHaveCount(1);
  await finish(2);
  await expect(shares).toHaveCount(2);
  await expect(share).toHaveAccessibleName('Share image');
  assert.equal(await replies.nth(1).evaluate(reply =>
    Boolean(reply.nextElementSibling?.querySelector('.btn-share-image')),
  ), true);
  await expect(page.locator('.btn-stop')).toBeHidden();

  // One click shows the finished image. Saving it needs no other choice.
  const sheet = page.getByRole('dialog', {name: 'Share image'});
  const preview = sheet.getByRole('img', {name: 'Share image preview'});
  const save = sheet.getByRole('button', {name: 'Save image', exact: true});
  const adjust = sheet.getByText('Adjust content and style');
  await share.click();
  await expect(preview).toBeVisible();
  await expect.poll(() => preview.evaluate(image => image.naturalWidth)).toBeGreaterThanOrEqual(720);
  await expect(save).toBeFocused();
  if (process.env.XGOOSE_SHARE_SHEET_PNG) await page.screenshot({path: process.env.XGOOSE_SHARE_SHEET_PNG});
  const shortPng = await downloadPng(save, process.env.XGOOSE_SHARE_PNG);
  assert.ok(shortPng.width >= 720 && shortPng.height >= 720);
  await expect(sheet).toBeHidden();
  await expect(page.locator('.status')).toHaveText('Saved image');

  await share.click();
  await page.bringToFront();
  await sheet.getByRole('button', {name: 'Copy image', exact: true}).click();
  await expect(page.locator('.status')).toHaveText('Copied image');
  const copied = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const bitmap = await createImageBitmap(await item.getType('image/png'));
    return {width: bitmap.width, height: bitmap.height};
  });
  assert.deepEqual(copied, {width: shortPng.width, height: shortPng.height});

  await send('Give me another plain chat reply.');
  await expect(replies.nth(2)).toContainText('The next reply is plain chat again.');
  await finish(3);
  await expect(page.locator('.btn-stop')).toBeHidden();
  await send(longQuestion);
  await expect(replies.nth(3)).toContainText(conclusion);
  await finish(4);
  await expect(page.locator('.btn-stop')).toBeHidden();
  await page.reload();
  await openPanel();
  await page.getByRole('button', {name: 'History', exact: true}).click();
  await page.locator('.history-item').first().click();
  await expect(replies).toHaveCount(4);
  await expect(shares).toHaveCount(4);

  await share.click();
  await adjust.click();
  const turns = sheet.getByRole('group', {name: 'Conversation turns'});
  const sourceQuestion = turns.getByRole('checkbox', {name: /Compare Chicago and Los Angeles/});
  const lastQuestion = turns.getByRole('checkbox', {name: /Compare the cost of living across 24/});
  await expect(sourceQuestion).toBeChecked();
  await expect(lastQuestion).not.toBeChecked();
  await expect(turns.getByRole('checkbox', {checked: true})).toHaveCount(1);
  await sourceQuestion.uncheck();
  await expect(preview).toBeHidden();
  await expect(save).toBeDisabled();
  await sourceQuestion.check();
  const includeQuestion = sheet.getByRole('checkbox', {name: 'Include question'});
  const textSize = sheet.getByLabel('Text size');
  await expect(includeQuestion).not.toBeChecked();
  const sources = sheet.getByRole('checkbox', {name: 'Include sources', exact: true});
  await expect(sheet.getByRole('checkbox', {name: 'Include website and steps'})).toBeChecked();
  await expect(sources).not.toBeChecked();
  await expect(textSize).toHaveValue('medium');
  await expect(sheet.getByRole('radio', {name: 'Blue'})).toBeChecked();
  await expect(sheet.getByRole('group', {name: 'Theme'}).getByRole('radio')).toHaveCount(5);
  await includeQuestion.check();
  await sources.check();
  await textSize.selectOption('large');
  await sheet.getByRole('radio', {name: 'Dark'}).check();
  await lastQuestion.check();
  const previewHeight = () => preview.evaluate(image => image.naturalHeight);
  await expect.poll(previewHeight).toBeGreaterThan(shortPng.height * 4);
  const longPng = await downloadPng(save, process.env.XGOOSE_SHARE_LONG_PNG);
  assert.ok(longPng.width >= 720 && longPng.height > shortPng.height * 4, `${longPng.width}×${longPng.height}`);

  const color = await page.evaluate(async png => {
    const blob = await (await fetch(`data:image/png;base64,${png}`)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const drawing = canvas.getContext('2d');
    drawing.drawImage(bitmap, 4, 4, 1, 1, 0, 0, 1, 1);
    bitmap.close();
    return Array.from(drawing.getImageData(0, 0, 1, 1).data).slice(0, 3);
  }, longPng.bytes.toString('base64'));
  assert.ok(color.every(channel => channel < 80), `Expected dark background, got RGB ${color}`);

  // The next share starts from the choices made last time.
  await share.click();
  await adjust.click();
  await expect(includeQuestion).toBeChecked();
  await expect(sources).toBeChecked();
  await expect(textSize).toHaveValue('large');
  await expect(sheet.getByRole('radio', {name: 'Dark'})).toBeChecked();
  await expect(turns.getByRole('checkbox', {checked: true})).toHaveCount(1);
  await sheet.getByRole('button', {name: 'Close', exact: true}).click();
  await expect(sheet).toBeHidden();

  await worker.evaluate(async () => {
    const key = 'xgoose.settings';
    const settings = (await chrome.storage.local.get(key))[key];
    await chrome.storage.local.set({[key]: {...settings, language: 'zh-CN'}});
  });
  await expect(share).toHaveAccessibleName('分享图片');
  await share.click();
  const localized = page.getByRole('dialog', {name: '分享图片'});
  await expect(localized.getByRole('button', {name: '保存图片', exact: true})).toBeVisible();
  await expect(localized.getByRole('button', {name: '复制图片', exact: true})).toBeVisible();
  await expect(localized.getByText('调整内容和样式')).toBeVisible();
  if (process.env.XGOOSE_SHARE_SHEET_ZH_PNG) await page.screenshot({path: process.env.XGOOSE_SHARE_SHEET_ZH_PNG});
  const localizedPng = await downloadPng(localized.getByRole('button', {name: '保存图片', exact: true}), process.env.XGOOSE_SHARE_ZH_PNG);
  assert.ok(localizedPng.height > shortPng.height);
  await expect(page.locator('.status')).toHaveText('已保存图片');

  await page.locator('.btn-new').click();
  await send('Generate an answer that exceeds the share image text budget.');
  await expect(replies.first()).toContainText(conclusion);
  await finish(5);
  await shares.first().click();
  await expect.poll(() => page.locator('.share-preview-image').evaluate(image => image.naturalHeight))
    .toBeGreaterThan(shortPng.height * 3);
  await page.locator('.share-sheet-close').click();

  await send('Stop this draft while it is still streaming.');
  await expect(replies.nth(1)).toContainText('This incomplete draft should stay in the transcript.');
  await page.locator('.btn-stop').click();
  await expect(page.locator('.btn-stop')).toBeHidden();
  await page.reload();
  await openPanel();
  await page.locator('.btn-history').click();
  await page.locator('.history-item').first().click();
  await expect(replies).toHaveCount(2);
  await expect(shares).toHaveCount(1);
  await shares.first().click();
  await expect(page.locator('.share-turns')).toBeHidden();
  console.log(`Share preview, copied and saved PNG, ${longPng.width}×${longPng.height} customized PNG, history, oversized answers and stopped drafts passed.`);
} finally {
  await context.close();
  await rm(profile, {recursive: true, force: true});
}
