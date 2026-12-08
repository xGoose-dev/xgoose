import { translate } from "@/shared/locale";
import { send, type MessageMap } from "@/shared/messages";

export function renderScheduledTaskActions(tasks: MessageMap["sw:scheduled_agent_list"]["response"], sourceConversationId?: string): HTMLElement {
  const list = document.createElement("ul");
  list.className = "tool-output-list";
  if (!tasks.length) {
    const empty = document.createElement("li");
    empty.textContent = translate("No scheduled tasks yet.");
    list.append(empty);
  }
  for (const task of tasks) {
    const row = document.createElement("li");
    const details = document.createElement("span");
    details.dataset.noI18n = "";
    details.textContent = task.title;
    const url = document.createElement("small");
    url.textContent = task.url;
    details.append(url);
    row.append(details);
    if (task.canUpdate) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = translate("Delete");
      button.setAttribute("aria-label", `${button.textContent} ${task.title}`);
      const status = document.createElement("span");
      status.setAttribute("role", "status");
      button.addEventListener("click", async () => {
        if (!window.confirm(`${translate("Delete this scheduled task?")}\n\n${task.title}`)) return;
        button.disabled = true;
        try {
          await send("sw:scheduled_delete", { id: task.id, sourceConversationId });
          button.remove();
          status.textContent = translate("Task deleted.");
        } catch (error) {
          button.disabled = false;
          status.textContent = translate(error instanceof Error ? error.message : String(error));
        }
      });
      row.append(button, status);
    }
    list.append(row);
  }
  return list;
}
