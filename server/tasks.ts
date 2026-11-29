import { Router } from "express";
import { z } from "zod";
import {
  dueDateSchema,
  effortSchema,
  prioritySchema,
  publicTask,
  publicTasks,
  timeSchema,
  validateWindow,
  type TaskStore,
} from "./task-store.ts";

const titleField = z.string().trim().min(1).max(200);

const createTaskSchema = z.strictObject({
  title: titleField,
  priority: prioritySchema.optional(),
  effort: effortSchema.optional(),
  dueDate: dueDateSchema.optional(),
  dueTime: timeSchema.optional(),
  startDate: dueDateSchema.optional(),
  startTime: timeSchema.optional(),
  remind: z.enum(["auto", "off"]).optional(),
  remindMinutesBefore: z.number().int().min(0).max(1440).optional(),
  quietDuring: z.boolean().optional(),
  parentId: z.string().min(1).optional(),
});

const updateTaskSchema = z
  .strictObject({
    title: titleField.optional(),
    done: z.boolean().optional(),
    priority: prioritySchema.nullable().optional(),
    effort: effortSchema.nullable().optional(),
    dueDate: dueDateSchema.nullable().optional(),
    dueTime: timeSchema.nullable().optional(),
    startDate: dueDateSchema.nullable().optional(),
    startTime: timeSchema.nullable().optional(),
    remind: z.enum(["auto", "off"]).nullable().optional(),
    remindMinutesBefore: z.number().int().min(0).max(1440).nullable().optional(),
    quietDuring: z.boolean().nullable().optional(),
    parentId: z.string().min(1).nullable().optional(),
  })
  .refine((changes) => Object.keys(changes).length > 0);

const taskNotFound = { error: "找不到这条任务。" };
const fieldHint =
  "请提供有效的 title、done、priority、effort、dueDate、dueTime、startDate、startTime 或 parentId 字段。";

export function taskRouter(tasks: TaskStore) {
  const router = Router();

  router.get("/", (_req, res) => {
    res.json(publicTasks(tasks.list()));
  });

  router.post("/", (req, res) => {
    const input = createTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供 1 至 200 个字符的任务标题和有效的可选字段。" });
    }
    if (input.data.parentId && !tasks.get(input.data.parentId)) {
      return res.status(400).json({ error: "找不到这条父任务。" });
    }
    const windowError = validateWindow(input.data);
    if (windowError) return res.status(400).json({ error: windowError });
    res.status(201).json(publicTask(tasks.create(input.data)));
  });

  router.patch("/:id", (req, res) => {
    const input = updateTaskSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: fieldHint });
    if (typeof input.data.parentId === "string" && !tasks.get(input.data.parentId)) {
      return res.status(400).json({ error: "找不到这条父任务。" });
    }

    const current = tasks.get(req.params.id);
    if (!current) return res.status(404).json(taskNotFound);

    // 只改一个字段时，也要和已有值拼起来再做一次关系校验。
    const windowError = validateWindow({
      dueDate: input.data.dueDate === undefined ? current.dueDate : input.data.dueDate,
      dueTime: input.data.dueTime === undefined ? current.dueTime : input.data.dueTime,
      startDate: input.data.startDate === undefined ? current.startDate : input.data.startDate,
      startTime: input.data.startTime === undefined ? current.startTime : input.data.startTime,
    });
    if (windowError) return res.status(400).json({ error: windowError });

    const updated = tasks.update(req.params.id, input.data);
    if (!updated) return res.status(404).json(taskNotFound);
    res.json(publicTask(updated));
  });

  router.delete("/:id", (req, res) => {
    if (!tasks.remove(req.params.id)) return res.status(404).json(taskNotFound);
    res.sendStatus(204);
  });

  return router;
}
