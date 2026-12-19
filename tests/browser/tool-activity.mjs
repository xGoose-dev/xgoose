import {chromium,expect} from '@playwright/test';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
// Three page reads (missing selector, then invalid CSS), then an answer. Tool calls stay one collapsed
// line that does not advertise failures; the expanded list keeps the failed call
// marked after the turn ends and after history replay.
const calls=[{format:'text'},{format:'text',selector:'#missing'},{format:'text',selector:'main >> nth=0'}];let turn=0;
let continueMarkdown, finishMarkdown, failMarkdown;
let continuationRequests, finishContinuation;
const server=createServer(async(req,res)=>{
  if(req.url==='/v1/chat/completions'){
    for await(const _ of req);const i=turn++;
    const delta=i<calls.length?{tool_calls:[{index:0,id:`call-${i}`,type:'function',function:{name:'read_page',arguments:JSON.stringify(calls[i])}}]}:{content:'Read the page once; the second selector matched nothing.'};
    const frame=(choices,usage)=>`data: ${JSON.stringify({id:`r${i}`,object:'chat.completion.chunk',created:1,model:'luna',choices,...(usage?{usage}:{})})}\n\n`;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const text = (content, role) => frame([{index:0,delta:{content,role},finish_reason:null}]);
    const end = reason => frame([{index:0,delta:{},finish_reason:reason}])+'data: [DONE]\n\n';
    if (continuationRequests !== undefined) {
      if (++continuationRequests === 1) {
        const reasoning = frame([{index:0,delta:{role:'assistant',reasoning_content:'Fixture reasoning'},finish_reason:null}]);
        res.end(reasoning + text('## Continued\n\n**one') + end('length'));
      } else {
        finishContinuation = () => res.end(text(' answer**', 'assistant') + end('stop'));
      }
      return;
    }
    if (i === calls.length) {
      res.write(text('## Read summary\n\n- **Fixture**\n\nSee [the source', 'assistant'));
      continueMarkdown = () => res.write(text('](https://example.test/source)\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```js\nconst value = 2;'));
      finishMarkdown = () => res.end(text(`\n\`\`\`\n\n${delta.content}`) + end('stop'));
      return;
    }
    if (i > calls.length) {
      res.write(text('## Partial answer\n\n**Received before interruption**', 'assistant'));
      failMarkdown = () => res.destroy();
      return;
    }
    res.end(frame([{index:0,delta:{role:'assistant',...delta},finish_reason:null}])+frame([{index:0,delta:{},finish_reason:i<calls.length?'tool_calls':'stop'}])+frame([],{prompt_tokens:10,completion_tokens:5,total_tokens:15})+'data: [DONE]\n\n');return;
  }
  res.setHeader('content-type','text/html');res.end('<!doctype html><title>Activity fixture</title><main id="fixture"><h1>Synthetic page</h1><p>Fixture text.</p></main>');
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const base=`http://127.0.0.1:${server.address().port}`,profile=await mkdtemp(resolve(tmpdir(),'xgoose-activity-')),dist=resolve('apps/chrome/dist');
const context=await chromium.launchPersistentContext(profile,{channel:'chromium',headless:true,viewport:{width:1280,height:900},args:[`--disable-extensions-except=${dist}`,`--load-extension=${dist}`]});context.setDefaultTimeout(15000);
try{
  const sw=context.serviceWorkers()[0]??await context.waitForEvent('serviceworker'),id=sw.url().split('/')[2];
  await sw.evaluate(()=>{const original=fetch;globalThis.fetch=(input,init)=>String(typeof input==='string'?input:input.url).startsWith('https://api.xgoose.org')?Promise.resolve(Response.json({data:[]})):original(input,init);});
  const settings=await context.newPage();await settings.goto(`chrome-extension://${id}/options.html`);
  await settings.evaluate(base=>chrome.storage.local.set({'xgoose.settings':{provider:'openai-compat',apiKeys:{'openai-compat':'synthetic-key'},baseUrls:{'openai-compat':base},model:'luna',thinking:false,analyticsEnabled:false,launcherVisibility:'always'}}),base);
  const page=await context.newPage();await page.goto(base);await page.locator('.toggle').click();
  const send = async prompt => {
    await page.locator('.in-text').fill(prompt);
    await page.locator('.btn-send').click();
  };
  await send('Read this page');
  const answer = page.locator('.msg-ai');
  const waitForHeading = text => expect(answer.locator('h2')).toHaveText(text, {timeout: 30_000});
  await waitForHeading('Read summary');
  await expect(answer.locator('li strong')).toHaveText('Fixture');
  await expect(answer).toContainText('See [the source');
  await expect(page.locator('.btn-stop')).toBeVisible();
  continueMarkdown();
  await expect(answer.getByRole('link', {name: 'the source'})).toHaveAttribute('href', 'https://example.test/source');
  await expect(answer.locator('table td').last()).toHaveText('2');
  await expect(answer.locator('pre code')).toHaveText('const value = 2;');
  await expect(page.locator('.btn-stop')).toBeVisible();
  finishMarkdown();
  await page.locator('.msg-ai').filter({hasText:'matched nothing'}).waitFor();await page.locator('.btn-stop').waitFor({state:'hidden'});
  const finalHtml = await answer.innerHTML();
  const check=async stage=>{
    await expect(page.locator('.steps')).toHaveCount(1);
    assert.equal(await page.locator('.steps-label').innerText(),'3 actions',stage);
    assert.doesNotMatch(await page.locator('.steps-hdr').innerText(),/fail|error/i,stage);
    assert.deepEqual(await page.locator('.tool').evaluateAll(els=>els.map(el=>el.className)),['tool done','tool error','tool error'],stage);
    await expect(page.locator('.steps-list')).toBeHidden();
    const errors=await page.locator('.tool.error .tool-sub').allTextContents();
    assert.match(errors[0],/No element matched selector: #missing/,stage);
    assert.match(errors[1],/main >> nth=0/,stage);
  };
  await check('after the turn');
  // One line of activity is far shorter than the three cards it replaces.
  assert.ok((await page.locator('.steps').boundingBox()).height<40);
  await page.locator('.steps-hdr').click();await expect(page.locator('.steps-list')).toBeVisible();
  assert.equal(await page.locator('.steps-hdr').getAttribute('aria-expanded'),'true');
  await page.locator('.tool.error .tool-hdr').first().click();
  await expect(page.locator('.tool.error .tool-detail').first()).toContainText(/main, #fixture.*body/);
  await page.locator('.tool.error .tool-hdr').last().click();
  await expect(page.locator('.tool.error .tool-detail').last()).toContainText('standard CSS');
  await page.locator('.steps-hdr').click();
  // Saved conversations replay with the same grouping and failure state.
  await page.locator('.btn-new').click();await expect(page.locator('.steps')).toHaveCount(0);
  await page.getByRole('button',{name:'History',exact:true}).click();await page.locator('.history-item').first().click();
  await page.locator('.msg-ai').filter({hasText:'matched nothing'}).waitFor();await check('after history replay');
  assert.equal(await answer.innerHTML(), finalHtml);

  for (const mode of ['stop', 'error']) {
    await page.locator('.btn-new').click();
    await expect(answer).toHaveCount(0);
    await send(`Check ${mode}`);
    await waitForHeading('Partial answer');
    await expect(page.locator('.btn-stop')).toBeVisible();
    if (mode === 'stop') await page.locator('.btn-stop').click();
    else {
      failMarkdown();
      await expect(page.locator('.msg-err')).toBeVisible();
    }
    await expect(page.locator('.btn-stop')).toBeHidden();
    await expect(answer.locator('strong')).toHaveText('Received before interruption');
  }

  continuationRequests = 0;
  await page.locator('.btn-new').click();
  await expect(answer).toHaveCount(0);
  await send('Continue a response that reaches its output limit');
  await waitForHeading('Continued');
  await expect(answer).toContainText('**one');
  await expect.poll(() => continuationRequests).toBe(2);
  finishContinuation();
  await expect(page.locator('.btn-stop')).toBeHidden();
  await expect(answer).toHaveCount(1);
  await expect(answer.locator('strong')).toHaveText('one answer');
  const checkReasoning = async () => {
    await expect(page.locator('.reason-body')).toHaveText('Fixture reasoning');
    assert.deepEqual(await page.locator('.msgs > .steps, .msgs > .msg-ai').evaluateAll(nodes => nodes.map(node => node.classList[0])), ['steps', 'msg-ai']);
  };
  await checkReasoning();
  const continuedHtml = await answer.innerHTML();
  await page.locator('.btn-new').click();
  await expect(answer).toHaveCount(0);
  await page.getByRole('button',{name:'History',exact:true}).click();
  await page.locator('.history-item').filter({hasText:'Continue a response that reaches its output limit'}).click();
  await expect(answer.locator('strong')).toHaveText('one answer');
  await checkReasoning();
  assert.equal(await answer.innerHTML(), continuedHtml);
  console.log(JSON.stringify({passed:true,streamingMarkdown:true,partialAnswerSurvivesInterruption:true,continuedMarkdown:true,reasoningSurvivesReplay:true,collapsedByDefault:true,failureSurvivesTurnEnd:true,failureSurvivesReplay:true,expandable:true}));
}finally{await context.close();server.close();await rm(profile,{recursive:true,force:true});}
