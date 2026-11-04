// Automation rules -- the Monday.com "when X, then Y" recipes Vikunja lacks.
//
// Each rule:
//   name   shown in the logs
//   on     webhook event name(s), e.g. 'task.created'. See the event list with:
//          curl -s -H "Authorization: Bearer $TOKEN" localhost:19301/api/v1/webhooks/events
//   when   (ctx) => boolean   optional filter
//   then   async (ctx) => string|void   the action; a returned string is logged
//
// ctx = { event, task, doer, data, api, PRIORITY, state, previous }
//   task      the task from the webhook payload (fresh state after the change)
//   previous  the last task state this service saw (null the first time) --
//             Vikunja sends only the new state, so this is how rules detect
//             transitions such as "became done"
//   api       see ./vikunja.js (comment, assign, addLabel, updateTask, call...)
//
// Changes made by the automation-bot itself are ignored, so rules cannot loop.
// This file is reloaded automatically when it changes -- no restart needed.

export default [
  {
    name: 'Bug triage: label and raise priority',
    on: 'task.created',
    when: ({ task }) => /^\s*(bug|fix)\b[:\s]/i.test(task.title),
    then: async ({ task, api, PRIORITY }) => {
      await api.addLabel(task.id, 'bug', 'e2445c');
      if ((task.priority ?? 0) < PRIORITY.high) await api.updateTask(task.id, { priority: PRIORITY.high });
      return `labelled ${task.identifier || '#' + task.id} as bug, priority high`;
    },
  },
  {
    name: 'Assign the creator when nobody is assigned',
    on: 'task.created',
    when: ({ task, doer }) => doer && !(task.assignees?.length),
    then: async ({ task, doer, api }) => {
      await api.assign(task.id, doer.id);
      return `assigned to ${doer.username}`;
    },
  },
  {
    name: 'Comment when a task is completed',
    on: 'task.updated',
    when: ({ task, previous }) => task.done && previous && !previous.done,
    then: async ({ task, doer, api }) => {
      await api.comment(task.id, `<p>✅ Marked done by <strong>${doer?.name || doer?.username || 'someone'}</strong>.</p>`);
      return 'completion comment added';
    },
  },
  {
    name: 'Flag urgent tasks without a due date',
    on: ['task.created', 'task.updated'],
    // Vikunja reports "no due date" as 0001-01-01T00:00:00Z.
    when: ({ task, PRIORITY }) => !task.done && task.priority >= PRIORITY.urgent && (!task.due_date || task.due_date.startsWith('0001')),
    then: async ({ task, api }) => {
      await api.addLabel(task.id, 'needs-due-date', 'fdab3d');
      return 'labelled needs-due-date';
    },
  },
];
