import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";

const token = `EVIDENCE-${randomUUID().slice(0, 8)}`;
const visits = [];
const modelRequests = [];
const initialToolRounds = 51;
const server = createServer(async (request, response) => {
  if (request.url === "/v1/chat/completions") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString());
    modelRequests.push(messages);
    const latestPrompt = messages.findLastIndex(message => message.role === "user");
    const reads = messages.slice(latestPrompt + 1).filter(message => message.role === "tool");
    if (reads.length && !JSON.stringify(reads.at(-1).content).includes(token)) {
      response.writeHead(422).end("The model did not receive content from the scheduled page.");
      return;
    }
    const needed = modelRequests.length <= initialToolRounds + 1 ? initialToolRounds : 1;
    const answered = reads.length >= needed;
    const delta = answered ? { content: `Read the scheduled webpage. Its verification code is ${token}.` } : {
      tool_calls: [{
        index: 0, id: `read-scheduled-${modelRequests.length}`, type: "function",
        function: { name: "read_page", arguments: '{"format":"text","selector":"#evidence"}' },
      }],
    };
    const frame = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(frame(delta) + frame({}, answered ? "stop" : "tool_calls") + "data: [DONE]\n\n");
    return;
  }
  if (request.url.startsWith("/article/")) visits.push(request.url);
  if (request.url === "/article/reopen") {
    response.writeHead(302, { location: "/article/reopen/current" }).end();
    return;
  }
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end(`<title>Scheduled article</title><main><p id="evidence">${token}</p></main>`);
});
await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
const base = `http://127.0.0.1:${server.address().port}`;

const profile = await mkdtemp(resolve(tmpdir(), "xgoose-scheduled-reopen-"));
const dist = resolve("apps/chrome/dist");
const launch = () => chromium.launchPersistentContext(profile, {
  channel: "chromium", headless: true, viewport: { width: 1200, height: 940 },
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
});
const optionsPage = async context => {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const origin = worker.url().split("/").slice(0, 3).join("/");
  const page = await context.newPage();
  await page.goto(origin + "/options.html");
  return page;
};
const state = async page => page.evaluate(async () =>
  (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"]
);

let context;
try {
  context = await launch();
  const options = await optionsPage(context);
  await options.evaluate(async base => {
    chrome.permissions.request = async ({ permissions }) => {
      window.requestedPermissions = permissions;
      return false;
    };
    await chrome.storage.local.set({
      "xgoose.settings": {
        provider: "openai-compat", model: "gpt-6-luna", language: "en",
        analyticsEnabled: false, apiKeys: { "openai-compat": "fixture" },
        baseUrls: { "openai-compat": base + "/v1" },
      },
    });
  }, base);
  await options.locator("#scheduledTasksEnabled").check();
  const section = options.locator("#section-scheduled-tasks");
  await expect(section).toBeVisible();
  assert.deepEqual(await options.evaluate(() => window.requestedPermissions), ["tabGroups"]);
  assert.equal(await options.evaluate(() => chrome.permissions.contains({ permissions: ["tabGroups"] })), false);
  const scheduledAt = new Date(Math.ceil((Date.now() + 300_000) / 60_000) * 60_000);
  const cron = `${scheduledAt.getUTCMinutes()} ${scheduledAt.getUTCHours()} * * *`;

  for (const [title, path, policy] of [
    ["Catch up once", "/article/reopen", "run_on_reopen"],
    ["Skip while closed", "/article/skip", "skip"],
  ]) {
    await options.getByRole("button", { name: "Add task" }).click();
    await options.getByLabel("Task name").fill(title);
    await options.getByLabel("Website URL").fill(base + path);
    await options.getByLabel("What should the agent do?").fill("Read the verification code from the website.");
    await options.getByLabel("Cron expression").fill(cron);
    await options.getByLabel("Time zone").fill("UTC");
    await options.getByLabel("When the browser is closed at run time").selectOption(policy);
    await options.getByRole("button", { name: "Save task" }).click();
    await expect(section.getByRole("heading", { name: title })).toBeVisible();
  }
  const before = await state(options);
  assert.equal(before.tasks.length, 2);
  assert.ok(before.tasks.every(task => task.nextRunAt === +scheduledAt && !task.lastRun));
  assert.equal(before.tasks.find(task => task.title === "Skip while closed").missedRunPolicy, "skip");
  if (process.env.XGOOSE_SCHEDULED_REOPEN_SCREENSHOT) {
    const edit = section.locator("article").filter({ hasText: "Skip while closed" }).getByRole("button", { name: "Edit" });
    await edit.click();
    const select = options.getByLabel("When the browser is closed at run time");
    await expect(select).toHaveValue("skip");
    await options.locator("#scheduledTaskForm").screenshot({ path: process.env.XGOOSE_SCHEDULED_REOPEN_SCREENSHOT });
  }

  const due = Date.now() + 7_000;
  await options.evaluate(async due => {
    const key = "xgoose.scheduledTasks";
    const stored = (await chrome.storage.local.get(key))[key];
    for (const task of stored.tasks) task.nextRunAt = due;
    await chrome.storage.local.set({ [key]: stored });
  }, due);
  await context.close();
  context = undefined;
  assert.ok(Date.now() < due, "Browser must close before the task is due");
  await setTimeout(due - Date.now() + 600);
  assert.deepEqual(visits, []);
  assert.equal(modelRequests.length, 0);

  context = await launch();
  const reopened = await optionsPage(context);
  const reopenedSection = reopened.locator("#section-scheduled-tasks");
  const caughtUp = reopenedSection.locator("article").filter({ hasText: "Catch up once" });
  const skipped = reopenedSection.locator("article").filter({ hasText: "Skip while closed" });
  await expect(caughtUp.locator("summary")).toContainText("Completed", { timeout: 45_000 });
  await caughtUp.locator("summary").click();
  await expect(caughtUp).toContainText(token);
  await expect(skipped).toContainText("Skip missed runs");
  const after = await state(reopened);
  const afterSkip = after.tasks.find(task => task.missedRunPolicy === "skip");
  const caughtUpTask = after.tasks.find(task => task.missedRunPolicy === "run_on_reopen");
  assert.equal(afterSkip.lastRun ?? null, null);
  assert.ok(afterSkip.nextRunAt > +due);
  const resolvedUrl = base + "/article/reopen/current";
  assert.deepEqual(visits, ["/article/reopen", "/article/reopen/current"]);
  assert.equal(modelRequests.length, initialToolRounds + 1);
  assert.equal(caughtUpTask.resolvedUrl, resolvedUrl);
  assert.ok(after.audit.some(event => event.runId === caughtUpTask.lastRun.id && event.method === "tab_opened"));
  const openTarget = async () => reopened.evaluate(async url =>
    (await chrome.tabs.query({ url })).map(tab => ({ id: tab.id, active: tab.active })), resolvedUrl);
  const [backgroundTab] = await openTarget();
  assert.ok(backgroundTab, "A task without tab preparation must leave its page open");
  assert.equal(backgroundTab.active, false);
  const wakeWindow = await reopened.evaluate(async id => {
    const key = "xgoose.scheduledTasks";
    const current = (await chrome.storage.local.get(key))[key];
    current.tasks.find(task => task.id === id).nextRunAt = Date.now() - 1000;
    await chrome.storage.local.set({ [key]: current });
    return (await chrome.windows.create({ focused: false, url: "about:blank" })).id;
  }, caughtUpTask.id);
  await expect.poll(async () => {
    const current = await state(reopened);
    const task = current.tasks.find(task => task.id === caughtUpTask.id);
    return task.lastRun?.id !== caughtUpTask.lastRun.id && task.lastRun?.result.status;
  }, { timeout: 25_000 }).toBe("completed");
  await reopened.evaluate(id => chrome.windows.remove(id), wakeWindow);
  const rerun = await state(reopened);
  const task = rerun.tasks.find(task => task.id === caughtUpTask.id);
  assert.equal(task.conversationId, caughtUpTask.conversationId);
  assert.ok(rerun.audit.some(event => event.runId === task.lastRun.id && event.method === "tab_reused"));
  assert.deepEqual(await openTarget(), [backgroundTab]);
  assert.deepEqual(visits, ["/article/reopen", "/article/reopen/current"]);
  // An edited URL must replace a kept redirect without closing the user's old tab.
  const patchTask = patch => reopened.evaluate(({ id, patch }) =>
    chrome.runtime.sendMessage({ kind: "sw:scheduled_save", payload: { id, patch } }),
    { id: task.id, patch });
  await patchTask({ keepTabOpen: true });
  const protectedTab = id => reopened.evaluate(async id => (await chrome.tabs.get(id)).autoDiscardable, id);
  await expect.poll(() => protectedTab(backgroundTab.id)).toBe(false);
  const edited = base + "/article/edited";
  await patchTask({ url: edited });
  await expect.poll(() => protectedTab(backgroundTab.id)).toBe(true);
  await reopened.evaluate(id => chrome.runtime.sendMessage({ kind: "sw:scheduled_run_now", payload: { id } }), task.id);
  await expect.poll(async () => {
    const afterEdit = (await state(reopened)).tasks.find(item => item.id === task.id);
    return afterEdit.lastRun?.id !== task.lastRun.id && afterEdit.lastRun?.result.status;
  }, { timeout: 30_000 }).toBe("completed");
  assert.deepEqual(visits, ["/article/reopen", "/article/reopen/current", "/article/edited"]);
  assert.deepEqual(await openTarget(), [backgroundTab]);
  console.log(JSON.stringify({ passed: true, actualBrowserRestart: true, initialToolRounds,
    retainedBackgroundTab: true, reusedRedirectedPage: true, visits,
    skippedNextRunAt: new Date(afterSkip.nextRunAt).toISOString() }));
} finally {
  await context?.close();
  await rm(profile, { recursive: true, force: true });
  server.close();
}
