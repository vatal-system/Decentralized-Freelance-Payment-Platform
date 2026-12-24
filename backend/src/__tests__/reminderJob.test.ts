/**
 * reminderJob.test.ts
 *
 * Issue #458: the scheduled reminder sweep records one notification per
 * milestone, kind and recipient, and emails only users with a verified address
 * who opted in. The database and the mailer are fakes.
 */

import { describe, expect, it, vi } from "vitest";
import {
  canEmailReminder,
  reminderDedupeKey,
  runReminderSweep,
  startReminderJob,
  type ReminderDb,
  type ReminderRecipient,
  type ReminderSweepJob,
} from "../lib/reminderJob";
import type { EmailProvider } from "../lib/notifications";

const NOW = new Date("2026-12-18T12:00:00.000Z");
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);

function user(id: string, overrides: Partial<ReminderRecipient> = {}): ReminderRecipient {
  return {
    id,
    stellarAddress: `G${id.toUpperCase()}`,
    email: `${id}@example.com`,
    emailVerifiedAt: new Date("2026-12-01T00:00:00.000Z"),
    notifyOnReminder: true,
    ...overrides,
  };
}

function job(
  deadlines: Array<Date | null>,
  client: ReminderRecipient | null,
  freelancer: ReminderRecipient | null,
): ReminderSweepJob {
  return {
    id: "job-1",
    title: "Landing page",
    escrowId: 7,
    client,
    freelancer,
    milestones: deadlines.map((deadline, index) => ({
      index,
      description: null,
      amount: "10",
      status: "PENDING",
      deadline,
    })),
  };
}

/** A store that enforces the unique `dedupeKey`, like the database does. */
function fakeDb(jobs: ReminderSweepJob[]) {
  const keys = new Set<string>();
  const created: Array<{ userId: string; title: string; type: string; dedupeKey: string }> = [];
  const db: ReminderDb = {
    job: {
      findMany: vi.fn(async (args: { cursor?: { id: string } }) => (args.cursor ? [] : jobs)),
    },
    notification: {
      create: vi.fn(async ({ data }: { data: (typeof created)[number] }) => {
        if (keys.has(data.dedupeKey)) throw Object.assign(new Error("unique"), { code: "P2002" });
        keys.add(data.dedupeKey);
        created.push(data);
        return data;
      }),
    },
  };
  return { db, created };
}

function fakeMailer() {
  const sent: Array<{ to: string; subject: string }> = [];
  const provider: EmailProvider = {
    sendEmail: vi.fn(async (message: { to: string; subject: string }) => {
      sent.push(message);
    }),
  };
  return { provider, sent };
}

const quiet = () => undefined;

describe("runReminderSweep", () => {
  it("records a due-soon and an overdue reminder for each party", async () => {
    const { db, created } = fakeDb([
      job([hours(10), hours(-5)], user("c"), user("f")),
    ]);
    const { provider } = fakeMailer();

    const result = await runReminderSweep({ db, horizonHours: 48, now: NOW, email: provider });

    expect(result).toMatchObject({ created: 4, deduplicated: 0, failed: 0 });
    expect(created.map((n) => `${n.userId}:${n.title}`).sort()).toEqual([
      "c:Milestone due soon",
      "c:Milestone overdue",
      "f:Milestone due soon",
      "f:Milestone overdue",
    ]);
    expect(created.every((n) => n.type === "MILESTONE_REMINDER")).toBe(true);
  });

  it("sends at most one reminder per window when the sweep runs again", async () => {
    const { db, created } = fakeDb([job([hours(10)], user("c"), user("f"))]);
    const { provider, sent } = fakeMailer();

    await runReminderSweep({ db, horizonHours: 48, now: NOW, email: provider });
    const second = await runReminderSweep({
      db,
      horizonHours: 48,
      now: hours(1),
      email: provider,
    });

    expect(second).toMatchObject({ created: 0, deduplicated: 2, emailed: 0 });
    expect(created).toHaveLength(2);
    expect(sent).toHaveLength(2);
  });

  it("reminds again when the deadline moves", () => {
    const reminder = (deadline: Date) => ({
      jobId: "job-1",
      title: "Landing page",
      escrowId: null,
      milestoneIndex: 0,
      description: null,
      amount: "10",
      deadline: deadline.toISOString(),
      kind: "due-soon" as const,
      role: "client" as const,
    });

    expect(reminderDedupeKey(reminder(hours(10)), "c")).toBe(
      reminderDedupeKey(reminder(hours(10)), "c"),
    );
    expect(reminderDedupeKey(reminder(hours(10)), "c")).not.toBe(
      reminderDedupeKey(reminder(hours(20)), "c"),
    );
    expect(reminderDedupeKey(reminder(hours(10)), "c")).not.toBe(
      reminderDedupeKey(reminder(hours(10)), "f"),
    );
  });

  it("emails only users with a verified address and the opt-in", async () => {
    const { db, created } = fakeDb([
      job(
        [hours(10)],
        user("c", { emailVerifiedAt: null }),
        user("f", { notifyOnReminder: false }),
      ),
      { ...job([hours(10)], user("v"), null), id: "job-2" },
    ]);
    const { provider, sent } = fakeMailer();

    const result = await runReminderSweep({ db, horizonHours: 48, now: NOW, email: provider });

    // Everyone gets the in-app notification; only the verified opt-in user is mailed.
    expect(created.map((n) => n.userId).sort()).toEqual(["c", "f", "v"]);
    expect(sent.map((m) => m.to)).toEqual(["v@example.com"]);
    expect(result.emailed).toBe(1);
  });

  it("keeps the notification when the email fails", async () => {
    const { db, created } = fakeDb([job([hours(10)], user("c"), null)]);
    const provider: EmailProvider = {
      sendEmail: vi.fn(async () => {
        throw new Error("smtp down");
      }),
    };

    const result = await runReminderSweep({
      db,
      horizonHours: 48,
      now: NOW,
      email: provider,
      errorLog: quiet,
    });

    expect(created).toHaveLength(1);
    expect(result).toMatchObject({ created: 1, emailed: 0, emailFailed: 1 });
  });

  it("queries open jobs with a milestone deadline inside the horizon", async () => {
    const { db } = fakeDb([]);

    await runReminderSweep({ db, horizonHours: 48, now: NOW, email: fakeMailer().provider });

    const args = (db.job.findMany as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(args.where.status).toEqual({ in: ["CREATED", "FUNDED", "ACTIVE"] });
    expect(args.where.milestones.some.deadline).toEqual({ not: null, lte: hours(48) });
    expect(args.where.milestones.some.status).toBe("PENDING");
  });

  it("pages through the jobs by cursor", async () => {
    const jobs = [
      { ...job([hours(10)], user("c"), null), id: "job-a" },
      { ...job([hours(10)], user("d"), null), id: "job-b" },
    ];
    const findMany = vi.fn(async (args: { cursor?: { id: string } }) => {
      if (!args.cursor) return [jobs[0]];
      return args.cursor.id === "job-a" ? [jobs[1]] : [];
    });
    const { db, created } = fakeDb([]);
    db.job.findMany = findMany;

    await runReminderSweep({ db, horizonHours: 48, now: NOW, batchSize: 1, email: fakeMailer().provider });

    expect(created.map((n) => n.userId).sort()).toEqual(["c", "d"]);
    expect(findMany.mock.calls[1][0]).toMatchObject({ cursor: { id: "job-a" }, skip: 1 });
  });
});

describe("canEmailReminder", () => {
  it("needs an address, its verification and the opt-in", () => {
    expect(canEmailReminder(user("a"))).toBe(true);
    expect(canEmailReminder(user("a", { email: null }))).toBe(false);
    expect(canEmailReminder(user("a", { emailVerifiedAt: null }))).toBe(false);
    expect(canEmailReminder(user("a", { notifyOnReminder: false }))).toBe(false);
  });
});

describe("startReminderJob", () => {
  it("does not schedule anything when the interval is 0", async () => {
    const { db } = fakeDb([]);

    const worker = startReminderJob({
      db,
      horizonHours: 48,
      intervalMs: 0,
      email: fakeMailer().provider,
    });

    expect(db.job.findMany).not.toHaveBeenCalled();
    await worker.runOnce();
    expect(db.job.findMany).toHaveBeenCalledTimes(1);
    worker.stop();
  });

  it("reports a failed run instead of throwing", async () => {
    const { db } = fakeDb([]);
    db.job.findMany = vi.fn(async () => {
      throw new Error("db down");
    });
    const errorLog = vi.fn();

    const worker = startReminderJob({ db, horizonHours: 48, errorLog });

    await expect(worker.runOnce()).resolves.toBeNull();
    expect(errorLog).toHaveBeenCalled();
  });
});
