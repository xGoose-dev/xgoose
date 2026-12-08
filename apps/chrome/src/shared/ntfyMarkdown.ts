export const NTFY_MESSAGE_LIMIT = 1000;

export const NTFY_MARKDOWN_GUIDANCE =
  "Write concise Markdown. Use headings for sections, bullets for multiple items, and explicit Markdown links with short labels. Use lists for comparisons. Long results are delivered in numbered parts when needed.";

const plainLinkItem = /^(?!\s|[#>*+`~|_\-]|\d+[.)]\s)([^\[\]<>`]+?)\s+(https?:\/\/[^\s<>]+)$/u;

export function formatNtfyMessage(text: string): string {
  const message = text.trim();
  // Preserve code blocks verbatim. A line of source can look like a digest item.
  if (/^\s*(?:```|~~~)/mu.test(message)) return message;

  const lines = message.split(/\r?\n/u);
  let remaining = message.length > NTFY_MESSAGE_LIMIT ? Infinity : NTFY_MESSAGE_LIMIT - message.length;
  for (let start = 0; start < lines.length;) {
    const items: Array<{ label: string; url: string }> = [];
    for (let index = start; index < lines.length; index++) {
      const item = plainLinkItem.exec(lines[index]);
      if (!item || /https?:\/\//u.test(item[1]) || !URL.canParse(item[2])) break;
      items.push({ label: item[1], url: item[2] });
    }
    if (!items.length) {
      start++;
      continue;
    }

    const end = start + items.length;
    const preceding = lines[start - 1] ?? "";
    const heading = items.length > 1 && preceding.length <= 70 &&
      /^[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(preceding);
    const original = lines.slice(start, end).join("\n");
    const list = items.map(({ label, url }) => `- [${label}](<${url}>)`).join("\n");
    if (items.length > 1 && list.length - original.length <= remaining) {
      lines.splice(start, items.length, ...list.split("\n"));
      remaining -= list.length - original.length;
      if (heading && remaining >= 3) {
        lines[start - 1] = `## ${preceding}`;
        remaining -= 3;
      }
    } else {
      // Near the publish limit, keep all original entries and linkify the ones that fit.
      for (let index = start; index < end && remaining >= 2; index++) {
        const { url } = items[index - start];
        lines[index] = lines[index].slice(0, -url.length) + `<${url}>`;
        remaining -= 2;
      }
    }
    start = end;
  }
  return lines.join("\n");
}

/** Split at Markdown boundaries and reopen code fences around continued code. */
export function splitNtfyMessage(text: string): string[] {
  const message = formatNtfyMessage(text);
  if (!message) return [];
  if (message.length <= NTFY_MESSAGE_LIMIT) return [message];

  const markers = [...message.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gmu)]
    .filter(marker => marker[0].length + marker[1].length + 4 < NTFY_MESSAGE_LIMIT);
  const closingSize = markers.reduce((size, marker) => Math.max(size, marker[1].length + 1), 0);
  const parts: string[] = [];
  let fence: { opening: string; delimiter: string } | undefined;
  let cursor = 0;
  for (let offset = 0; offset < message.length;) {
    const opening = fence ? `${fence.opening}\n` : "";
    const capacity = Math.max(2, NTFY_MESSAGE_LIMIT - closingSize - opening.length);
    const window = message.slice(offset, offset + capacity);
    const hasMore = offset + window.length < message.length;
    const paragraph = window.lastIndexOf("\n\n");
    const line = window.lastIndexOf("\n");
    const space = window.lastIndexOf(" ");
    const boundary = [paragraph, line, fence ? -1 : space].find(position => position >= capacity / 2);
    const highSurrogate = /[\uD800-\uDBFF]$/u.test(window);
    let end = hasMore ? offset + (boundary === undefined ? window.length - Number(highSurrogate) : boundary + 1) : message.length;
    while (cursor < markers.length && markers[cursor].index < end) {
      const marker = markers[cursor];
      if (marker.index + marker[0].length > end) {
        if (marker.index > offset) end = marker.index;
        break;
      }
      cursor++;
      if (!fence && marker[0].length + closingSize + 3 < NTFY_MESSAGE_LIMIT) {
        fence = { opening: marker[0], delimiter: marker[1] };
      } else if (fence && marker[1][0] === fence.delimiter[0] &&
          marker[1].length >= fence.delimiter.length && !marker[2].trim()) {
        fence = undefined;
      }
    }
    const body = message.slice(offset, end);
    const closing = fence && end < message.length ? `${body.endsWith("\n") ? "" : "\n"}${fence.delimiter}` : "";
    const part = (opening + body + closing).trim();
    if (part) parts.push(part);
    offset = end;
  }
  return parts;
}
