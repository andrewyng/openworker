import type { MemoryEntry, MemorySnapshot } from "@openworkerai/harness-sdk";
import { leadPreferenceFields, verificationChoices } from "./lead-preferences.js";

function field<T extends HTMLElement>(name: string): T {
  return document.getElementById("memory-" + name) as T;
}

export function leadMemoryPanel(operatorKey: () => string | null) {
  const list = field("list");
  const status = field("status");
  const add = field<HTMLButtonElement>("add");
  const dialog = field<HTMLDialogElement>("dialog");
  const form = field<HTMLFormElement>("form");
  const summary = field<HTMLInputElement>("summary");
  const content = field<HTMLTextAreaElement>("content");
  const include = field<HTMLInputElement>("include");
  const examples = field<HTMLSelectElement>("example");
  const feedback = field("feedback");
  const reload = field<HTMLButtonElement>("reload");
  const save = field<HTMLButtonElement>("save");
  const remove = field<HTMLButtonElement>("remove");
  let snapshot: MemorySnapshot | undefined;
  let editing: MemoryEntry | undefined;
  let request: AbortController | undefined;
  let writing = false;
  let lastRead = 0;

  function renderGroup(title: string, entries: MemoryEntry[]) {
    const group = document.createElement("section");
    const header = document.createElement("header");
    const heading = document.createElement("h3");
    heading.textContent = title;
    header.append(heading);
    if (entries.length) {
      const column = document.createElement("span");
      column.textContent = "Always include";
      header.append(column);
    }
    group.append(header);
    if (!entries.length) {
      const hint = document.createElement("p");
      hint.textContent = "Add a memory here or ask the Lead in chat. For example, “Remember that we use pnpm in this project.”";
      group.append(hint);
    }
    for (const entry of entries) {
      const row = document.createElement("div");
      row.className = "memory-row";
      const text = document.createElement("div");
      const label = document.createElement("strong");
      label.textContent = entry.summary;
      if(entry.key==="verification" && entry.content===verificationChoices[0])label.append(" · Default");
      const body = document.createElement("p");
      body.textContent = entry.content || "No preference set";
      text.append(label, body);
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-label", "Always include " + entry.summary);
      toggle.checked = entry.alwaysInclude;
      toggle.disabled = !entry.content;
      toggle.onchange = () => {
        const alwaysInclude = toggle.checked;
        toggle.checked = entry.alwaysInclude;
        void sync({ action: "update", id: entry.id, expectedRevision: entry.revision,
          summary: entry.summary, content: entry.content, alwaysInclude });
      };
      const edit = document.createElement("button");
      edit.type = "button";
      edit.textContent = entry.content ? "Edit" : "Add";
      edit.setAttribute("aria-label", edit.textContent + " " + entry.summary);
      edit.onclick = () => openEditor(entry);
      row.append(text, toggle, edit);
      group.append(row);
    }
    return group;
  }

  function render(next: MemorySnapshot) {
    const order = new Map<string, number>(leadPreferenceFields.map(({ key }, index) => [key, index]));
    const preferences = next.entries.filter(m => m.key).sort((a,b) => (order.get(a.key!) ?? 99) - (order.get(b.key!) ?? 99));
    const ordinary = next.entries.filter(m => !m.key).reverse();
    const delivery = new Set(["testing","verification","review"]);
    const technical = ordinary.filter(m=>m.summary.toLowerCase()==="technical preferences");
    const project = renderGroup("Technical preferences",technical);
    if(!technical.length){
      project.querySelector("p")!.textContent="Set your preferred stack, conventions or project constraints.";
      const addStack=document.createElement("button");
      addStack.type="button";
      addStack.className="settings-button";
      addStack.textContent="Add technical preferences";
      addStack.onclick=()=>{
        openEditor();
        summary.value="Technical preferences";
        include.checked=true;
        content.placeholder="Use TypeScript and the project’s existing component library.";
        content.focus();
      };
      project.append(addStack);
    }
    list.replaceChildren(
      renderGroup("Requirements and design",preferences.filter(m=>!delivery.has(m.key!))),
      project,
      renderGroup("Testing and delivery",preferences.filter(m=>delivery.has(m.key!))),
      renderGroup("Project memories",ordinary.filter(m=>!technical.includes(m))));
    snapshot = next;
  }

  function openEditor(entry?: MemoryEntry) {
    editing = entry;
    const preset = leadPreferenceFields.find(option => option.key === entry?.key);
    field("editor-title").textContent = entry?.key ? entry.summary : entry ? "Edit memory" : "Add memory";
    field("label").hidden = summary.disabled = !!entry?.key;
    summary.value = entry?.summary ?? "";
    content.value = entry?.content ?? "";
    content.placeholder = preset?.example ?? "Remember that we use pnpm in this project.";
    include.checked = entry?.alwaysInclude ?? false;
    examples.replaceChildren(new Option("Choose an example…", ""));
    const samples = entry?.key === "verification" ? verificationChoices : preset ? [preset.starter, ...preset.presets, preset.example] :
      ["Use pnpm for this project.", "Keep progress updates short.", "Run the browser tests before merging UI changes."];
    for (const sample of new Set(samples.filter(Boolean))) examples.add(new Option(sample, sample));
    examples.onchange = () => {
      if (!examples.value) return;
      content.value = examples.value;
      if (!entry && !summary.value) summary.value = ["Package manager", "Progress updates", "Browser tests"][examples.selectedIndex - 1]!;
      examples.selectedIndex = 0;
      content.focus();
    };
    remove.hidden = !entry?.content;
    remove.textContent = entry?.key ? "Clear" : "Delete";
    reload.hidden = true;
    feedback.textContent = "";
    save.disabled = remove.disabled = false;
    if (!dialog.open) dialog.showModal();
    (entry ? content : summary).focus();
  }

  function showConflict() {
    save.disabled = true;
    remove.disabled = true;
    reload.hidden = false;
    feedback.textContent = "This memory changed elsewhere. Your draft is here until you reload or cancel.";
  }

  async function sync(change?: object) {
    const key = operatorKey();
    if (!key || writing) return false;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    writing = !!change;
    const inEditor = dialog.open && writing;
    if (writing) {
      status.textContent = feedback.textContent = "";
      list.inert = form.inert = add.disabled = true;
    }
    try {
      const response = await fetch("api/lead-memory", {
        method: change ? "POST" : "GET",
        headers: { "X-OpenWorker-Write": key, "Content-Type": "application/json" },
        cache: "no-store", signal: controller.signal, body: change ? JSON.stringify(change) : undefined,
      });
      const result = await response.json();
      if (controller.signal.aborted) return false;
      if (!response.ok) {
        if (response.status === 409 && inEditor) showConflict();
        else (inEditor ? feedback : status).textContent = result.error ?? "Could not save Lead memory.";
        return false;
      }
      const next = result as MemorySnapshot;
      if (change || next.revision !== snapshot?.revision) {
        render(next);
        if (inEditor) dialog.close();
        else if (dialog.open && editing && next.entries.find(m => m.id === editing!.id)?.revision !== editing.revision)
          showConflict();
      }
      if(change)status.textContent = "Saved for the Lead’s next turn.";
      return true;
    } catch {
      if (!controller.signal.aborted) (inEditor ? feedback : status).textContent = "Could not reach the Board. Check the connection.";
      return false;
    } finally {
      if (!controller.signal.aborted) {
        request = undefined;
        writing = false;
        if (change) list.inert = form.inert = add.disabled = false;
      }
    }
  }

  add.onclick = () => openEditor();
  field("cancel").onclick = () => dialog.close();
  dialog.oncancel = event => { if (writing) event.preventDefault(); };
  dialog.onclose = () => { editing = undefined; form.reset(); };
  reload.onclick = async () => {
    if (!await sync()) return;
    const current = snapshot?.entries.find(m => m.id === editing?.id);
    if (current) openEditor(current);
    else dialog.close();
  };
  remove.onclick = () => {
    if (!editing || !window.confirm((editing.key ? "Clear " : "Delete ") + editing.summary + "?")) return;
    void sync({ action: editing.key ? "clear" : "delete", id: editing.id, expectedRevision: editing.revision });
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (save.disabled) return;
    const bytes = new TextEncoder();
    const limit = editing?.key ? 6000 : 2000;
    if (!summary.value.trim() || !content.value.trim() || bytes.encode(summary.value).length > 240 || bytes.encode(content.value).length > limit) {
      feedback.textContent = "Enter a title up to 240 bytes and a memory up to " + limit + " bytes.";
      return;
    }
    void sync({ action: editing ? "update" : "create", id: editing?.id, expectedRevision: editing?.revision,
      summary: summary.value, content: content.value, alwaysInclude: include.checked });
  };

  return {
    refresh() {
      if (request || Date.now() - lastRead < 1500 || document.hidden) return;
      lastRead = Date.now();
      return sync();
    },
    reset() {
      request?.abort();
      request = undefined;
      writing = false;
      snapshot = editing = undefined;
      lastRead = 0;
      dialog.close();
      form.reset();
      list.replaceChildren();
      status.textContent = feedback.textContent = field("editor-title").textContent = "";
      list.inert = form.inert = add.disabled = false;
    },
  };
}
