/**
 * reminderJob.ts
 *
 * Scheduled delivery of milestone reminders (issue #458). `reminders.ts` works
 * out which milestones are due soon or overdue; this sweep runs that on a timer
 * and tells the two parties.
 *
 * Each reminder becomes a `Notification` row, and an email as well when the
 * recipient has a verified address and has opted in (`notifyOnReminder`). The
 * row carries a `dedupeKey` per (kind, milestone, deadline, recipient), so a
 * milestone gets one due-soon and one overdue reminder per person, however
 * often the sweep runs or how many replicas run it. The email is only sent for
 * a row this sweep created, so a lost race never mails twice.
 *
 * Moving a deadline changes the key, so the new date is reminded about again.
 */

import { buildMilestoneReminders, type MilestoneReminderView, type ReminderJob } from "./reminders";
import { getEmailProvider, maskAddresses, type EmailProvider } from "./notifications";
import { recordMilestoneReminder } from "./metrics";

/** A job party as the sweep needs it. */
export interface ReminderRecipient {
  id: string;
  stellarAddress: string;
  email: string | null;
  emailVerifiedAt: Date | null;
  notifyOnReminder: boolean;
}

export interface ReminderSweepJob extends ReminderJob {
  client: ReminderRecipient | null;
  freelancer: ReminderRecipient | null;
}

/** The slice of Prisma the sweep uses; `prisma` satisfies it. */
export interface ReminderDb {
  job: {
    findMany(args: {
      where: unknown;
      include: unknown;
      orderBy: { id: "asc" };
      take: number;
      cursor?: { id: string };
      skip?: number;
    }): Promise<ReminderSweepJob[]>;
  };
  notification: {
    create(args: {
      data: {
        userId: string;
        jobId: string;
        type: "MILESTONE_REMINDER";
        title: string;
        message: string;
        dedupeKey: string;
      };
    }): Promise<unknown>;
  };
}

export interface ReminderSweepResult {
  created: number;
  deduplicated: number;
  emailed: number;
  emailFailed: number;
  failed: number;
}

export interface ReminderSweepOptions {
  db: ReminderDb;
  /** How far ahead a deadline counts as "due soon". */
  horizonHours: number;
  now?: Date;
  batchSize?: number;
  email?: EmailProvider;
  errorLog?: (message: string, error?: unknown) => void;
}

export const REMINDER_BATCH_SIZE = 100;

/** Jobs whose milestones can still be late; terminal jobs have nothing left to act on. */
const OPEN_JOB_STATUSES = ["CREATED", "FUNDED", "ACTIVE"];

/** One key per kind, milestone, deadline and recipient. */
export function reminderDedupeKey(reminder: MilestoneReminderView, userId: string): string {
  const deadline = new Date(reminder.deadline).getTime();
  return `milestone-reminder:${reminder.kind}:${reminder.jobId}:${reminder.milestoneIndex}:${deadline}:${userId}`;
}

/** Email needs a verified address and the reminder opt-in; in-app never does. */
export function canEmailReminder(user: ReminderRecipient): boolean {
  return Boolean(user.email && user.emailVerifiedAt && user.notifyOnReminder);
}

function describeReminder(reminder: MilestoneReminderView): { title: string; message: string } {
  const jobTitle = maskAddresses(reminder.title);
  const label = `Milestone #${reminder.milestoneIndex + 1} of "${jobTitle}"`;
  if (reminder.kind === "overdue") {
    return {
      title: "Milestone overdue",
      message: `${label} was due on ${reminder.deadline} and is still open.`,
    };
  }
  return {
    title: "Milestone due soon",
    message: `${label} is due on ${reminder.deadline}.`,
  };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2002";
}

/** One pass over the open jobs with a deadline inside the horizon, or already past. */
export async function runReminderSweep(options: ReminderSweepOptions): Promise<ReminderSweepResult> {
  const {
    db,
    horizonHours,
    now = new Date(),
    batchSize = REMINDER_BATCH_SIZE,
    errorLog = (message: string, error?: unknown) => console.error(message, error),
  } = options;
  const provider = options.email ?? getEmailProvider();
  const result: ReminderSweepResult = {
    created: 0,
    deduplicated: 0,
    emailed: 0,
    emailFailed: 0,
    failed: 0,
  };

  const horizonEnd = new Date(now.getTime() + horizonHours * 3_600_000);
  const milestoneFilter = { status: "PENDING", deadline: { not: null, lte: horizonEnd } };
  const recipientSelect = {
    select: {
      id: true,
      stellarAddress: true,
      email: true,
      emailVerifiedAt: true,
      notifyOnReminder: true,
    },
  };

  let cursor: string | undefined;
  for (;;) {
    const jobs = await db.job.findMany({
      where: {
        status: { in: OPEN_JOB_STATUSES },
        archivedAt: null,
        milestones: { some: milestoneFilter },
      },
      include: {
        milestones: { where: milestoneFilter, orderBy: { index: "asc" } },
        client: recipientSelect,
        freelancer: recipientSelect,
      },
      orderBy: { id: "asc" },
      take: batchSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (jobs.length === 0) break;

    for (const job of jobs) {
      for (const party of [job.client, job.freelancer]) {
        if (!party) continue;
        for (const reminder of buildMilestoneReminders([job], party.stellarAddress, now, horizonHours)) {
          const { title, message } = describeReminder(reminder);
          try {
            await db.notification.create({
              data: {
                userId: party.id,
                jobId: reminder.jobId,
                type: "MILESTONE_REMINDER",
                title,
                message,
                dedupeKey: reminderDedupeKey(reminder, party.id),
              },
            });
          } catch (err) {
            if (isUniqueViolation(err)) {
              result.deduplicated += 1;
            } else {
              result.failed += 1;
              errorLog(`[reminders] could not record a reminder for job ${reminder.jobId}`, err);
            }
            continue;
          }
          result.created += 1;

          if (!canEmailReminder(party)) continue;
          try {
            await provider.sendEmail({
              to: party.email!,
              subject: `[Notification] ${title}: ${maskAddresses(reminder.title)}`,
              text: ["Hello,", "", message, "", "Please visit the platform to review the job."].join("\n"),
            });
            result.emailed += 1;
          } catch (err) {
            result.emailFailed += 1;
            errorLog(`[reminders] could not email a reminder for job ${reminder.jobId}`, err);
          }
        }
      }
    }

    if (jobs.length < batchSize) break;
    cursor = jobs[jobs.length - 1].id;
  }

  recordMilestoneReminder("created", result.created);
  recordMilestoneReminder("deduplicated", result.deduplicated);
  recordMilestoneReminder("emailed", result.emailed);
  recordMilestoneReminder("email_failed", result.emailFailed);
  recordMilestoneReminder("failed", result.failed);
  return result;
}

export interface ReminderJobOptions extends Omit<ReminderSweepOptions, "now"> {
  /** Sweep interval in ms. `0` (or less) disables the worker. */
  intervalMs?: number;
  log?: (message: string) => void;
}

export interface ReminderWorker {
  runOnce: () => Promise<ReminderSweepResult | null>;
  stop: () => void;
}

/**
 * Start the periodic reminder worker. A run never overlaps the previous one and
 * failures are logged, not thrown. No leader election is needed: the dedupe key
 * makes a run on a second replica harmless.
 */
export function startReminderJob(options: ReminderJobOptions): ReminderWorker {
  const {
    intervalMs = 0,
    log = (message: string) => console.log(message),
    ...sweepOptions
  } = options;
  const errorLog = sweepOptions.errorLog ?? ((m: string, e?: unknown) => console.error(m, e));

  let running = false;
  const runOnce = async (): Promise<ReminderSweepResult | null> => {
    if (running) return null;
    running = true;
    try {
      const result = await runReminderSweep(sweepOptions);
      if (result.created > 0 || result.failed > 0 || result.emailFailed > 0) {
        log(
          `[reminders] created=${result.created} deduplicated=${result.deduplicated} ` +
            `emailed=${result.emailed} emailFailed=${result.emailFailed} failed=${result.failed}`,
        );
      }
      return result;
    } catch (err) {
      errorLog("[reminders] scheduled reminder run failed", err);
      return null;
    } finally {
      running = false;
    }
  };

  if (intervalMs <= 0) {
    return { runOnce, stop: () => undefined };
  }

  void runOnce();
  const timer = setInterval(() => void runOnce(), intervalMs);
  timer.unref?.();
  return { runOnce, stop: () => clearInterval(timer) };
}
