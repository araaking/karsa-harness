// Pure task graph validator and dependency helpers (F2-05 / E4.2).
// Enforces <= 8 tasks, unique ids, valid dependency refs, and acyclicity.

export interface TaskNode {
  id: string;
  prompt: string;
  after?: string[];
  kind?: "general" | "explore";
  agent?: string;
}

export const MAX_TASK_GRAPH_NODES = 8;

export function validateTaskGraph(tasks: readonly TaskNode[]): { ok: true; order: TaskNode[] } | { ok: false; error: string } {
  if (tasks.length === 0) return { ok: false, error: "Task graph must contain at least one task." };
  if (tasks.length > MAX_TASK_GRAPH_NODES) {
    return { ok: false, error: `Task graph has ${tasks.length} tasks (maximum ${MAX_TASK_GRAPH_NODES}).` };
  }
  const byId = new Map<string, TaskNode>();
  for (const t of tasks) {
    if (!t.id || t.id.trim() === "") return { ok: false, error: "Every task must have a non-empty id." };
    if (byId.has(t.id)) return { ok: false, error: `Duplicate task id "${t.id}".` };
    if (!t.prompt || t.prompt.trim() === "") return { ok: false, error: `Task "${t.id}" must have a non-empty prompt.` };
    byId.set(t.id, t);
  }
  for (const t of tasks) {
    for (const dep of t.after ?? []) {
      if (dep === t.id) return { ok: false, error: `Task "${t.id}" cannot depend on itself.` };
      if (!byId.has(dep)) return { ok: false, error: `Task "${t.id}" depends on unknown task "${dep}".` };
    }
  }
  // Kahn topological sort to reject cycles and compute deterministic launch order.
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const t of tasks) {
    inDegree.set(t.id, (t.after ?? []).length);
    for (const dep of t.after ?? []) {
      const list = dependents.get(dep) ?? [];
      list.push(t.id);
      dependents.set(dep, list);
    }
  }
  const queue = tasks.filter((t) => inDegree.get(t.id) === 0).map((t) => t.id);
  const order: TaskNode[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(byId.get(id)!);
    for (const next of dependents.get(id) ?? []) {
      const d = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, d);
      if (d === 0) queue.push(next);
    }
  }
  if (order.length !== tasks.length) {
    return { ok: false, error: "Task graph contains a dependency cycle." };
  }
  return { ok: true, order };
}
