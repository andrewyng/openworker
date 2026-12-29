import { requiresInput } from "./ticket-questions.js";
import type { WorkItem, WorkNotice } from "./work-board.js";

export const completionChoice = {
  type: "boolean",
  description: "Mark a grouping task Done when all its subtasks are Done. Defaults to false. Never overrides operator choices or required reviews.",
};

export function validateParent(items: WorkItem[], parentId: unknown, dependencies: string[]): string | undefined {
  if (parentId === undefined) return;
  const parent = items.find(item => item.id === parentId);
  if (!parent || parent.verifies || parent.closes || parent.status === "done" || parent.status === "cancelled")
    return "Choose an open implementation or grouping task as the parent.";

  if (parent.humanTask || requiresInput(parent)) return "Resolve the operator’s work before adding subtasks.";
  if (parent.milestones?.length) return "Create subtasks on a grouping ticket and plan milestones on its implementation tickets.";
  if (parent.strategy === "single") return "Single-agent ticket. Ask the user to change its strategy before splitting.";

  // Parent links are immutable and point at earlier cards. A dependency can still
  // introduce a cycle if it already waits for this parent, even indirectly.
  if (!dependencies.length) return;
  const waitsFor = new Map(items.map(item => [item.id, [...item.dependencies]]));
  for (const item of items) {
    if (item.parentId) waitsFor.get(item.parentId)?.push(item.id);
    if (item.verifies) waitsFor.get(item.id)!.push(item.verifies);
  }
  const pending = new Set(dependencies);
  for (const id of pending) {
    if (id === parent.id) return "A subtask cannot depend on its parent or a task waiting for that parent.";
    for (const next of waitsFor.get(id) ?? []) pending.add(next);
  }
}

export function completionError(item: WorkItem, value: unknown, operator: boolean) {
  if (typeof value !== "boolean") return "Choose whether to mark the parent Done automatically.";
  if (item.verifies || item.closes || item.status === "cancelled" || item.status === "done")
    return "Choose an open implementation or grouping task.";
  if (!operator && item.completionSetBy === "operator") return "Only the operator can change their completion choice.";
}

export function unfinishedSubtasks(items: WorkItem[], id: string) {
  return items.some(child => child.parentId === id && child.status !== "done" && child.status !== "cancelled");
}

function terminal(item: WorkItem | undefined) {
  return item?.status === "done" || item?.status === "cancelled";
}

// Fold the entire cascade into the same journal write as the initiating change.
// Compare transitions, so comments, retries and restarts never re-issue notices.
export function reconcileParents(before: WorkItem[], items: WorkItem[], changed: WorkItem, notices: WorkNotice[]) {
  const activity: {card: string; title: string; action: string}[] = [];
  if (!changed.parentId && !changed.subtaskGroup && !changed.verifies && !items.some(i => i.subtaskGroup && i.dependencies.includes(changed.id)))
    return activity;
  const previous = new Map(before.map(item => [item.id, item]));
  const positions = new Map(items.map((item, index) => [item.id, index]));
  const get = (id: string) => items[positions.get(id)!]!;
  const pending = new Set<string>();
  const notify = (parent: WorkItem, text: string) => {
    notices.push({id: "subtasks-" + parent.id + "-" + parent.revision, itemId: parent.id, text});
  };
  const cascade = (item: WorkItem, old?: WorkItem) => {
    if (item.parentId && old?.status !== item.status)
      pending.add(item.parentId);
    if (old?.status !== item.status && (terminal(old) || terminal(item))) {
      for (const dependent of items) {
        if (dependent.subtaskGroup && dependent.dependencies.includes(item.id)) pending.add(dependent.id);
      }
    }
  };
  const original = previous.get(changed.id);
  cascade(changed, original);
  if (changed.subtaskGroup && changed.autoCompleteOnSubtasksDone && !original?.autoCompleteOnSubtasksDone)
    pending.add(changed.id);
  // A pending verification holds automatic closure until its evidence is accepted.
  if (changed.verifies && !changed.closes && changed.status === "done" && original?.status !== "done") {
    const source = get(changed.verifies);
    if (source?.subtaskGroup && source.autoCompleteOnSubtasksDone && source.status === "review" &&
        !items.some(card=>card.verifies===source.id && !terminal(card))) pending.add(source.id);
  }

  for (const id of pending) {
    pending.delete(id);
    const current = get(id);
    if (current.status === "cancelled") continue;
    const children = items.filter(item => item.parentId === id);
    if (!children.length) continue;
    const newlyLinked = children.some(child => !previous.has(child.id));
    const cancelled = children.find(child => child.status === "cancelled" && previous.get(child.id)?.status !== "cancelled");
    const reopened = children.find(child => child.status !== "done" && previous.get(child.id)?.status === "done");
    const done = children.filter(child => child.status === "done").length;
    const complete = done === children.length;
    const ready = children.every(terminal) && current.dependencies.every(dep => get(dep)?.status === "done");
    const group = current.subtaskGroup || (newlyLinked && current.status === "backlog" &&
      !current.assignee && !current.taskId && !current.owners && !current.submission && !current.pushed &&
      !current.integrated && !current.report && !current.decisions?.length);
    const parent = {...current, revision: current.revision + (changed.id === id ? 0 : 1)};
    if (group) {
      parent.subtaskGroup = true;
      parent.triage = undefined;
    }
    // Intermediate child states update the visible progress without waking the Lead.
    if (!newlyLinked && !cancelled && !reopened && !ready && current.status !== "review" && !current.autoCompleted) {
      items[positions.get(id)!] = parent;
      continue;
    }
    // Replace a pending readiness notice if a child is reopened before delivery.
    for (let i = notices.length - 1; i >= 0; i--) {
      const notice = notices[i]!;
      if (notice.itemId === id && (notice.id.startsWith("subtasks-") || current.triage))
        notices.splice(i, 1);
    }
    const describe = (action: string) => activity.push({card:id, title:parent.title, action});
    if (parent.status === "done" && parent.autoCompleted && !ready) {
      parent.status = "running";
      parent.autoCompleted = undefined;
      parent.reviewNote = undefined;
      describe("Reopened after a child or prerequisite reopened");
    } else if (parent.status === "done") {
      if (reopened) notify(parent, reopened.id + " reopened. Check whether to reopen manually completed parent " + id + ".");
    } else {
      const outstandingReview = items.some(card => card.verifies === id && card.status !== "done" && card.status !== "cancelled");
      if (group) parent.status = ready ? "review" : "running";
      if (group && complete && ready && parent.autoCompleteOnSubtasksDone && !outstandingReview) {
        parent.status = "done";
        parent.autoCompleted = true;
        parent.reviewNote = "All " + done + " subtasks completed.";
        describe("Automatically completed after all subtasks finished");
      } else if (cancelled) {
        notify(parent, cancelled.id + " was cancelled. Review the remaining scope of parent " + id + ".");
      } else if (complete && ready) {
        const summary = done === 1 ? "The only subtask of " + id + " is Done." : "All " + done + " subtasks of " + id + " are Done.";
        notify(parent, summary + " Review the original requirements, verify the combined outcome and complete the parent if satisfied. Respect outstanding reviews and integration requirements.");
      } else if (ready) {
        notify(parent, "Remaining subtasks of " + id + " finished with cancellations. Check the scope before closing the parent.");
      }
    }
    items[positions.get(id)!] = parent;
    cascade(parent, current);
  }
  return activity;
}
