import { Router } from "express";
import { z } from "zod";
import { dueDateSchema, effortSchema, prioritySchema, type TaskStore } from "./task-store.ts";

const titleField = z.string().trim().min(1).max(200);

const createTaskSchema = z.strictObject({
  title: titleField,
  priority: prioritySchema.optional(),
  effort: effortSchema.optional(),
  dueDate: dueDateSchema.optional(),
  parentId: z.string().min(1).optional(),
});

const updateTaskSchema = z
  .strictObject({
    title: titleField.optional(),
    done: z.boolean().optional(),
    priority: prioritySchema.nullable().optional(),
    effort: effortSchema.nullable().optional(),
    dueDate: dueDateSchema.nullable().optional(),
    parentId: z.string().min(1).nullable().optional(),
    aliases: z.array(z.string().trim().min(1).max(40)).max(5).nullable().optional(),
  })
  .refine((changes) => Object.keys(changes).length > 0);

const taskNotFound = { error: "找不到这条任务。" };

export function taskRouter(tasks: TaskStore) {
  const router = Router();

  router.get("/", (_req, res) => {
    res.json(tasks.list());
  });

  router.post("/", (req, res) => {
    const input = createTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供 1 至 200 个字符的任务标题和有效的可选字段。" });
    }
    if (input.data.parentId && !tasks.get(input.data.parentId)) {
      return res.status(400).json({ error: "找不到这条父任务。" });
    }
    res.status(201).json(tasks.create(input.data));
  });

  router.patch("/:id", (req, res) => {
    const input = updateTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res
        .status(400)
        .json({ error: "请提供有效的 title、done、priority、effort、dueDate 或 parentId 字段。" });
    }
    if (typeof input.data.parentId === "string" && !tasks.get(input.data.parentId)) {
      return res.status(400).json({ error: "找不到这条父任务。" });
    }

    const updated = tasks.update(req.params.id, input.data);
    if (!updated) return res.status(404).json(taskNotFound);
    res.json(updated);
  });

  router.delete("/:id", (req, res) => {
    if (!tasks.remove(req.params.id)) return res.status(404).json(taskNotFound);
    res.sendStatus(204);
  });

  return router;
}
