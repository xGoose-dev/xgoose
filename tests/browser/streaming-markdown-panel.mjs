import assert from 'node:assert/strict';
import {expect} from '@playwright/test';
import {build} from 'esbuild';

export async function checkStreamingMarkdownPanel(page) {
  const bundle = await build({
    stdin: {
      contents: `import {createPanel} from './packages/ui/src/panel.ts';
        import {renderMarkdown} from './packages/ui/src/markdown.ts';
        window.panel = createPanel({visualViewport: true});
        window.renderMarkdown = renderMarkdown;`,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true, write: false, format: 'iife', platform: 'browser',
  });
  await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1">');
  await page.addScriptTag({content: bundle.outputFiles[0].text});

  const initial = '## Live title\n\n- **Bold** [Stable link](https://example.test/)\n\n'
    + 'An earlier paragraph.\n\n'.repeat(40) + 'Unfinished [source';
  const partial = initial + '](https://example.test/source)\n\n'
    + '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```js\nconst value = 2;\n```'
    + '\n\n```reply to=#12\nDraft <text>';
  await page.evaluate(text => {
    panel.open();
    window.bubble = panel.addAssistantBubble();
    bubble.updateMarkdown(text);
    panel.onReplyPost(async (...args) => { window.postedReply = args; });
  }, initial);

  const message = page.locator('.msg-ai');
  const scroller = page.locator('.msgs');
  const atBottom = () => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop <= 2);
  await expect(message.locator('h2')).toHaveText('Live title');
  await expect(message.locator('li strong')).toHaveText('Bold');
  await expect(message).toContainText('Unfinished [source');
  await expect.poll(atBottom).toBe(true);
  await scroller.evaluate(el => new Promise(resolve => {
    el.addEventListener('scroll', resolve, {once: true});
    el.scrollTop = 0;
  }));
  await message.getByRole('link', {name: 'Stable link'}).evaluate(el => {
    window.stableLink = el;
    el.focus({preventScroll: true});
  });

  await page.evaluate(text => bubble.updateMarkdown(text), partial);
  await expect(message.getByRole('link', {name: 'source', exact: true})).toHaveAttribute('href', 'https://example.test/source');
  await expect(message.locator('table')).toContainText('12');
  await expect(message.locator('pre code')).toHaveText('const value = 2;');
  await expect(message.locator('.reply-body')).toHaveText('Draft <text>');
  await expect(message.locator('.reply-post-btn')).toHaveCount(0);
  assert.equal(await scroller.evaluate(el => el.scrollTop), 0);
  assert.equal(await page.evaluate(() => stableLink.isConnected && stableLink.getRootNode().activeElement === stableLink), true);

  const finalText = partial + '\nFinal line\n```';
  await page.evaluate(text => {
    bubble.updateMarkdown(text);
    bubble.finalize();
    const expected = document.createElement('div');
    expected.innerHTML = renderMarkdown(text);
    if (bubble.el.innerHTML !== expected.innerHTML) throw new Error('Final DOM differs from the Markdown renderer');
  }, finalText);
  await expect(message.locator('.reply-to')).toHaveText('replying to #12');
  await message.getByRole('button', {name: 'Post', exact: true}).click();
  assert.deepEqual(await page.evaluate(() => postedReply), ['Draft <text>\nFinal line', '12']);
  await page.evaluate(() => bubble.finalize());
  await expect(message.getByRole('button', {name: 'Posted', exact: true})).toBeDisabled();

  await page.evaluate(() => {
    window.removedBubble = panel.addAssistantBubble();
    removedBubble.updateMarkdown('## Old pending reply');
    panel.clear();
    const newBubble = panel.addAssistantBubble();
    newBubble.updateMarkdown('**New conversation**');
    newBubble.finalize();
  });
  await expect(message.locator('strong')).toHaveText('New conversation');
  assert.equal(await page.evaluate(() => new Promise(resolve => setTimeout(() => resolve(removedBubble.el.textContent), 120))), '');
}
