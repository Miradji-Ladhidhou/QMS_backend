import { describe, expect, it } from 'vitest';
import { isTaskReminderDue } from './notificationJob.js';

describe('Task notification window', () => {
  it('honors the configured lead time and continues to flag overdue tasks', () => {
    expect(isTaskReminderDue('2026-12-10', 7, '2026-12-03')).toBe(true);
    expect(isTaskReminderDue('2026-12-10', 3, '2026-12-03')).toBe(false);
    expect(isTaskReminderDue('2026-12-02', 0, '2026-12-03')).toBe(true);
  });

  it('does not send for invalid dates', () => {
    expect(isTaskReminderDue('not-a-date', 7, '2026-12-03')).toBe(false);
  });
});
