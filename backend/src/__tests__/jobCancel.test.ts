/**
 * jobCancel.test.ts
 *
 * Issue #81: an off-chain job that was created but never funded can be
 * withdrawn by its client, and a cancelled job must stop appearing in the open
 * listing.
 *
 * Issue #443: the status flip, pending-proposal rejection and applicant
 * notification rows commit in one Serializable transaction, assigned/funded
 * jobs are refused with 409, and opted-in applicants receive an email.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { Keypair } from "@stellar/stellar-sdk";
import { SignJWT } from "jose";
import type { EmailMessage, EmailProvider } from "../lib/notifications";

const CLIENT = Keypair.random().publicKey();
const STRANGER = Keypair.random().publicKey();

const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  job: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  user: {
    findUnique: vi.fn(),
  },
  proposal: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  notification: {
    upsert: vi.fn(),
  },
}));

vi.mock("../db", () => ({ prisma: db }));

class TestEmailProvider implements EmailProvider {
  public sent: EmailMessage[] = [];
  async sendEmail(message: EmailMessage): Promise<void> {
    this.sent.push(message);
  }
}

let emailProvider: TestEmailProvider;
let baseUrl: string;
let server: Server;

beforeAll(async () => {
  const { jobsRouter } = await import("../routes/jobs");
  const { errorHandler } = await import("../middleware/errorHandler");

  const app = express();
  app.use(express.json());
  app.use("/api/jobs", jobsRouter);
  app.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port assigned");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

beforeEach(async () => {
  emailProvider = new TestEmailProvider();
  const { setEmailProvider } = await import("../lib/notifications");
  setEmailProvider(emailProvider);

  db.$transaction.mockReset();
  db.$transaction.mockImplementation((fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  db.job.findUnique.mockReset();
  db.job.update.mockReset();
  db.user.findUnique.mockReset();
  db.proposal.findMany.mockReset();
  db.proposal.findMany.mockResolvedValue([]);
  db.proposal.updateMany.mockReset();
  db.notification.upsert.mockReset();
  db.notification.upsert.mockResolvedValue({});
  // `requireAuth` loads the caller's current session before the handler runs.
  db.user.findUnique.mockImplementation(
    ({ where, select }: { where: { stellarAddress: string }; select?: { sessions?: unknown } }) =>
      Promise.resolve(
        select?.sessions
          ? { id: `auth_${where.stellarAddress}`, sessions: [{ tokenVersion: 0 }] }
          : { id: `user_${where.stellarAddress}`, stellarAddress: where.stellarAddress },
      ),
  );
});

async function tokenFor(address: string): Promise<string> {
  return new SignJWT({ sub: address })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));
}

type CancelBody = { status?: string; error: { message?: string } };

async function cancel(jobId: string, address: string = CLIENT) {
  const res = await fetch(`${baseUrl}/api/jobs/${jobId}/cancel`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await tokenFor(address)}` },
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : {}) as CancelBody,
  };
}

/** A job the given client owns, defaulting to a cancellable unfunded CREATED row. */
function job(overrides: Record<string, unknown> = {}) {
  return {
    id: "job_1",
    title: "Build a payment widget",
    clientId: "client_user_id",
    client: { stellarAddress: CLIENT },
    status: "CREATED",
    escrowId: null,
    freelancerId: null,
    ...overrides,
  };
}

describe("POST /api/jobs/:id/cancel", () => {
  it("requires a token", async () => {
    const res = await fetch(`${baseUrl}/api/jobs/job_1/cancel`, { method: "POST" });

    expect(res.status).toBe(401);
    expect(db.job.findUnique).not.toHaveBeenCalled();
  });

  it("404s a job that does not exist", async () => {
    db.job.findUnique.mockResolvedValue(null);

    const res = await cancel("job_missing");

    expect(res.status).toBe(404);
    expect(res.body.error.message).toBe("Job not found");
    expect(db.job.update).not.toHaveBeenCalled();
  });

  it("403s a caller who is not the client", async () => {
    db.job.findUnique.mockResolvedValue(job());

    const res = await cancel("job_1", STRANGER);

    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe("Only the client can cancel this job");
    expect(db.job.update).not.toHaveBeenCalled();
  });

  it("refuses to cancel a funded or non-CREATED job", async () => {
    db.job.findUnique.mockResolvedValue(job({ status: "ACTIVE", escrowId: 42n }));

    const res = await cancel("job_1");

    // 409: the request is well-formed but the job is in the wrong state.
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/unfunded CREATED job/);
    expect(db.job.update).not.toHaveBeenCalled();
    expect(db.proposal.updateMany).not.toHaveBeenCalled();
    expect(db.notification.upsert).not.toHaveBeenCalled();
  });

  it("refuses a CREATED job that already has an escrow id", async () => {
    // Status can lag the chain; the escrow id is the authoritative signal that
    // funds exist.
    db.job.findUnique.mockResolvedValue(job({ escrowId: 7n }));

    const res = await cancel("job_1");

    expect(res.status).toBe(409);
    expect(db.job.update).not.toHaveBeenCalled();
    expect(db.proposal.updateMany).not.toHaveBeenCalled();
  });

  it("refuses to cancel a job that already has an assigned freelancer", async () => {
    db.job.findUnique.mockResolvedValue(job({ freelancerId: "freelancer_1" }));

    const res = await cancel("job_1");

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/unfunded CREATED job/);
    expect(db.job.update).not.toHaveBeenCalled();
    expect(db.proposal.updateMany).not.toHaveBeenCalled();
    expect(db.notification.upsert).not.toHaveBeenCalled();
  });

  it("cancels an unfunded CREATED job and rejects pending proposals in one Serializable transaction", async () => {
    const applicant = {
      id: "freelancer_1",
      stellarAddress: "GFREELANCER1",
      displayName: "Ada",
      email: "ada@example.com",
      notifyOnCancellation: true,
    };
    db.job.findUnique.mockResolvedValue(job());
    db.job.update.mockResolvedValue(job({ status: "CANCELLED" }));
    db.proposal.findMany.mockResolvedValue([
      { id: "prop_1", freelancerId: applicant.id, freelancer: applicant },
    ]);
    db.proposal.updateMany.mockResolvedValue({ count: 1 });

    const res = await cancel("job_1");

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("CANCELLED");
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    });
    expect(db.job.update).toHaveBeenCalledWith({
      where: { id: "job_1" },
      data: { status: "CANCELLED" },
    });
    expect(db.proposal.findMany).toHaveBeenCalledWith({
      where: { jobId: "job_1", status: "PENDING" },
      include: { freelancer: true },
    });
    expect(db.proposal.updateMany).toHaveBeenCalledWith({
      where: { jobId: "job_1", status: "PENDING" },
      data: { status: "REJECTED" },
    });

    // Persistent notification record is written for the rejected applicant.
    expect(db.notification.upsert).toHaveBeenCalledTimes(1);
    expect(db.notification.upsert).toHaveBeenCalledWith({
      where: { dedupeKey: "job-cancelled:job_1:freelancer_1" },
      create: expect.objectContaining({
        userId: "freelancer_1",
        jobId: "job_1",
        type: "JOB_CANCELLED",
        dedupeKey: "job-cancelled:job_1:freelancer_1",
      }),
      update: {},
    });

    // Opted-in applicant also receives the cancellation email.
    expect(emailProvider.sent).toHaveLength(1);
    expect(emailProvider.sent[0].to).toBe("ada@example.com");
    expect(emailProvider.sent[0].subject).toContain("Job Cancelled");
    expect(emailProvider.sent[0].text).toContain("Your pending proposal was withdrawn");
  });

  it("notifies every pending applicant and skips email for those not opted in", async () => {
    const optedIn = {
      id: "freelancer_1",
      stellarAddress: "GFREELANCER1",
      email: "optedin@example.com",
      notifyOnCancellation: true,
    };
    const optedOut = {
      id: "freelancer_2",
      stellarAddress: "GFREELANCER2",
      email: "optedout@example.com",
      notifyOnCancellation: false,
    };
    db.job.findUnique.mockResolvedValue(job());
    db.job.update.mockResolvedValue(job({ status: "CANCELLED" }));
    db.proposal.findMany.mockResolvedValue([
      { id: "prop_1", freelancerId: optedIn.id, freelancer: optedIn },
      { id: "prop_2", freelancerId: optedOut.id, freelancer: optedOut },
    ]);
    db.proposal.updateMany.mockResolvedValue({ count: 2 });

    const res = await cancel("job_1");

    expect(res.status).toBe(200);
    expect(db.notification.upsert).toHaveBeenCalledTimes(2);
    expect(emailProvider.sent).toHaveLength(1);
    expect(emailProvider.sent[0].to).toBe("optedin@example.com");
  });

  it("retries on a serialization conflict and still commits once", async () => {
    db.job.findUnique.mockResolvedValue(job());
    db.job.update.mockResolvedValue(job({ status: "CANCELLED" }));
    db.proposal.updateMany.mockResolvedValue({ count: 0 });

    let attempts = 0;
    db.$transaction.mockImplementation((fn: (tx: typeof db) => Promise<unknown>) => {
      attempts++;
      if (attempts === 1) {
        return Promise.reject(
          Object.assign(new Error("could not serialize access due to read/write dependencies"), {
            code: "P2034",
          }),
        );
      }
      return fn(db);
    });

    const res = await cancel("job_1");

    expect(res.status).toBe(200);
    expect(attempts).toBe(2);
    expect(db.job.update).toHaveBeenCalledTimes(1);
  });

  it("propagates a proposal-rejection failure so the transaction aborts without notifications", async () => {
    db.job.findUnique.mockResolvedValue(job());
    db.job.update.mockResolvedValue(job({ status: "CANCELLED" }));
    db.proposal.findMany.mockResolvedValue([
      {
        id: "prop_1",
        freelancer: {
          id: "freelancer_1",
          stellarAddress: "GFREELANCER1",
          email: "ada@example.com",
          notifyOnCancellation: true,
        },
      },
    ]);
    db.proposal.updateMany.mockRejectedValue(new Error("db down"));

    const res = await cancel("job_1");

    expect(res.status).toBe(500);
    expect(db.notification.upsert).not.toHaveBeenCalled();
    expect(emailProvider.sent).toHaveLength(0);
  });

  it("is idempotent: cancelling an already-cancelled job returns it unchanged", async () => {
    const cancelled = job({ status: "CANCELLED" });
    db.job.findUnique.mockResolvedValue(cancelled);

    const res = await cancel("job_1");

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("CANCELLED");
    // A retried request must not write again or re-reject proposals.
    expect(db.job.update).not.toHaveBeenCalled();
    expect(db.proposal.updateMany).not.toHaveBeenCalled();
    expect(db.notification.upsert).not.toHaveBeenCalled();
  });
});
