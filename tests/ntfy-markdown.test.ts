import assert from "node:assert/strict";
import test from "node:test";
import { NTFY_MESSAGE_LIMIT, splitNtfyMessage } from "../apps/chrome/src/shared/ntfyMarkdown";

test("multipart Markdown preserves fenced code and indentation", () => {
  const fence = "```";
  const contents = `${"x".repeat(985)}\n    indented();`;
  const parts = splitNtfyMessage(`${fence}js\n${contents}\n${fence}`);
  assert.equal(parts.length, 2);
  assert.ok(parts.every(part => part.length <= NTFY_MESSAGE_LIMIT && part.startsWith(fence + "js") && part.endsWith(fence)));
  const combined = parts.map(part => part.slice(fence.length + 3, -(fence.length + 1))).join("\n");
  assert.equal(combined, contents);
});
