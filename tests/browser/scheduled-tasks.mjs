import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { chromium, expect as playwrightExpect } from "@playwright/test";

const profile = await mkdtemp(resolve(tmpdir(), "xgoose-scheduled-tasks-"));
// Headless Chromium cannot accept the native optional permission bubble.
// Exercise the granted path with a test copy. The restart suite loads the
// unmodified release manifest and verifies operation without tab groups.
const source = resolve(process.env.XGOOSE_CHROME_DIST ?? "apps/chrome/dist");
const dist = resolve(profile, "grouping-fixture");
await cp(source, dist, { recursive: true });
const manifestPath = resolve(dist, "manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
assert.ok(manifest.optional_permissions.includes("tabGroups"));
assert.ok(!manifest.permissions.includes("tabGroups"));
manifest.optional_permissions = manifest.optional_permissions.filter(name => name !== "tabGroups");
manifest.permissions.push("tabGroups");
await writeFile(manifestPath, JSON.stringify(manifest));
const context = await chromium.launchPersistentContext(profile, {
  channel: "chromium",
  headless: true,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
});
context.setDefaultTimeout(20_000);
// Locator assertions have a separate timeout from browser actions. Several
// prompts involve multiple model calls and a storage update before rendering.
const expect = playwrightExpect.configure({ timeout: 20_000 });
const taskUrl = "https://schedule.fixture.test/site";
const alarmName = "xgoose:scheduled-tasks";
try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const origin = worker.url().split("/").slice(0, 3).join("/");
  // Wait for an extension page before installing the fixture. The worker target
  // can appear before Chromium has bound the extension APIs to its context.
  const options = await context.newPage();
  await options.goto(origin + "/scheduled-run.html");
  await expect.poll(() => worker.evaluate(() => !!chrome.alarms), { timeout: 20_000 }).toBe(true);
  assert.equal(await worker.evaluate(() => chrome.permissions.contains({ permissions: ["unlimitedStorage"] })), true);
  await worker.evaluate(async ({ taskUrl }) => {
    const original = fetch;
    const contains = chrome.permissions.contains.bind(chrome.permissions);
    globalThis.scheduleFixture = { alerts: [], requests: [], telemetry: [], ntfy: [], listener: null, ntfyEnabled: false, channel: null, channelCreations: 0, extraChannel: { id: "4882df33-2861-4bbb-9932-84d0aa82854e", name: "Second fixture channel" }, failuresRemaining: 0, failedPushes: 0 };
    const fixture = globalThis.scheduleFixture;
    fixture.ntfyEnvelopes = [];
    chrome.runtime.onMessage.addListener(message => {
      if (message.kind === "sw:ntfy_send") fixture.ntfyEnvelopes.push(message);
    });
    chrome.permissions.contains = opts => opts.permissions?.includes("notifications") ? Promise.resolve(true) : contains(opts);
    chrome.notifications = {
      create: async (id, options) => { fixture.alerts.push({ id, options }); return id; },
      clear: async () => true,
      onClicked: { addListener: callback => { fixture.listener = callback; } },
    };
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "api.xgoose.org") {
        if (url.pathname === "/a/collect") fixture.telemetry.push(...(await request.json()).events);
        if (url.pathname === "/me/notifications") {
          if (request.method === "PUT") fixture.ntfyEnabled = (await request.json()).enabled;
          return Response.json(fixture.ntfyEnabled
            ? { available: true, enabled: true, server: "https://ntfy.fixture.test", channels: fixture.channel ? [fixture.channel] : [] }
            : { available: true, enabled: false });
        }
        if (url.pathname === "/me/notifications/channels") {
          const payload = await request.json();
          if (!fixture.ntfyEnabled) return Response.json({ error: "forbidden" }, { status: 403 });
          if (request.method === "PATCH" && payload.channelId !== fixture.channel?.id) {
            return Response.json({ error: "not_found" }, { status: 404 });
          }
          if (request.method === "POST") fixture.channelCreations++;
          fixture.channel = {
            id: "4882df33-2861-4bbb-9932-84d0aa82854d", topic: "27ea08ef-c9b9-4dc3-a5e5-6a864f0c2df3", name: payload.name,
          };
          return Response.json(fixture.channel);
        }
        if (url.pathname === "/me/notifications/agent") {
          const channel = fixture.ntfyEnabled && fixture.channel;
          return Response.json({ messageMaxBytes: fixture.legacyRelay ? undefined : 4096,
            channels: (fixture.ntfyEnabled ? [channel, fixture.extraChannel] : []).filter(Boolean).map(({id, name}) => ({ id, name })) });
        }
        if (url.pathname === "/me/notifications/send") {
          const payload = await request.json();
          const publishFields = ["channelId", "channelName", "title", "message", "priority", "source"];
          const formErrors = Object.keys(payload).some(key => !publishFields.includes(key)) ? ["Unrecognized field"] : [];
          const fieldErrors = !payload.title?.trim() ? { title: ["Title is empty"] } : {};
          if (fixture.legacyRelay && new TextEncoder().encode(payload.message).length > 1000) fieldErrors.message = ["Message is too long"];
          if (formErrors.length || Object.keys(fieldErrors).length) {
            return Response.json({ error: "bad_request", message: "invalid request body", detail: { formErrors, fieldErrors } }, { status: 400 });
          }
          if (fixture.failuresRemaining > 0) {
            fixture.failuresRemaining--; fixture.failedPushes++;
            return Response.json({ error: "notification_failed", message: "Fixture ntfy outage" }, { status: 502 });
          }
          fixture.ntfy.push(payload);
          return Response.json({ sent: true, id: "fixture-receipt" });
        }
        return Response.json({ items: [], data: [] });
      }
      if (url.hostname !== "byok.fixture.test") return original(input, init);
      const body = await request.json();
      fixture.requests.push(body);
      const last = body.messages.at(-1);
      const text = Array.isArray(last.content) ? last.content.map(part => part.text ?? "").join("") : last.content;
      const task = last.role === "user" && text === "Read the scheduled fixture webpage.";
      if (task && fixture.pauseTaskRead) await new Promise(resolve => { fixture.resumeTaskRead = resolve; });
      const duplicate = last.role === "user" && text === "误调用创建工具的回归测试。";
      const latestUser = body.messages.findLast(message => message.role === "user");
      const userText = typeof latestUser.content === "string" ? latestUser.content
        : latestUser.content.map(part => part.text ?? "").join("");
      const creationTitle = new Map([
        ["Create a recurring fixture task.", "Agent fixture"],
        ["Create a task with default ntfy at midnight Beijing time.", "Default Agent ntfy"],
        ["Create a task without notifications.", "No Agent notifications"],
      ]).get(userText);
      const creating = Boolean(creationTitle);
      const profileLookup = userText === "List the saved fixture schedules.";
      const deleting = userText === "Delete the parallel JavaScript digest schedule.";
      const editFromAnotherPage = userText === "Update the existing alert from another page on the same site.";
      const editedCron = new Map([["把之前那个改成一月二号。", "0 0 2 1 *"], ["还是之前那个，改成每分钟。", "* * * * *"],
        ["Update the existing alert from another page on the same site.", "0 0 3 1 *"]]).get(userText);
      const previousCall = body.messages.findLast(message => message.role === "assistant" && message.tool_calls)?.tool_calls?.[0]?.function?.name;
      const listed = last.role === "tool" && previousCall === "list_scheduled_tasks";
      const listedContent = listed ? JSON.stringify(last.content) : "";
      const deleteTarget = deleting && listed
        ? JSON.parse(last.content.split("\n", 1)[0]).find(task => task.title === "Parallel JavaScript digest")
        : undefined;
      const listedTask = listedContent.includes(editFromAnotherPage ? "Direct JavaScript alert" : "Agent fixture")
        ? listedContent.match(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/)?.[0]
        : undefined;
      const decision = userText.startsWith("Evaluate the fixture.")
        ? userText.match(/Notification condition: (send|skip|ntfy|request-then-skip)$/)?.[1] : undefined;
      let gatedTool;
      if (last.role === "user" && userText.startsWith("Default Agent ntfy")) {
        gatedTool = { name: "emit_notification", arguments: { title: "Explicit browser alert", message: "One alert per run." } };
      } else if (last.role === "user" && userText === "Send the ntfy size fixture.") {
        gatedTool = { name: "send_ntfy_notification", arguments: {
          channel: "Scheduled fixture", title: "Size fixture", message: "a".repeat(1000) + "b".repeat(500),
        } };
      } else if ((decision === "ntfy" || decision === "request-then-skip") && last.role === "user") {
        gatedTool = { name: "send_ntfy_notification", arguments: { channel: "Scheduled fixture", title: "Agent requested delivery", message: "The condition matched." } };
      } else if (decision === "request-then-skip" && previousCall === "send_ntfy_notification") {
        gatedTool = { name: "set_scheduled_notification", arguments: { decision: "skip" } };
      } else if (decision === "skip" && last.role === "tool" && previousCall === "set_scheduled_notification") {
        gatedTool = { name: "send_ntfy_notification", arguments: { channel: "Scheduled fixture", title: "Suppressed fixture", message: "Should be skipped." } };
      } else if (decision === "skip" && previousCall === "send_ntfy_notification") {
        gatedTool = { name: "emit_notification", arguments: { title: "Suppressed fixture", message: "Should be skipped." } };
      }
      const fullAgent = userText.startsWith("Exercise the full scheduled Agent.");
      const peerTask = userText.includes("Confirm the scheduled peer fixture.");
      const lastOutput = last.role === "tool" ? (typeof last.content === "string" ? last.content : JSON.stringify(last.content)) : "";
      let fullTool;
      if (fullAgent) {
        if (last.role === "user") fullTool = { name: "skill_call", arguments: { skill: "discourse", function: "getTopic", args: { id: 42 } } };
        else if (previousCall === "skill_call" && lastOutput.includes("DISCOURSE_SCHEDULED_EVIDENCE")) {
          fullTool = { name: "js_exec", arguments: { purpose: "Read fixture", code: 'history.replaceState({}, "", "?scheduled-spa=1"); return document.querySelector("#evidence").textContent;' } };
        } else if (previousCall === "js_exec" && lastOutput.includes("FIXTURE_SITE_RESULT")) {
          fullTool = { name: "spawn_agent", arguments: { task: "Confirm the scheduled peer fixture." } };
        } else if (previousCall === "spawn_agent") {
          const agentId = lastOutput.match(/"id"\s*:\s*"([^"]+)"/)?.[1];
          if (agentId) fullTool = { name: "wait_agents", arguments: { agentIds: [agentId] } };
        } else if (previousCall === "wait_agents" && lastOutput.includes("SCHEDULED_PEER_EVIDENCE")) {
          fullTool = { name: "send_ntfy_notification", arguments: {
            channel: "Scheduled fixture", title: "Explicit fixture alert",
            message: ["Fixture links", "First article https://schedule.fixture.test/t/42", "Second article https://schedule.fixture.test/t/43"].join("\n"),
          } };
        }
      }
      const tool = fullTool ?? gatedTool ?? (decision && last.role === "user" ? { name: "set_scheduled_notification", arguments: { decision } }
        : task ? { name: "read_page", arguments: { format: "text", selector: "#evidence" } }
        : (creating || editedCron || profileLookup || deleting) && last.role === "user" ? { name: "list_scheduled_tasks", arguments: {} }
        : (creating && listed && !listedTask) || duplicate ? { name: "schedule_task", arguments: {
          title: creationTitle ?? "Agent fixture", url: taskUrl, cron: "0 0 1 1 *", timezone: "Asia/Shanghai", createAnother: duplicate,
          prompt: !creationTitle || creationTitle === "Agent fixture" ? "Read the scheduled fixture webpage." : creationTitle,
          keepTabOpen: !creationTitle || creationTitle === "Agent fixture", notifyOnCompletion: creationTitle !== "No Agent notifications",
          ...(creationTitle === "No Agent notifications" ? { ntfyChannels: null } : {}),
        } }
        : editedCron && listedTask ? { name: "update_scheduled_task", arguments: { id: listedTask, patch: { cron: editedCron, timezone: "Asia/Shanghai" } } }
        : deleteTarget ? { name: "delete_scheduled_task", arguments: { id: deleteTarget.id } }
          : null);
      const content = peerTask ? "SCHEDULED_PEER_EVIDENCE"
        : fullAgent && previousCall === "send_ntfy_notification" ? "Full scheduled Agent completed."
        : creating && listedTask ? "Equivalent schedule already exists."
        : editedCron || userText === "误调用创建工具的回归测试。" ? `Handled follow-up: ${userText}`
        : body.messages.some(message => message.role === "tool" && JSON.stringify(message).includes("FIXTURE_SITE_RESULT"))
        ? "Scheduled result from FIXTURE_SITE_RESULT." : "Interactive fixture answered.";
      const delta = tool ? {
        tool_calls: [{ index: 0, id: `fixture-tool-${fixture.requests.length}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }],
      } : { content };
      const frame = (delta, finishReason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
      return new Response(frame(delta) + frame({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    };
    await chrome.storage.local.set({
      "xgoose.settings": {
        provider: "openai-compat", model: "gpt-6-luna", language: "en", analyticsEnabled: true,
        launcherVisibility: "always", apiKeys: { "openai-compat": "fixture" },
        baseUrls: { "openai-compat": "https://byok.fixture.test/v1" },
      },
    });
  }, { taskUrl });

  await context.route("https://schedule.fixture.test/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/redirect") return route.fulfill({ status: 302, headers: { location: "https://other.fixture.test/" } });
    if (path === "/t/42.json") return route.fulfill({ json: { id: 42, title: "DISCOURSE_SCHEDULED_EVIDENCE", post_stream: { posts: [] } } });
    return route.fulfill({ contentType: "text/html", body: '<meta name="generator" content="Discourse"><title>Scheduled site</title><p id="evidence">FIXTURE_SITE_RESULT</p>' });
  });
  await context.route("https://other.fixture.test/**", route =>
    route.fulfill({ contentType: "text/html", body: "<title>Other website</title>" }));
  await options.goto(origin + "/options.html");
  await options.evaluate(() => {
    chrome.permissions.request = async () => true;
    window.confirm = () => true;
  });

  const section = options.locator("#section-scheduled-tasks");
  const controls = section.locator("#scheduledTaskControls");
  const ntfySettings = section.locator("#ntfySettings");
  const flag = options.locator("#scheduledTasksEnabled");
  await expect(flag).toBeEnabled();
  await expect(flag).not.toBeChecked();
  await expect(controls).toBeHidden();
  await expect(ntfySettings.getByRole("link", { name: "Sign in to set up ntfy" })).toBeVisible();
  assert.equal(await worker.evaluate(name => chrome.alarms.get(name), alarmName), undefined);

  let page = await context.newPage();
  await page.goto(taskUrl);
  await page.locator("#xgoose-root").waitFor({ state: "attached" });
  if (await page.locator(".toggle").isVisible()) await page.locator(".toggle").click();
  const prompt = page.locator(".in-text");
  await prompt.fill("Check the feature while disabled.");
  await page.locator(".btn-send").click();
  await expect(page.locator(".msg-ai").last()).toContainText("Interactive fixture answered.");
  const getChats = () => options.evaluate(() => chrome.runtime.sendMessage({ kind: "sw:session", payload: { op: "list" } }));
  await expect.poll(async () => (await getChats()).length).toBe(1);
  const originalChat = (await getChats())[0].id;
  assert.ok(!(await worker.evaluate(() => scheduleFixture.requests[0].tools)).some(tool =>
    /^(schedule_task|list_scheduled_tasks|update_scheduled_task|delete_scheduled_task)$/.test(tool.function.name)));

  await flag.check();
  await expect(controls).toBeVisible();
  await prompt.fill("Check a page-generated message while scheduling is enabled.");
  await page.locator(".btn-send").evaluate(button => button.click());
  await expect(page.locator(".msg-ai")).toHaveCount(2);
  await expect(page.locator(".btn-stop.active")).toHaveCount(0);
  assert.ok(!(await worker.evaluate(() => scheduleFixture.requests.at(-1).tools)).some(tool =>
    /^(schedule_task|list_scheduled_tasks|update_scheduled_task|delete_scheduled_task)$/.test(tool.function.name)));
  await options.getByRole("button", { name: "Add task" }).click();
  const taskNtfy = options.getByRole("checkbox", { name: "Send ntfy notifications" });
  await expect(taskNtfy).toBeChecked();
  await taskNtfy.uncheck();
  await expect(options.getByLabel("ntfy channel", { exact: true })).toBeHidden();
  await options.getByLabel("Task name").fill("Manual fixture");
  await options.getByLabel("Website URL").fill(taskUrl);
  await options.getByLabel("What should the agent do?").fill("Summarize the site.");
  await options.getByLabel("Cron expression").fill("nonsense");
  await options.getByRole("button", { name: "Save task" }).click();
  await expect(options.locator("#scheduledTasksStatus")).toContainText("five-field cron");
  await options.getByLabel("Cron expression").fill("0 9 * * MON-FRI");
  await options.getByLabel("Time zone").fill("UTC");
  await options.getByRole("button", { name: "Save task" }).click();
  const manual = section.locator("article").filter({ hasText: "Manual fixture" });
  await expect(manual).toContainText("Next run");
  await manual.getByRole("button", { name: "Disable", exact: true }).click();
  await expect(manual).toContainText("Paused");
  await manual.getByRole("button", { name: "Delete" }).click();
  await expect(manual).toHaveCount(0);

  const creatorTab = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, taskUrl);
  const competingPage = await context.newPage();
  await competingPage.goto(taskUrl);
  await competingPage.locator("#xgoose-root").waitFor({ state: "attached" });
  const taskGroup = await worker.evaluate(async ({ url, creatorTab }) => {
    const other = (await chrome.tabs.query({ url })).find(tab => tab.id !== creatorTab);
    const groupId = await chrome.tabs.group({ tabIds: other.id, createProperties: { windowId: other.windowId } });
    await chrome.tabGroups.update(groupId, { title: "xgoose" });
    return groupId;
  }, { url: taskUrl, creatorTab });

  await prompt.fill("Create a recurring fixture task.");
  await prompt.press("Enter");
  const scheduled = section.locator("article").filter({ hasText: "Agent fixture" });
  await expect(scheduled).toBeVisible().catch(async error => {
    console.error("Schedule creation fixture", await worker.evaluate(() => scheduleFixture.requests.slice(-5).map(({ messages }) => messages.slice(-3))));
    throw error;
  });
  await expect(scheduled).toContainText("Prepare task tab on enable");
  await expect.poll(() => worker.evaluate(async id => (await chrome.tabs.get(id)).groupId, creatorTab)).toBe(taskGroup);
  assert.equal(await worker.evaluate(async id => (await chrome.tabGroups.get(id)).title, taskGroup), "xgoose");
  const savedTasks = () => worker.evaluate(async () =>
    (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"].tasks);
  const [originalTask] = await savedTasks();
  const localTimezone = await worker.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(originalTask.timezone, localTimezone);
  async function sendFollowUp(text, expected = `Handled follow-up: ${text}`) {
    await expect(page.locator(".btn-stop.active")).toHaveCount(0);
    await prompt.fill(text);
    await page.locator(".btn-send").click();
    await expect(page.locator(".msg-ai").last()).toContainText(expected);
  }
  await sendFollowUp("Create a recurring fixture task.", "Equivalent schedule already exists.");
  await sendFollowUp("误调用创建工具的回归测试。");
  assert.deepEqual((await savedTasks()).map(task => task.id), [originalTask.id]);
  await sendFollowUp("把之前那个改成一月二号。");
  await expect.poll(async () => (await savedTasks()).map(task => [task.id, task.cron])).toEqual([[originalTask.id, "0 0 2 1 *"]]);
  await sendFollowUp("还是之前那个，改成每分钟。");
  await expect.poll(async () => (await savedTasks()).map(task => [task.id, task.cron])).toEqual([[originalTask.id, "* * * * *"]]);
  const [updatedTask] = await savedTasks();
  assert.equal((await savedTasks()).length, 1);
  assert.equal(updatedTask.id, originalTask.id);
  assert.equal(updatedTask.timezone, localTimezone);
  assert.equal(updatedTask.conversationId, originalChat);
  assert.equal(updatedTask.keepTabOpen, true);
  const followUpRequests = await worker.evaluate(() => scheduleFixture.requests);
  const decisions = followUpRequests.filter(request => request.messages.at(-1).role === "user" &&
    /之前那个|Create a recurring fixture task/.test(JSON.stringify(request.messages.at(-1).content)));
  assert.equal(decisions.length, 4);
  for (const request of decisions) {
    const instructions = request.messages.filter(message => message.role === "system" || message.role === "developer")
      .map(message => message.content).join("\n");
    assert.match(instructions, /Before creating or changing a scheduled task, call list_scheduled_tasks/);
    assert.doesNotMatch(instructions, /change it to every hour|改成每天早上九点|还是之前那个/);
  }
  assert.ok(followUpRequests.some(request => request.messages.at(-1).role === "tool" &&
    JSON.stringify(request.messages.at(-1).content).includes("A scheduled task already exists")));
  const protectedTab = () => worker.evaluate(async () => (await chrome.tabs.query({ url: "https://schedule.fixture.test/site" }))[0]?.autoDiscardable);
  await expect.poll(() => worker.evaluate(async id => (await chrome.tabs.get(id)).autoDiscardable, creatorTab)).toBe(false);
  await expect.poll(() => worker.evaluate(name => chrome.alarms.get(name), alarmName)).toBeTruthy();
  await expect.poll(() => worker.evaluate(async () => {
    const state = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
    return state.tasks[0].lastRun?.alert;
  }), { timeout: 85_000 }).toBe("sent");
  await expect(scheduled.locator("summary")).toContainText("Completed");
  await scheduled.locator("summary").click();
  await expect(scheduled).toContainText("Scheduled result from FIXTURE_SITE_RESULT.");
  await expect(page.locator(".msg-ai").last()).toContainText("Scheduled result from FIXTURE_SITE_RESULT.");
  assert.deepEqual((await getChats()).map(chat => chat.id), [originalChat]);
  const { alerts, requests } = await worker.evaluate(() => scheduleFixture);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].options.title, "Scheduled task complete");
  const scheduledRequest = requests.find(request => request.messages.at(-1).role === "user" && JSON.stringify(request.messages.at(-1).content).includes("Read the scheduled fixture webpage."));
  const manualTools = requests.find(request => request.messages.at(-1).role === "user" && JSON.stringify(request.messages.at(-1).content).includes("Create a recurring fixture task."));
  assert.deepEqual(scheduledRequest.tools.map(tool => tool.function.name).sort(), manualTools.tools.map(tool => tool.function.name).sort());
  const scheduledInstructions = scheduledRequest.messages.filter(message => message.role === "system" || message.role === "developer").map(message => message.content).join("\n");
  const manualInstructions = manualTools.messages.filter(message => message.role === "system" || message.role === "developer").map(message => message.content).join("\n");
  assert.equal(scheduledInstructions, manualInstructions);
  assert.match(scheduledInstructions, /js_exec/);
  assert.match(scheduledInstructions, /skill_call/);
  assert.equal(await worker.evaluate(async id => (await chrome.tabs.get(id)).groupId, creatorTab), taskGroup);
  await competingPage.close();
  await expect.poll(() => worker.evaluate(async () => (await chrome.tabs.query({ url: "https://schedule.fixture.test/*" })).length)).toBe(1);

  const settingsOpened = context.waitForEvent("page");
  await worker.evaluate(() => scheduleFixture.listener(scheduleFixture.alerts[0].id));
  const clickedOptions = await settingsOpened;
  await clickedOptions.waitForURL("**/options.html#section-scheduled-tasks");

  // The next execution must use the same tab and chat, even when alerts are disabled.
  await scheduled.getByRole("button", { name: "Edit" }).click();
  await options.getByLabel("Send browser completion notifications").uncheck();
  await options.getByLabel("Cron expression").fill("0 0 1 1 *");
  await options.getByRole("button", { name: "Save task" }).click();
  await expect(scheduled).toContainText("Browser completion notifications off for this task");
  const forceDue = () => worker.evaluate(async () => {
    const key = "xgoose.scheduledTasks";
    const state = (await chrome.storage.local.get(key))[key];
    state.tasks[0].nextRunAt = Date.now() - 1000;
    await chrome.storage.local.set({ [key]: state });
    return (await chrome.windows.create({ focused: false, url: "about:blank" })).id;
  });
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ "xgoose.notifications.enabled": true });
    scheduleFixture.pauseTaskRead = true;
  });
  await worker.evaluate(id => chrome.tabs.update(id, { pinned: true }), creatorTab);
  const beforeRunNow = (await savedTasks())[0];
  await scheduled.getByRole("button", { name: "Run now", exact: true }).click();
  await expect.poll(() => worker.evaluate(() => typeof scheduleFixture.resumeTaskRead)).toBe("function");
  await page.locator(".btn-history").click();
  await page.locator(".history-item.current .history-item-body").click();
  await worker.evaluate(() => {
    scheduleFixture.pauseTaskRead = false;
    scheduleFixture.resumeTaskRead();
  });
  await expect.poll(() => worker.evaluate(async () => {
    const state = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
    return state.tasks[0].lastRun?.alert;
  }), { timeout: 20_000 }).toBe("disabled");
  assert.equal((await savedTasks())[0].nextRunAt, beforeRunNow.nextRunAt);
  await expect(page.locator(".msg-ai").filter({ hasText: "Scheduled result from FIXTURE_SITE_RESULT." })).toHaveCount(2);
  assert.equal(await worker.evaluate(async id => (await chrome.tabs.get(id)).pinned, creatorTab), true);
  await worker.evaluate(id => chrome.tabs.update(id, { pinned: false }), creatorTab);
  const chats = await getChats();
  assert.deepEqual(chats.map(chat => chat.id), [originalChat]);
  assert.equal(chats[0].messages.filter(message => message.role === "user" && message.content === "Read the scheduled fixture webpage.").length, 2);
  assert.equal(await worker.evaluate(() => scheduleFixture.alerts.length), 1);
  const auditLog = section.locator(".scheduled-task-audit");
  await auditLog.locator("summary").click();
  await expect(auditLog).toContainText("Task tab prepared");
  await expect(auditLog).toContainText("Manual run queued.");
  await expect(auditLog).toContainText("Current chat");
  await expect(auditLog).toContainText("Browser alert · Disabled");
  await expect.poll(() => worker.evaluate(() => scheduleFixture.telemetry.some(event =>
    event.name === "scheduled_task_alert" && event.params.outcome === "disabled")), { timeout: 12_000 }).toBe(true);
  assert.ok(await worker.evaluate(() => scheduleFixture.telemetry.some(event =>
    event.name === "scheduled_task_started" && event.params.reason === "manual")));
  const telemetry = await worker.evaluate(() => scheduleFixture.telemetry.filter(event => event.name.startsWith("scheduled_task_")));
  assert.ok(telemetry.some(event => event.name === "scheduled_task_finished" && event.params.method === "chat" && event.params.flow_id));
  assert.doesNotMatch(JSON.stringify(telemetry), /fixture.test|FIXTURE_SITE_RESULT|Read the scheduled/);
  const currentRun = () => worker.evaluate(async () => {
    const state = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
    return { run: state.tasks[0].lastRun, chat: state.tasks[0].conversationId };
  });
  assert.equal((await currentRun()).chat, originalChat);
  async function runAfterPageChange(expectedCount) {
    const previous = (await currentRun()).run.id;
    const w = await forceDue();
    await expect.poll(async () => {
      const { run } = await currentRun();
      return run?.id !== previous && run?.result.status;
    }, { timeout: 40_000 }).toBe("completed").catch(async error => {
      console.error("Recovery state", await worker.evaluate(async () => {
        const local = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
        const slot = (await chrome.storage.session.get("xgoose.scheduledRunTab"))["xgoose.scheduledRunTab"];
        const tabs = (await chrome.tabs.query({})).map(({ id, url, pendingUrl, status }) => ({ id, url, pendingUrl, status }));
        return { active: local.active, audit: local.audit.slice(-5), slot, tabs };
      }));
      throw error;
    });
    await worker.evaluate(id => chrome.windows.remove(id), w);
    const [chat] = await getChats();
    assert.equal(chat.id, originalChat);
    assert.equal((await getChats()).length, 1);
    assert.equal(chat.messages.filter(message => message.role === "user" && message.content === "Read the scheduled fixture webpage.").length, expectedCount);
  }

  await page.reload();
  await page.locator("#xgoose-root").waitFor({ state: "attached" });
  await runAfterPageChange(3);
  const alternate = await context.newPage();
  await alternate.goto(taskUrl);
  await alternate.locator("#xgoose-root").waitFor({ state: "attached" });
  await page.close();
  page = alternate;
  await runAfterPageChange(4);
  assert.equal(context.pages().filter(tab => tab.url() === taskUrl).length, 1);
  assert.equal(await protectedTab(), false, "A reused replacement tab stays protected between runs");
  await page.close();
  await runAfterPageChange(5);
  page = context.pages().find(tab => tab.url() === taskUrl);
  assert.ok(page, "Keep-tab task opened a replacement tab");
  assert.equal(await worker.evaluate(() => scheduleFixture.alerts.length), 1);

  // Simulate a sleeping browser delivering the page result ahead of its overdue alarm.
  await worker.evaluate(() => {
    scheduleFixture.pauseTaskRead = true;
    delete scheduleFixture.resumeTaskRead;
  });
  await scheduled.getByRole("button", { name: "Run now", exact: true }).click();
  await expect.poll(() => worker.evaluate(() => typeof scheduleFixture.resumeTaskRead)).toBe("function");
  await worker.evaluate(async () => {
    const key = "xgoose.scheduledTasks";
    const state = (await chrome.storage.local.get(key))[key];
    state.runs[0].deadline = Date.now() - 1;
    await chrome.storage.local.set({ [key]: state });
    scheduleFixture.pauseTaskRead = false;
    scheduleFixture.resumeTaskRead();
  });
  await expect.poll(async () => (await currentRun()).run.result).toMatchObject({ status: "failed", text: "The scheduled task timed out." });
  const requestCount = await worker.evaluate(() => scheduleFixture.requests.length);

  // Redirect a due task to a different origin and verify that no model call follows it.
  await scheduled.getByRole("button", { name: "Edit" }).click();
  await options.getByLabel("Website URL").fill("https://schedule.fixture.test/redirect");
  await options.getByLabel("Prepare task tab on enable").uncheck();
  await options.getByLabel("Send browser completion notifications").check();
  await options.getByRole("button", { name: "Save task" }).click();
  await expect(scheduled).toContainText("https://schedule.fixture.test/redirect");
  assert.equal((await currentRun()).chat, originalChat);
  await expect.poll(protectedTab).toBe(true);
  const recoveryWindow = await forceDue();
  await expect.poll(() => worker.evaluate(() => scheduleFixture.alerts.length), { timeout: 15_000 }).toBe(2);
  await worker.evaluate(id => chrome.windows.remove(id), recoveryWindow);
  await expect(scheduled.locator("summary")).toContainText("Failed");
  assert.equal(await worker.evaluate(() => scheduleFixture.requests.length), requestCount);

  // Exercise the published ntfy endpoint without a model turn and verify its
  // edge trigger re-arms only after a false observation.
  await scheduled.getByRole("button", { name: "Delete" }).click();
  await expect(scheduled).toHaveCount(0);
  await options.evaluate(async () => {
    await chrome.storage.local.set({
      "xgoose.account": {
        user: { id: "fixture-account", email: "fixture@example.test", name: null, avatar_url: null, email_verified: true, is_admin: false },
        accessToken: "fixture-token", refreshToken: "fixture-refresh",
        accessTokenExpiresAt: new Date(Date.now() + 60 * 60_000).toISOString(), lastSeenAt: Date.now(),
      },
    });
  });
  const ntfyFlag = ntfySettings.getByRole("checkbox", { name: /Enable ntfy notifications/ });
  await expect(ntfyFlag).toBeEnabled();
  await expect(ntfyFlag).not.toBeChecked();
  await ntfyFlag.check();
  await options.getByRole("button", { name: "Add task" }).click();
  await expect(taskNtfy).toBeChecked();
  await options.getByLabel("Task name").fill("Direct JavaScript alert");
  await options.getByLabel("Website URL").fill(taskUrl);
  await options.getByLabel("Task type").selectOption("javascript");
  await options.getByLabel("CSS selector").fill("#evidence");
  await options.locator("#scheduledTaskExpression").fill('return snapshot.exists;');
  await options.getByLabel("Prompt or notification message").fill("Condition matched on the fixture page.");
  await options.getByLabel("Cron expression").fill("0 0 1 1 *");
  await options.getByLabel("Time zone").fill("UTC");
  await options.getByLabel("Send browser completion notifications").uncheck();
  await options.getByRole("button", { name: "Save task" }).click();
  const jsTask = section.locator("article").filter({ hasText: "Direct JavaScript alert" });
  await expect(jsTask).toContainText("ntfy · Scheduled tasks");
  const channel = ntfySettings.locator("article");
  await expect(channel).toContainText("Scheduled tasks");
  await channel.getByRole("button", { name: "Rename", exact: true }).click();
  await ntfySettings.getByLabel("Channel name", { exact: true }).fill("Scheduled fixture");
  await ntfySettings.getByRole("button", { name: "Save name" }).click();
  await expect(channel).toContainText("Scheduled fixture");
  await expect(channel.getByRole("link", { name: "Open subscription" })).toHaveAttribute("href", "https://ntfy.fixture.test/27ea08ef-c9b9-4dc3-a5e5-6a864f0c2df3");
  // The task's old name is now in use by a different channel. Keep the original destination only.
  await worker.evaluate(async () => {
    const key = "xgoose.scheduledTasks";
    const state = (await chrome.storage.local.get(key))[key];
    const task = state.tasks[0];
    task.ntfyChannels[0] = task.ntfyDestinations[0].channelName = scheduleFixture.extraChannel.name;
    await chrome.storage.local.set({ [key]: state });
  });
  await expect(jsTask).toContainText("ntfy · Second fixture channel");
  await jsTask.getByRole("button", { name: "Edit" }).click();
  const channelSelect = options.locator("#scheduledTaskNtfyChannel");
  await expect(channelSelect.locator("option")).toHaveCount(2);
  assert.deepEqual(await channelSelect.evaluate(el => Array.from(el.selectedOptions, option => option.value)), ["Scheduled fixture"]);
  await options.getByRole("button", { name: "Save task" }).click();
  await expect(jsTask).toContainText("ntfy · Scheduled fixture");
  const [legacyTask] = await savedTasks();
  await options.evaluate(async id => {
    await chrome.runtime.sendMessage({ kind: "sw:scheduled_save", payload: { id, patch: {
      trigger: { selector: "#evidence", expression: 'snapshot.exists && snapshot.text.includes("FIXTURE_SITE_RESULT")', action: "notify" },
      ntfyChannels: ["Scheduled fixture"],
    } } });
  }, legacyTask.id);
  async function checkCondition(expected) {
    const prior = await worker.evaluate(async () => {
      const state = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
      return state.tasks[0].lastRun?.id;
    });
    const wake = await forceDue();
    await expect.poll(() => worker.evaluate(async previous => {
      const state = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
      const run = state.tasks[0].lastRun;
      return run?.id !== previous ? run?.result.condition : undefined;
    }, prior), { timeout: 15_000 }).toBe(expected);
    await worker.evaluate(id => chrome.windows.remove(id), wake);
  }
  await checkCondition("matched");
  await expect.poll(() => worker.evaluate(() => scheduleFixture.ntfy.length)).toBe(1);
  await checkCondition("unchanged");
  assert.equal(await worker.evaluate(() => scheduleFixture.ntfy.length), 1);
  await page.locator("#evidence").evaluate(node => { node.textContent = "No match yet"; });
  await checkCondition("waiting");
  await page.locator("#evidence").evaluate(node => { node.textContent = "FIXTURE_SITE_RESULT"; });
  await checkCondition("matched");
  await expect.poll(() => worker.evaluate(() => scheduleFixture.ntfy.length)).toBe(2);
  const pushes = await worker.evaluate(() => scheduleFixture.ntfy);
  assert.ok(pushes.every(push => push.channelId === "4882df33-2861-4bbb-9932-84d0aa82854d" && push.message === "Condition matched on the fixture page."));
  assert.equal(await worker.evaluate(() => scheduleFixture.requests.length), requestCount);
  assert.deepEqual((await getChats()).map(chat => chat.id), [originalChat]);
  await expect(auditLog).toContainText("ntfy · Sent");

  await jsTask.getByRole("button", { name: "Edit" }).click();
  await expect(options.getByLabel("Notify only when")).toBeHidden();
  await options.getByLabel("Task type").selectOption("prompt");
  await options.getByLabel("What should the agent do?").fill("Evaluate the fixture.");
  await options.getByLabel("Notify only when").fill("skip");
  await options.getByRole("button", { name: "Save task" }).click();
  await expect(jsTask).toContainText("Notify only when · skip");
  function ntfyToolReceipt() {
    return worker.evaluate(() => scheduleFixture.requests.findLast(request =>
      request.messages.at(-1)?.role === "tool" &&
      request.messages.findLast(message => message.role === "assistant" && message.tool_calls)?.tool_calls?.[0]?.function?.name === "send_ntfy_notification"
    )?.messages.at(-1).content);
  }
  const checkAgentDecision = async (outcome) => {
    const previous = (await currentRun()).run.id;
    const wake = await forceDue();
    await expect.poll(async () => {
      const { run } = await currentRun();
      return run?.id !== previous ? run?.result.notificationDecision ?? "no_decision" : undefined;
    }, { timeout: 20_000 }).toBe(outcome);
    await worker.evaluate(id => chrome.windows.remove(id), wake);
  };
  const browserAlertsBeforeSkip = await worker.evaluate(async () => {
    await chrome.storage.local.set({ "xgoose.notifications.enabled": true });
    return scheduleFixture.alerts.length;
  });
  await checkAgentDecision("skip");
  assert.equal(await worker.evaluate(() => scheduleFixture.alerts.length), browserAlertsBeforeSkip);
  assert.ok(await worker.evaluate(() => scheduleFixture.requests.some(request =>
    request.messages.at(-1)?.role === "tool" &&
    request.messages.findLast(message => message.role === "assistant" && message.tool_calls)?.tool_calls?.[0]?.function?.name === "emit_notification")));
  assert.ok(await worker.evaluate(() => scheduleFixture.requests.some(request =>
    request.messages.at(-1)?.role === "tool" && request.messages.at(-1).content.includes('"skipped":true') &&
    request.messages.findLast(message => message.role === "assistant" && message.tool_calls)?.tool_calls?.[0]?.function?.name === "send_ntfy_notification")));
  await expect(auditLog).toContainText("Agent notification decision · Stay silent");
  assert.equal(await worker.evaluate(() => scheduleFixture.ntfy.length), 2);
  for (const [rule, outcome] of [["inconclusive", "no_decision"], ["request-then-skip", "skip"], ["ntfy", "send"], ["send", "send"]]) {
    await jsTask.getByRole("button", { name: "Edit" }).click();
    await options.getByLabel("Notify only when").fill(rule);
    await options.getByRole("button", { name: "Save task" }).click();
    await expect(jsTask).toContainText(`Notify only when · ${rule}`);
    await checkAgentDecision(outcome);
    if (outcome === "no_decision") assert.equal(await worker.evaluate(() => scheduleFixture.ntfy.length), 2);
    if (rule === "ntfy" || rule === "request-then-skip") {
      const envelope = await worker.evaluate(() => scheduleFixture.ntfyEnvelopes.at(-1));
      assert.equal(envelope.scheduledRunId, (await currentRun()).run.id);
      assert.equal(Object.hasOwn(envelope.payload, "scheduledRunId"), false);
      assert.match(await ntfyToolReceipt(), /"queued":true/);
      if (outcome === "skip") {
        assert.equal(await worker.evaluate(() => scheduleFixture.ntfy.length), 2);
        assert.equal((await currentRun()).run.ntfyAlert ?? null, null);
      } else {
        await expect.poll(async () => (await currentRun()).run.ntfyAlert).toBe("sent");
        assert.equal(await worker.evaluate(() => scheduleFixture.ntfy.at(-1)?.title), "Agent requested delivery");
      }
    }
  }
  await expect.poll(() => worker.evaluate(() => scheduleFixture.ntfy.length)).toBe(4);
  await expect.poll(() => worker.evaluate(() => scheduleFixture.telemetry.some(event =>
    event.name === "scheduled_task_notification_decision" && event.params.outcome === "send" && event.params.flow_id
  )), { timeout: 12_000 }).toBe(true);
  await expect(auditLog).toContainText("Agent notification decision · No decision recorded");
  assert.equal((await currentRun()).chat, originalChat);

  // Delete from outside the task tab so it still has the old chat in memory.
  const [deletedChat] = await getChats();
  await options.evaluate(async chat => {
    await chrome.runtime.sendMessage({ kind: "sw:session", payload: { op: "delete", id: chat.id } });
    await chrome.runtime.sendMessage({ kind: "sw:session", payload: { op: "save", value: chat } });
  }, deletedChat);
  assert.deepEqual(await getChats(), []);
  await checkAgentDecision("send");
  await expect.poll(() => worker.evaluate(() => scheduleFixture.ntfy.length)).toBe(5);
  const replacementChat = (await currentRun()).chat;
  assert.notEqual(replacementChat, originalChat);
  assert.deepEqual((await getChats()).map(chat => chat.id), [replacementChat]);
  await expect(auditLog).toContainText("Continued in a new chat");
  await checkAgentDecision("send");
  assert.equal((await currentRun()).chat, replacementChat);

  const permission = await context.newPage();
  await permission.goto(`chrome://extensions/?id=${origin.split("/")[2]}`);
  await permission.locator("#allow-user-scripts cr-toggle").click();

  await jsTask.getByRole("button", { name: "Edit" }).click();
  await options.getByLabel("What should the agent do?").fill("Exercise the full scheduled Agent.");
  await options.getByLabel("Notify only when").fill("");
  await options.getByLabel("Prepare task tab on enable").check();
  await options.getByRole("button", { name: "Save task" }).click();

  // Two saved chats at the same address need separate tabs when both are due
  // and the previous website tab has closed.
  await worker.evaluate(async () => {
    scheduleFixture.failuresRemaining = 1;
  });
  const beforeFull = await worker.evaluate(() => scheduleFixture.ntfy.length);
  const digests = ["Multiple documents", ...Array.from({ length: 124 }, (_, i) =>
    `Fixture row ${String(i).padStart(2, "0")} https://other.fixture.test/sources/${i}`)].join("\n");
  const multi = await options.evaluate(async ({ message, url }) => chrome.runtime.sendMessage({
    kind: "sw:scheduled_save", payload: {
      title: "Parallel JavaScript digest", url, keepTabOpen: true, enabled: false,
      prompt: "Fallback", cron: "0 0 1 1 *", timezone: "UTC",
      trigger: { code: `return [${JSON.stringify(message)}, "Second brief message"];`, action: "notify" },
      ntfyChannels: ["Scheduled fixture", "Second fixture channel"], notifyOnCompletion: false,
    },
  }), { message: digests, url: taskUrl });
  assert.ok(multi?.id || multi?.value?.id, JSON.stringify(multi));
  const secondPage = await context.newPage();
  await secondPage.goto(taskUrl);
  await secondPage.locator("#xgoose-root").waitFor({ state: "attached" });
  if (await secondPage.locator(".toggle").isVisible()) await secondPage.locator(".toggle").click();
  await secondPage.locator(".in-text").fill("Open a second retained fixture chat.");
  await secondPage.locator(".btn-send").click();
  await expect(secondPage.locator(".msg-ai").last()).toContainText("Interactive fixture answered.");
  await expect.poll(async () => (await getChats()).some(chat => chat.id !== replacementChat)).toBe(true);
  const secondChatId = (await getChats()).find(chat => chat.id !== replacementChat).id;
  await worker.evaluate(async conversationId => {
    const key = "xgoose.scheduledTasks";
    const state = (await chrome.storage.local.get(key))[key];
    state.tasks[1].conversationId = conversationId;
    await chrome.storage.local.set({ [key]: state });
  }, secondChatId);
  await section.locator("article").filter({ hasText: "Parallel JavaScript digest" }).getByRole("button", { name: "Enable" }).click();
  await expect.poll(() => worker.evaluate(async () => {
    const key = "xgoose.scheduledKeptTabs";
    const entries = Object.values((await chrome.storage.session.get(key))[key] ?? {});
    return new Set(entries.map(entry => entry.tabId)).size;
  })).toBe(2);
  await page.close();
  await secondPage.close();
  // Hold both fresh navigations until their concurrent tab bindings are observable.
  // A fixed delay can expire before the second tab has opened on a busy runner.
  let releasePages;
  const pagesReady = new Promise(resolve => { releasePages = resolve; });
  const holdPage = async route => { await pagesReady; await route.fallback(); };
  await context.route(taskUrl, holdPage);
  const wake = await worker.evaluate(async () => {
    const key = "xgoose.scheduledTasks";
    const state = (await chrome.storage.local.get(key))[key];
    for (const task of state.tasks) task.nextRunAt = Date.now() - 1000;
    await chrome.storage.local.set({ [key]: state });
    return (await chrome.windows.create({ focused: false, url: "about:blank" })).id;
  });
  await expect.poll(() => worker.evaluate(async () => {
    const key = "xgoose.scheduledRunTab";
    const state = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
    const bindings = (await chrome.storage.session.get(key))[key] ?? {};
    const tabs = await Promise.all(state.runs.map(run => {
      const id = bindings[run.id]?.tabId;
      return id === undefined ? undefined : chrome.tabs.get(id).catch(() => undefined);
    }));
    const grouped = tabs.filter(tab => tab?.groupId !== undefined && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE);
    return {
      deadlines: state.runs.map(run => run.deadline - run.startedAt),
      distinctTabs: new Set(grouped.map(tab => tab.id)).size,
      groupCount: new Set(grouped.map(tab => tab.groupId)).size,
    };
  })).toEqual({ deadlines: [600000, 600000], distinctTabs: 2, groupCount: 1 }).finally(releasePages);
  await context.unroute(taskUrl, holdPage);
  await expect.poll(async () => (await savedTasks()).map(task => [
    task.title, task.lastRun?.result.status, task.lastRun?.result.text.split("\n", 1)[0],
  ]), { timeout: 30_000 }).toEqual([
    ["Direct JavaScript alert", "completed", "Full scheduled Agent completed."],
    ["Parallel JavaScript digest", "completed", "Multiple documents"],
  ]).catch(async error => {
      console.error("full agent diagnostics", (await savedTasks()).map(task => ({ id: task.id, lastRun: task.lastRun })));
      console.error("full agent tool outputs", await worker.evaluate(() => scheduleFixture.requests.slice(-8)
        .map(request => request.messages.slice(-3))));
      throw error;
    });
  const alarmState = await worker.evaluate(async () => {
    const { audit } = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
    return audit.slice(-32);
  });
  const parallelIds = (await savedTasks()).map(task => task.lastRun.id);
  const events = alarmState.filter(event => parallelIds.includes(event.runId));
  assert.equal(events.filter(event => event.action === "started").length, 2);
  assert.ok(Math.max(...events.filter(event => event.action === "started").map(event => event.at)) <=
    Math.min(...events.filter(event => event.action === "finished").map(event => event.at)));
  await expect.poll(async () => (await savedTasks()).map(task => task.lastRun.ntfyAlert), { timeout: 75_000 }).toEqual(["sent", "sent"]);
  const delivered = (await worker.evaluate(() => scheduleFixture.ntfy)).slice(beforeFull);
  await expect.poll(() => worker.evaluate(async url => {
    const tabs = await chrome.tabs.query({});
    const retained = tabs.find(tab => tab.url === url);
    return retained?.autoDiscardable === false;
  }, new URL("?scheduled-spa=1", taskUrl).href)).toBe(true).catch(async error => {
    console.error("Retained SPA state", await worker.evaluate(async () => {
      const tabs = (await chrome.tabs.query({})).map(({ id, url, autoDiscardable, groupId }) => ({ id, url, autoDiscardable, groupId }));
      const kept = (await chrome.storage.session.get("xgoose.scheduledKeptTabs"))["xgoose.scheduledKeptTabs"];
      const { tasks, audit } = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
      return { tabs, kept, tasks: tasks.map(({ id, resolvedUrl }) => ({ id, resolvedUrl })), audit: audit.slice(-16) };
    }));
    throw error;
  });
  await worker.evaluate(id => chrome.windows.remove(id), wake);
  const ntfyAgentRequest = await worker.evaluate(() => scheduleFixture.requests.find(request =>
    request.messages.at(-1)?.role === "user" && JSON.stringify(request.messages.at(-1).content).includes("Exercise the full scheduled Agent.")));
  assert.match(JSON.stringify(ntfyAgentRequest.messages.at(-1).content), /4096 UTF-8 bytes/);
  const scheduledNtfyTool = JSON.stringify(ntfyAgentRequest.tools.find(tool => tool.function.name === "send_ntfy_notification"));
  assert.match(scheduledNtfyTool, /4096 UTF-8 bytes/);
  assert.match(scheduledNtfyTool, /Scheduled fixture/);
  assert.doesNotMatch(scheduledNtfyTool, /Second fixture channel/);
  assert.equal(delivered.filter(push => push.title === "Explicit fixture alert").length, 1);
  assert.match(delivered.find(push => push.title === "Explicit fixture alert").message, /^## Fixture links\n- \[First article\]/);
  assert.equal(delivered.filter(push => push.message === "Second brief message").length, 2);
  const firstChannelParts = delivered.filter(push => push.title.startsWith("Parallel JavaScript digest (") && push.channelName === "Scheduled fixture");
  const secondChannelParts = delivered.filter(push => push.title.startsWith("Parallel JavaScript digest (") && push.channelName === "Second fixture channel");
  assert.ok(firstChannelParts.length > 1);
  assert.ok(firstChannelParts.some(push => Buffer.byteLength(push.message) > 1000));
  assert.ok(firstChannelParts.every(push => Buffer.byteLength(push.message) <= 4096));
  for (const name of ["Scheduled fixture", "Second fixture channel"]) {
    const pushes = delivered.filter(push => push.channelName === name && push.title.startsWith("Parallel JavaScript digest"));
    assert.match(pushes.at(-1).title, /2 of 2/);
    assert.equal(pushes.at(-1).message, "Second brief message");
  }
  assert.deepEqual(firstChannelParts.map(push => push.message), secondChannelParts.map(push => push.message));
  for (let i = 0; i < 124; i++) assert.ok(firstChannelParts.some(push => push.message.includes(`/sources/${i}>`)));
  assert.equal(await worker.evaluate(() => scheduleFixture.failedPushes), 1);
  const retry = await worker.evaluate(async () => {
    const { audit } = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
    return audit.some(event => event.method === "ntfy" && event.outcome === "retrying");
  });
  assert.ok(retry);

  const initialTasks = await savedTasks();
  await section.locator("article").filter({ hasText: "Parallel JavaScript digest" }).getByRole("button", { name: "Disable" }).click();
  await expect.poll(async () => (await savedTasks())[1].enabled).toBe(false);

  async function sendFromFreshPage(url, text, expectedAnswer) {
    const fresh = await context.newPage();
    await fresh.goto(url);
    await fresh.locator("#xgoose-root").waitFor({ state: "attached" });
    if (await fresh.locator(".toggle").isVisible()) await fresh.locator(".toggle").click();
    await fresh.locator(".in-text").fill(text);
    await fresh.locator(".btn-send").click();
    await expect(fresh.locator(".msg-ai").last()).toContainText(expectedAnswer);
    return fresh;
  }
  const unrelated = await sendFromFreshPage("https://other.fixture.test/", "List the saved fixture schedules.", "Interactive fixture answered.");
  await unrelated.close();
  const profileList = await worker.evaluate(() => {
    const request = scheduleFixture.requests.findLast(request => request.messages.at(-1)?.role === "tool" &&
      request.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("List the saved fixture schedules.")));
    return JSON.parse(request.messages.at(-1).content.split("\n", 1)[0]);
  });
  assert.deepEqual(profileList.map(task => [task.id, task.enabled, task.canUpdate]), [
    [initialTasks[0].id, true, false], [initialTasks[1].id, false, false],
  ]);
  assert.ok(profileList.every((task, index) => task.url === new URL(initialTasks[index].url).origin &&
    !Object.hasOwn(task, "prompt") && !Object.hasOwn(task, "notifyWhen") &&
    !Object.hasOwn(task, "trigger") && !Object.hasOwn(task, "ntfyChannels")));

  const updatePrompt = "Update the existing alert from another page on the same site.";
  const anotherSection = new URL("/another-section", taskUrl).href;
  const editingPage = await sendFromFreshPage(anotherSection, updatePrompt, `Handled follow-up: ${updatePrompt}`);
  await editingPage.close();
  assert.deepEqual((await savedTasks()).map(task => [task.id, task.cron]), [
    [initialTasks[0].id, "0 0 3 1 *"], [initialTasks[1].id, initialTasks[1].cron],
  ]);

  await flag.uncheck();
  await expect(controls).toBeHidden();
  await expect(channel).toBeVisible();
  await expect.poll(() => worker.evaluate(name => chrome.alarms.get(name), alarmName)).toBe(undefined);
  assert.equal(await worker.evaluate(async () => (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"].tasks.length), 2);
  const priorPushes = await worker.evaluate(() => scheduleFixture.ntfy.length);
  await channel.getByRole("button", { name: "Send a test notification" }).click();
  await expect(ntfySettings.getByRole("status")).toHaveText("Test notification sent.");
  await expect.poll(() => worker.evaluate(() => scheduleFixture.ntfy.length)).toBe(priorPushes + 1);
  const channelId = await worker.evaluate(() => scheduleFixture.channel.id);
  const { rejected, published } = await options.evaluate(async channelId => {
    const payload = { accountId: "fixture-account", channelId, channelName: "Scheduled fixture", message: "再来一次" };
    const send = extra => chrome.runtime.sendMessage({ kind: "sw:ntfy_send", payload: { ...payload, ...extra } });
    const rejected = await send({ title: "" });
    const published = await send({ title: "重试", scheduledDocumentId: "internal-preview-metadata" });
    return { rejected, published };
  }, channelId);
  assert.equal(rejected.__error, "invalid request body (title)");
  assert.deepEqual(published, { sent: true, id: "fixture-receipt" });

  const sendSizeFixture = async () => {
    const chat = await sendFromFreshPage("https://other.fixture.test/ntfy", "Send the ntfy size fixture.", "Interactive fixture answered.");
    await chat.close();
    return ntfyToolReceipt();
  };
  const receipt = await sendSizeFixture();
  assert.match(receipt, /"sent":true/);
  assert.match(receipt, /fixture-receipt/);
  const chatNtfyTool = await worker.evaluate(() => scheduleFixture.requests.findLast(request =>
    request.messages.at(-1)?.role === "user" && JSON.stringify(request.messages.at(-1).content).includes("Send the ntfy size fixture.")
  ).tools.find(tool => tool.function.name === "send_ntfy_notification"));
  assert.match(JSON.stringify(chatNtfyTool), /Second fixture channel/);
  await ntfyFlag.uncheck();
  await expect(channel).toHaveCount(0);
  assert.equal(await worker.evaluate(() => scheduleFixture.ntfyEnabled), false);
  const beforeLegacy = await worker.evaluate(() => {
    scheduleFixture.legacyRelay = true;
    return scheduleFixture.ntfy.length;
  });
  await ntfyFlag.check();
  await expect(channel).toContainText("Scheduled fixture");
  assert.match(await sendSizeFixture(), /"queued":true/);
  await expect.poll(() => worker.evaluate(start => scheduleFixture.ntfy.slice(start).map(push => push.message), beforeLegacy))
    .toEqual(["a".repeat(1000), "b".repeat(500)]);
  await worker.evaluate(() => { scheduleFixture.legacyRelay = false; });

  await flag.check();
  await expect(controls).toBeVisible();
  const deletionPrompt = "Delete the parallel JavaScript digest schedule.";
  const blocked = await sendFromFreshPage("https://other.fixture.test/", deletionPrompt, "Interactive fixture answered.");
  await expect(blocked.locator('[data-tool-name="delete_scheduled_task"] .tool-sub').last()).toHaveText("This scheduled task is unavailable in the current chat.");
  await blocked.close();
  assert.ok((await savedTasks()).some(task => task.id === initialTasks[1].id));
  const deletedByAgent = await sendFromFreshPage(anotherSection, deletionPrompt, "Interactive fixture answered.");
  await expect(deletedByAgent.locator('[data-tool-name="delete_scheduled_task"].done')).toHaveCount(1);
  await deletedByAgent.close();
  assert.deepEqual((await savedTasks()).map(task => task.id), [initialTasks[0].id]);

  await jsTask.getByRole("button", { name: "Disable", exact: true }).click();
  await expect(jsTask).toContainText("Paused");
  await options.evaluate(id => chrome.runtime.sendMessage({ kind: "sw:scheduled_save", payload: { id, patch: {
    trigger: { code: "return false;", action: "notify" }, notifyWhen: null,
  } } }), initialTasks[0].id);
  await expect(jsTask).toContainText("JavaScript condition");
  const [pausedTask] = await savedTasks();
  assert.equal(pausedTask.resolvedUrl, new URL("?scheduled-spa=1", taskUrl).href);
  const listPage = await sendFromFreshPage(anotherSection, "List the saved fixture schedules.", "Interactive fixture answered.");
  await listPage.locator(".steps-hdr").last().click();
  await listPage.locator('[data-tool-name="list_scheduled_tasks"] .tool-hdr').last().click();
  const runButton = listPage.getByRole("button", { name: "Run now Direct JavaScript alert" });
  await runButton.evaluate(button => button.click());
  await expect(runButton).toBeEnabled();
  await expect(listPage.getByRole("status").filter({ hasText: "Manual run queued." })).toHaveCount(0);
  await runButton.click();
  await expect(listPage.getByRole("status").filter({ hasText: "Manual run queued." })).toBeVisible();
  await expect.poll(async () => {
    const [task] = await savedTasks();
    return task.lastRun?.id !== pausedTask.lastRun?.id && task.lastRun?.result.condition;
  }, { timeout: 40_000 }).toBe("waiting").catch(async error => {
    console.error("Paused manual run", await worker.evaluate(async taskId => {
      const { runs, audit } = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
      return { runs, audit: audit.filter(event => event.taskId === taskId).slice(-12) };
    }, pausedTask.id));
    throw error;
  });
  const [afterPausedRun] = await savedTasks();
  assert.equal(afterPausedRun.enabled, false);
  assert.equal(afterPausedRun.nextRunAt, pausedTask.nextRunAt);
  assert.equal(afterPausedRun.resolvedUrl, pausedTask.resolvedUrl);
  const deleteButton = listPage.getByRole("button", { name: "Delete Direct JavaScript alert" });
  listPage.once("dialog", dialog => dialog.dismiss());
  await deleteButton.click();
  assert.equal((await savedTasks()).length, 1);
  listPage.once("dialog", dialog => dialog.accept());
  await deleteButton.click();
  await expect(listPage.getByRole("status").filter({ hasText: "Task deleted." })).toBeVisible();
  await expect(jsTask).toHaveCount(0);
  await expect.poll(() => worker.evaluate(name => chrome.alarms.get(name), alarmName)).toBe(undefined);
  await expect(auditLog.getByText("Task removed", { exact: false })).toHaveCount(4);
  assert.ok(!listPage.isClosed());

  for (const request of ["Create a task with default ntfy at midnight Beijing time.", "Create a task without notifications."]) {
    const creation = await sendFromFreshPage(taskUrl, request, "Interactive fixture answered.");
    await expect(creation.locator('[data-tool-name="schedule_task"].done')).toHaveCount(1);
    await creation.close();
  }
  assert.deepEqual((await savedTasks()).map(task => task.ntfyChannels), [["Scheduled fixture"], []]);
  assert.deepEqual((await savedTasks()).map(task => task.timezone), ["Asia/Shanghai", localTimezone]);
  assert.equal(await worker.evaluate(() => scheduleFixture.channelCreations), 1);

  const [retryTask, silentTask] = await savedTasks();
  await section.locator("article").filter({ hasText: silentTask.title }).getByRole("button", { name: "Run now", exact: true }).click();
  await expect.poll(async () => (await savedTasks())[1].lastRun?.result.status).toBe("completed");
  assert.equal(await worker.evaluate(title => scheduleFixture.requests.findLast(request =>
    request.messages.at(-1)?.role === "user" && JSON.stringify(request.messages.at(-1).content).includes(title)
  ).tools.some(tool => tool.function.name === "send_ntfy_notification"), silentTask.title), false);
  const beforeAccountChange = await worker.evaluate(() => scheduleFixture.ntfy.length);
  const queuedTasks = () => worker.evaluate(async () =>
    (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"].deliveries.map(item => item.schedule?.taskId));
  const queueFailedPush = async () => {
    await worker.evaluate(() => { scheduleFixture.failuresRemaining = 1; });
    await section.locator("article").filter({ hasText: retryTask.title }).getByRole("button", { name: "Run now", exact: true }).click();
    await expect.poll(() => worker.evaluate(async () => {
      const { tasks, audit } = (await chrome.storage.local.get("xgoose.scheduledTasks"))["xgoose.scheduledTasks"];
      const last = tasks[0].lastRun;
      return last?.ntfyAlert === "pending" && audit.some(event => event.runId === last.id && event.outcome === "retrying");
    })).toBe(true);
    assert.deepEqual(await queuedTasks(), [retryTask.id]);
  };

  await queueFailedPush();
  await expect.poll(async () => (await savedTasks())[0].lastRun?.alert).toBe("sent");
  const browserRun = (await savedTasks())[0].lastRun;
  const explicitAlerts = await worker.evaluate(() => scheduleFixture.alerts.filter(alert => alert.options.title === "Explicit browser alert"));
  assert.deepEqual(explicitAlerts.map(alert => alert.id), [`xgoose-scheduled:${browserRun.id}`]);
  await flag.uncheck();
  await expect(controls).toBeHidden();
  await expect.poll(queuedTasks).toEqual([]);
  await flag.check();
  await expect(controls).toBeVisible();

  await queueFailedPush();
  await ntfyFlag.uncheck();
  await expect.poll(queuedTasks).toEqual([]);
  await ntfyFlag.check();
  await expect(channel).toContainText("Scheduled fixture");

  await queueFailedPush();
  await options.evaluate(id => chrome.runtime.sendMessage({ kind: "sw:scheduled_save", payload: { id, patch: {
    ntfyChannels: null,
  } } }), retryTask.id);
  assert.deepEqual(await queuedTasks(), []);
  await options.evaluate(id => chrome.runtime.sendMessage({ kind: "sw:scheduled_save", payload: { id, patch: {
    ntfyChannels: ["Scheduled fixture"],
  } } }), retryTask.id);

  const changeAccount = id => worker.evaluate(async id => {
    const key = "xgoose.account";
    const account = (await chrome.storage.local.get(key))[key];
    await chrome.storage.local.set({ [key]: { ...account, user: { ...account.user, id } } });
  }, id);
  await queueFailedPush();
  await changeAccount("other-fixture-account");
  await expect.poll(async () => (await savedTasks())[0].lastRun?.ntfyAlert, { timeout: 60_000 }).toBe("unavailable");

  await changeAccount("fixture-account");
  await queueFailedPush();
  await options.evaluate(id => chrome.runtime.sendMessage({ kind: "sw:scheduled_delete", payload: { id } }), retryTask.id);
  assert.deepEqual(await queuedTasks(), []);
  assert.equal(await worker.evaluate(() => scheduleFixture.ntfy.length), beforeAccountChange);

  console.log("Scheduled tasks passed: list-before-save instructions, duplicate prevention, Agent updates and deletion, delete and run-now buttons, alarms, chat and tab recovery, audit and telemetry, in-extension ntfy setup, JS and Agent conditional delivery, and disable.");
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
}
