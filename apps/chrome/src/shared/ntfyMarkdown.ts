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

/** The hosted relay accepts 1000 UTF-16 code units per push. Prefer splitting
 * between Markdown blocks or full lines, and keep every part for delivery. */
export function splitNtfyMessage(text: string): string[] {
  let remaining = formatNtfyMessage(text);
  const parts: string[] = [];
  while (remaining.length > NTFY_MESSAGE_LIMIT) {
    const prefix = remaining.slice(0, NTFY_MESSAGE_LIMIT);
    const paragraph = prefix.lastIndexOf("\n\n");
    const line = prefix.lastIndexOf("\n");
    const space = prefix.lastIndexOf(" ");
    const boundary = [paragraph, line, space].find(position => position >= NTFY_MESSAGE_LIMIT / 2);
    const highSurrogate = /[\uD800-\uDBFF]$/u.test(prefix);
    const end = boundary ?? (highSurrogate ? NTFY_MESSAGE_LIMIT - 1 : NTFY_MESSAGE_LIMIT);
    parts.push(remaining.slice(0, end).trimEnd());
    remaining = remaining.slice(end).trimStart();
  }
  if (remaining) parts.push(remaining);
  return parts;
}
