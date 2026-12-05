import { expect, it } from 'vitest';
import { MainReminderPolicyStore, type ReminderPolicyWrite } from '../src/backend/main/reminderPolicies.js';
import { sessionSchedulePath } from '../src/backend/main/context.js';
import { Session, SessionConnection, SessionReminderPolicy } from '../src/shapes/models.js';
import { connectionId, ctx, fixture } from './fixtures/main-dsl.js';

const monthlyId = 'https://test.example/monthly';
const weeklyId = 'https://test.example/weekly';
const separateConnectionId = 'https://test.example/separate-zoom';

const weeklyRule: ReminderPolicyWrite = {
  enabled: true,
  offsetsMinutes: [60],
  channels: ['email'],
  reminderTemplate: { key: 'reminder.weekly', version: '1' },
  changeTemplate: { key: 'changed.weekly', version: '1' },
  notifyChanges: false,
  lateGraceMinutes: 5,
  expiryMinutesAfterStart: 15,
  staleData: 'suppress',
};

const monthlyRule: ReminderPolicyWrite = {
  ...weeklyRule,
  offsetsMinutes: [30],
  reminderTemplate: { key: 'reminder.monthly', version: '1' },
};

function seed(weeklyConnectionId: string) {
  const f = fixture();
  for (const [id, providerSessionId, connection] of [
    [monthlyId, 'zoom-monthly', connectionId],
    [weeklyId, 'zoom-weekly', weeklyConnectionId],
  ]) {
    f.ds.seed(Session, {
      id, ...ctx, title: 'Same display title', providerSessionId,
      connection: { id: connection }, revision: 'schedule-1',
    });
  }
  if (weeklyConnectionId !== connectionId) {
    f.ds.seed(SessionConnection, {
      id: weeklyConnectionId, ...ctx, providerKind: 'zoom',
      providerAccountId: 'separate-zoom-account', health: 'connected', grantedApplicationIds: ['app-a'],
    });
  }
  const store = new MainReminderPolicyStore(f.binding, f.coordinator, async () => {}, () => true);
  const pauseMonthlyAndVerifyWeekly = async (monthlyRevision: string) => {
    await store.setSeries(ctx, {
      sessionId: monthlyId, expectedRevision: monthlyRevision, policy: { ...monthlyRule, enabled: false },
    });
    const rows = f.ds.all(SessionReminderPolicy);
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.reminderTemplateKey === 'reminder.monthly')?.enabled).toBe(false);
    expect(rows.find(row => row.reminderTemplateKey === 'reminder.weekly')).toMatchObject({
      enabled: true, offsetsMinutes: [60],
    });
    await expect(store.getSeries(ctx, { sessionId: weeklyId })).resolves.toMatchObject({
      policy: { enabled: true, offsetsMinutes: [60], reminderTemplate: weeklyRule.reminderTemplate },
    });
  };
  return { f, store, pauseMonthlyAndVerifyWeekly };
}

it('keeps separate reminder rules for two Zoom series with the same title and connection', async () => {
  const { store, pauseMonthlyAndVerifyWeekly } = seed(connectionId);
  const monthly = await store.setSeries(ctx, {
    sessionId: monthlyId, expectedRevision: null, policy: monthlyRule,
  });
  await expect(store.setSeries(ctx, {
    sessionId: weeklyId, expectedRevision: null, policy: weeklyRule,
  })).resolves.toHaveProperty('revision');
  await pauseMonthlyAndVerifyWeekly(monthly.revision);
});

it('control: different Zoom connections can save different rules and pause one', async () => {
  const { store, pauseMonthlyAndVerifyWeekly } = seed(separateConnectionId);
  const monthly = await store.setSeries(ctx, {
    sessionId: monthlyId, expectedRevision: null, policy: monthlyRule,
  });
  await store.setSeries(ctx, {
    sessionId: weeklyId, expectedRevision: null, policy: weeklyRule,
  });
  await pauseMonthlyAndVerifyWeekly(monthly.revision);
});

it('characterization: an occurrence reservation fences a policy write across its whole connection', async () => {
  const { f, store } = seed(connectionId);
  let release!: () => void;
  let entered!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const acquired = new Promise<void>(resolve => { entered = resolve; });
  const reserved = f.coordinator.runSchedule([
    sessionSchedulePath(ctx, connectionId, monthlyId, 'https://test.example/monthly-occurrence'),
  ], async () => {
    entered();
    await hold;
  });
  await acquired;
  let completed = false;
  const saved = store.setConnection(ctx, {
    connectionId, expectedRevision: null, policy: weeklyRule,
  }).then(() => { completed = true; });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(completed).toBe(false);
  } finally {
    release();
    await Promise.all([reserved, saved]);
  }
  expect(completed).toBe(true);
});

it('does not inherit a legacy connection rule into a new series', async () => {
  const { store } = seed(connectionId);
  await store.setConnection(ctx, { connectionId, expectedRevision: null, policy: monthlyRule });
  await expect(store.getSeries(ctx, { sessionId: monthlyId })).resolves.toEqual({ policy: null });
  await expect(store.getSeries(ctx, { sessionId: weeklyId })).resolves.toEqual({ policy: null });
  await expect(store.getConnection(ctx, { connectionId })).resolves.toMatchObject({
    policy: { enabled: true, reminderTemplate: monthlyRule.reminderTemplate },
  });
});

it('allows the weekly policy to save while a monthly occurrence is reserved', async () => {
  const { f, store } = seed(connectionId);
  let release!: () => void;
  let entered!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const acquired = new Promise<void>(resolve => { entered = resolve; });
  const reserved = f.coordinator.runSchedule([
    sessionSchedulePath(ctx, connectionId, monthlyId, 'https://test.example/monthly-occurrence'),
  ], async () => {
    entered();
    await hold;
  });
  await acquired;
  let completed = false;
  const saved = store.setSeries(ctx, {
    sessionId: weeklyId, expectedRevision: null, policy: weeklyRule,
  }).then(() => { completed = true; });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(completed).toBe(true);
  } finally {
    release();
    await Promise.all([reserved, saved]);
  }
});
