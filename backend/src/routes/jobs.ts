/**
 * jobs.ts
 *
 * GET  /api/jobs                   — list jobs (filterable by status, client, freelancer, tag)
 * GET  /api/jobs/tags              — the curated skill-tag list
 * GET  /api/jobs/by-escrow/:escrowId — lookup job by on-chain escrow ID (issue #173)
 * GET  /api/jobs/saved             — the caller's bookmarked jobs
 * POST /api/jobs/:id/save          — bookmark a job
 * DELETE /api/jobs/:id/save        — remove a bookmark
 * POST /api/jobs                   — create a job (off-chain record; escrow funded separately)
 * PATCH /api/jobs/:id              — client edits an unfunded, unassigned CREATED job
 * GET  /api/jobs/:id               — get single job with milestones
 * POST /api/jobs/:id/cancel        — client withdraws an unfunded CREATED job
 * PUT  /api/jobs/:id/assign        — client assigns a freelancer
 *
 * Route order matters: the literal paths (`/tags`, `/by-escrow`, `/saved`) are registered
 * before `/:id`, or they would be read as job ids.
 */

import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { config } from "../config";
import { prisma } from "../db";
import { withTransactionRetry } from "../lib/transactionRetry";
import type { DeliverableStatus } from "@prisma/client";
import { requireAuth, optionalAuth } from "../middleware/auth";
import { validate } from "../middleware/validate";
import { idempotency } from "../middleware/idempotency";
import { AppError } from "../middleware/errorHandler";
import {
  formatAmount,
  getAsset,
  sumAmounts,
  toBaseUnits,
  UnknownAssetError,
  type AssetInfo,
} from "../lib/assets";
import {
  createJobSchema,
  updateJobSchema,
  createProposalSchema,
  createDeliverableSchema,
  replaceDeliverableSchema,
  assignJobSchema,
  listJobsQuerySchema,
  savedJobsQuerySchema,
} from "../lib/schemas";
import {
  createMilestoneDeliverable,
  listMilestoneDeliverables,
  replaceMilestoneDeliverable,
  resolveMilestoneByJobIndex,
  type DeliverableInput,
  type ReplaceDeliverableInput,
} from "../lib/deliverables";
import { isSkillTag, SKILL_TAGS, SKILL_TAG_SLUGS } from "../lib/tags";
import { isListed, parseList } from "../lib/access";
import { sanitizedTextSchema } from "../lib/sanitizeSchema";
import {
  notifyProposalSubmitted,
  notifyJobAssigned,
  notifyJobCancelled,
  maskAddresses,
  type NotificationUser,
} from "../lib/notifications";
import { listMilestoneChangeRequests } from "../lib/milestoneLifecycle";
import { getArbitratorPanel } from "../lib/arbitratorPanel";
import { fromBlobUri, getBlobStorage } from "../lib/blobStorage";

export const jobsRouter = Router();

// GET /api/jobs
//
// The query string is parsed with `listJobsQuerySchema` before it reaches
// Prisma: an unknown `status` used to throw inside Prisma (a 500 rather than a
// 400), a non-numeric `page`/`limit` became `NaN` in `skip`/`take`, and `limit`
// was unbounded.
//
// The response is an envelope, `{ data, pagination }`, where `pagination` is
// `{ total, page, limit, totalPages, hasMore }`.
jobsRouter.get("/", async (req, res, next) => {
  try {
    const parsed = listJobsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError(400, parsed.error.issues.map((i) => i.message).join(", "));
    }
    const {
      status,
      client,
      freelancer,
      tag,
      q,
      sort,
      sortBy,
      sortOrder,
      page,
      limit,
      isVerified,
      asset,
      createdAfter,
      createdBefore,
    } = parsed.data;

    // A tag the taxonomy does not know is a caller mistake, not "no results" —
    // answering 400 with the accepted slugs keeps a typo from looking like an
    // empty marketplace.
    let tagFilter: string | undefined;
    if (tag !== undefined) {
      const value = String(tag);
      if (!isSkillTag(value)) {
        throw new AppError(400, `Unknown tag "${value}". Accepted tags: ${SKILL_TAG_SLUGS.join(", ")}`);
      }
      tagFilter = value;
    }

    // Date range filters (issue #265)
    const dateFilter: { gte?: Date; lte?: Date } = {};
    if (createdAfter) {
      const d = new Date(createdAfter);
      if (isNaN(d.getTime())) throw new AppError(400, "Invalid createdAfter date format");
      dateFilter.gte = d;
    }
    if (createdBefore) {
      const d = new Date(createdBefore);
      if (isNaN(d.getTime())) throw new AppError(400, "Invalid createdBefore date format");
      dateFilter.lte = d;
    }

    // Keyword search (issue #62): one case-insensitive substring match across
    // the two human-readable fields. Empty/whitespace `q` means "no filter".
    const searchFilter = q
      ? {
          OR: [
            { title: { contains: q, mode: "insensitive" as const } },
            { description: { contains: q, mode: "insensitive" as const } },
          ],
        }
      : {};

    // Sort order (issue #62, #265).
    let orderBy: Record<string, "asc" | "desc">;
    if (sortBy) {
      const order = sortOrder === "asc" ? ("asc" as const) : ("desc" as const);
      orderBy = { [sortBy]: order };
    } else if (sort === "oldest") {
      orderBy = { createdAt: "asc" };
    } else if (sort === "amount_desc") {
      orderBy = { totalAmount: "desc" };
    } else if (sort === "amount_asc") {
      orderBy = { totalAmount: "asc" };
    } else {
      orderBy = { createdAt: "desc" };
    }

    const where = {
      // Cancelled jobs are withdrawn, not open work: hide them from the
      // default listing (issue #81). They stay reachable by id, and an
      // explicit `?status=CANCELLED` still lists them for history/audit.
      // Soft-archived jobs stay readable by id but never appear in active listings (#553).
      archivedAt: null,
      ...(status ? { status } : { status: { not: "CANCELLED" as const } }),
      ...(asset ? { asset } : {}),
      ...(client ? { client: { stellarAddress: client } } : {}),
      ...(freelancer ? { freelancer: { stellarAddress: freelancer } } : {}),
      // Postgres array containment: a job matches when its tags include this one.
      ...(tagFilter ? { tags: { has: tagFilter } } : {}),
      ...(isVerified !== undefined ? { isVerified } : {}),
      ...(Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {}),
      ...searchFilter,
    };

    // The count uses the same `where` as the page, so `total` is the size of the
    // whole filtered result set — not of the page.
    const [jobs, total] = await Promise.all([
      prisma.job.findMany({
        where,
        include: {
          milestones: {
            orderBy: { index: "asc" },
            include: {
              releases: {
                select: { action: true, amountBaseUnits: true },
              },
            },
          },
          disputes: {
            select: {
              id: true,
              onChainId: true,
              status: true,
              clientShare: true,
              freelancerShare: true,
              clientShareBaseUnits: true,
              freelancerShareBaseUnits: true,
              priorReleasedBaseUnits: true,
            },
          },
          client: true,
          freelancer: true,
        },
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.job.count({ where }),
    ]);

    // Pagination envelope (issue: total/page metadata), so a client can render
    // page controls without probing out-of-range pages.
    res.json({
      data: jobs,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasMore: page * limit < total,
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/jobs/tags — the curated taxonomy, so a client can render the picker
// and the filter without duplicating the list (issue #70).
jobsRouter.get("/tags", (_req, res) => {
  res.json(SKILL_TAGS);
});

// GET /api/jobs/by-escrow/:escrowId — direct lookup by on-chain escrow ID.
//
// Frontend pages route by the on-chain escrowId, while most backend API routes
// require the off-chain job.id. This endpoint eliminates expensive multi-page
// scans when searching for a job by its escrow (issue #173).
jobsRouter.get("/by-escrow/:escrowId", async (req, res, next) => {
  try {
    const escrowIdStr = req.params.escrowId;
    
    // Parse the escrow ID as a BigInt. Allow both string and number formats.
    let escrowId: bigint;
    try {
      escrowId = BigInt(escrowIdStr);
    } catch {
      throw new AppError(400, "Invalid escrow ID format");
    }

    const job = await prisma.job.findUnique({
      where: { escrowId },
      include: { milestones: true, client: true, freelancer: true },
    });
    
    if (!job) throw new AppError(404, "Job not found");
    res.json(job);
  } catch (err) {
    next(err);
  }
});

// What a saved-job card needs from the client and freelancer. Never the whole
// user row, which carries the email and notification settings.
const SAVED_JOB_USER_SELECT = { id: true, stellarAddress: true, displayName: true } as const;

// GET /api/jobs/saved — the caller's bookmarks, most recently saved first.
//
// Returns job rows (not bookmark rows) so the client can render them with the
// same list component it uses for `GET /api/jobs` (issue #71). The page is
// capped like the job list, and the response is the same `{ data, pagination }`
// envelope (issue #459).
jobsRouter.get("/saved", requireAuth, async (req, res, next) => {
  try {
    const parsed = savedJobsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError(400, parsed.error.issues.map((i) => i.message).join(", "));
    }
    const { page, limit } = parsed.data;
    const where = { user: { stellarAddress: res.locals.stellarAddress } };

    const [saved, total] = await Promise.all([
      prisma.savedJob.findMany({
        where,
        // `id` breaks ties so rows saved in the same instant never repeat across pages.
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
        include: {
          job: {
            include: {
              milestones: true,
              client: { select: SAVED_JOB_USER_SELECT },
              freelancer: { select: SAVED_JOB_USER_SELECT },
            },
          },
        },
      }),
      prisma.savedJob.count({ where }),
    ]);

    res.json({
      data: saved.map((entry) => entry.job),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasMore: page * limit < total,
      },
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/jobs/:id/save
//
// Idempotent: `upsert` on the (user, job) key, so a double click leaves one
// bookmark rather than a 409 the UI has to interpret.
jobsRouter.post("/:id/save", requireAuth, async (req, res, next) => {
  try {
    const job = await prisma.job.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!job) throw new AppError(404, "Job not found");

    const user = await prisma.user.findUnique({
      where: { stellarAddress: res.locals.stellarAddress },
      select: { id: true },
    });
    if (!user) throw new AppError(404, "User not found — call /api/users/auth first");

    const saved = await prisma.savedJob.upsert({
      where: { userId_jobId: { userId: user.id, jobId: job.id } },
      create: { userId: user.id, jobId: job.id },
      update: {},
    });
    res.status(201).json(saved);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/jobs/:id/save — unsaving something that was never saved is a
// no-op, not an error, so the toggle always settles.
jobsRouter.delete("/:id/save", requireAuth, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { stellarAddress: res.locals.stellarAddress },
      select: { id: true },
    });
    if (!user) throw new AppError(404, "User not found — call /api/users/auth first");

    await prisma.savedJob.deleteMany({ where: { userId: user.id, jobId: req.params.id } });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// POST /api/jobs (idempotent, issue #267)
jobsRouter.post("/", requireAuth, idempotency(), validate(createJobSchema), async (req, res, next) => {
  try {
    const { title, description, milestones, expiresAt, asset, tags } = req.body as z.infer<
      typeof createJobSchema
    >;

    let assetInfo: AssetInfo;
    try {
      assetInfo = getAsset(asset);
    } catch (err) {
      if (err instanceof UnknownAssetError) throw new AppError(400, err.message);
      throw err;
    }
    if (!config[assetInfo.configKey]) {
      throw new AppError(
        400,
        `No contract configured for asset ${assetInfo.symbol} (${assetInfo.configKey} is empty). Configure the ${assetInfo.symbol} SAC contract or choose a configured asset.`,
      );
    }

    const client = await prisma.user.findUnique({
      where: { stellarAddress: res.locals.stellarAddress },
    });
    if (!client) throw new AppError(404, "User not found — call /api/users/auth first");

    // Sum in the asset's integer base units and format once. Adding whole-unit
    // decimals as JavaScript numbers carries float error into the DECIMAL(65,30)
    // column: two `0.1` milestones became `0.30000000000000004`, which is what
    // GET /api/jobs then returned and the dashboard displayed.
    const totalAmount = formatAmount(
      sumAmounts(milestones.map((m) => m.amount), assetInfo.decimals),
      assetInfo.decimals,
    );

    const job = await prisma.job.create({
      data: {
        title,
        description,
        asset: assetInfo.symbol,
        tags,
        totalAmount,
        clientId: client.id,
        expiresAt: expiresAt ? new Date(expiresAt) : undefined,
        milestones: {
          create: milestones.map((m, i) => ({
            index: i,
            // Store each amount at the asset's own precision so the milestones
            // and the total are consistent with the on-chain base units.
            amount: formatAmount(
              toBaseUnits(m.amount, assetInfo.decimals),
              assetInfo.decimals,
            ),
            description: m.description,
            deadline: m.deadline ? new Date(m.deadline) : undefined,
          })),
        },
      },
      include: { milestones: true },
    });

    res.status(201).json(job);
  } catch (err) {
    next(err);
  }
});

// PATCH /api/jobs/:id
//
// Metadata edit for a job that has not been funded or assigned. Milestones are
// not editable here; they go through the escrow update_milestones flow.
jobsRouter.patch("/:id", requireAuth, validate(updateJobSchema), async (req, res, next) => {
  try {
    const { title, description, tags, expiresAt } = req.body as z.infer<
      typeof updateJobSchema
    >;

    const updated = await withTransactionRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const job = await tx.job.findUnique({
            where: { id: req.params.id },
            include: { client: true },
          });
          if (!job) throw new AppError(404, "Job not found");

          if (job.client.stellarAddress !== res.locals.stellarAddress) {
            throw new AppError(403, "Only the client can edit this job");
          }

          if (
            job.status !== "CREATED" ||
            (job.escrowId !== null && job.escrowId !== undefined) ||
            Boolean(job.freelancerId)
          ) {
            throw new AppError(409, "Only an unfunded, unassigned CREATED job can be edited");
          }

          return tx.job.update({
            where: { id: job.id },
            data: {
              ...(title !== undefined && { title }),
              ...(description !== undefined && { description }),
              ...(tags !== undefined && { tags }),
              ...(expiresAt !== undefined && { expiresAt: new Date(expiresAt) }),
            },
            include: { milestones: true },
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );

    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// GET /api/jobs/:id
jobsRouter.get("/:id", optionalAuth, async (req, res, next) => {
  try {
    const job = await prisma.job.findUnique({
      where: { id: req.params.id },
      include: {
        milestones: {
          include: {
            deliverables: {
              include: {
                uploadedBy: true,
                replaces: { select: { id: true, version: true, fileName: true } },
                replacedBy: { select: { id: true, version: true, fileName: true, createdAt: true } },
              },
              orderBy: [{ version: "desc" }, { createdAt: "desc" }],
            },
            changeRequests: {
              orderBy: { createdAt: "desc" },
            },
          },
          orderBy: { index: "asc" },
        },
        client: true,
        freelancer: true,
        // PENDING rows are intents whose transaction was built but not confirmed;
        // they must not appear on a job either (#32).
        disputes: { where: { onChainId: { not: null } }, orderBy: { createdAt: "asc" } },
        ratings: { where: { status: "CONFIRMED" } },
        proposals: { include: { freelancer: true }, orderBy: { createdAt: "desc" } },
      },
    });
    if (!job) throw new AppError(404, "Job not found");

    // Restrict proposal details visibility (issue #309):
    // 1. Client can view all submitted proposals.
    // 2. Authenticated freelancer can view only their own proposal.
    // 3. Unauthenticated visitor or other third parties receive an empty list.
    const callerAddress = res.locals.stellarAddress;
    if (!callerAddress) {
      job.proposals = [];
    } else if (job.client?.stellarAddress !== callerAddress) {
      job.proposals = (job.proposals || []).filter(
        (p) => p.freelancer?.stellarAddress === callerAddress,
      );
    }

    res.json(job);
  } catch (err) {
    next(err);
  }
});

// POST /api/jobs/:id/cancel — withdraw an unfunded job (issue #81, #443).
//
// Only the client may cancel, and only while the job is still CREATED with no
// on-chain escrow and no assigned freelancer: once funds exist the refund/resolve
// paths own the job, and an assigned freelancer has work to wind down. The job
// status change, pending proposal rejection and applicant notifications commit in
// one Serializable transaction so a concurrent proposal or assignment cannot race
// into a PENDING proposal on a cancelled job. A repeat call is a no-op that returns
// the already-cancelled row, so a retried request settles instead of erroring.
jobsRouter.post("/:id/cancel", requireAuth, async (req, res, next) => {
  try {
    const outcome = await withTransactionRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const job = await tx.job.findUnique({
            where: { id: req.params.id },
            include: { client: true },
          });
          if (!job) throw new AppError(404, "Job not found");

          if (job.client.stellarAddress !== res.locals.stellarAddress) {
            throw new AppError(403, "Only the client can cancel this job");
          }

          // Already withdrawn: return the row rather than a conflict, so a retry
          // after a dropped response does not look like a failure.
          if (job.status === "CANCELLED") {
            return { cancelled: job, applicants: [] as NotificationUser[], client: job.client };
          }

          if (
            job.status !== "CREATED" ||
            (job.escrowId !== null && job.escrowId !== undefined) ||
            Boolean(job.freelancerId)
          ) {
            throw new AppError(409, "Only an unfunded CREATED job can be cancelled");
          }

          const cancelled = await tx.job.update({
            where: { id: job.id },
            data: { status: "CANCELLED" },
          });

          // The job is gone from the marketplace, so pending applications have
          // nothing left to compete for. They are rejected and notified in the
          // same transaction as the status change.
          const pending = await tx.proposal.findMany({
            where: { jobId: job.id, status: "PENDING" },
            include: { freelancer: true },
          });

          await tx.proposal.updateMany({
            where: { jobId: job.id, status: "PENDING" },
            data: { status: "REJECTED" },
          });

          const maskedTitle = maskAddresses(job.title);
          const applicants: NotificationUser[] = [];
          for (const proposal of pending) {
            const applicant = proposal.freelancer;
            if (!applicant) continue;
            applicants.push(applicant);
            await tx.notification.upsert({
              where: { dedupeKey: `job-cancelled:${job.id}:${applicant.id}` },
              create: {
                userId: applicant.id,
                jobId: job.id,
                type: "JOB_CANCELLED",
                title: "Job cancelled",
                message: `The client cancelled the job "${maskedTitle}". Your pending proposal was withdrawn.`,
                dedupeKey: `job-cancelled:${job.id}:${applicant.id}`,
              },
              update: {},
            });
          }

          return { cancelled, applicants, client: job.client };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );

    // Email is best-effort and runs after commit so a provider failure can never
    // roll back or delay the cancellation itself.
    if (outcome.applicants.length > 0) {
      void notifyJobCancelled(
        { id: req.params.id, title: outcome.cancelled.title, client: outcome.client },
        outcome.applicants,
      );
    }

    res.json(outcome.cancelled);
  } catch (err) {
    next(err);
  }
});

// POST /api/jobs/:id/proposals (idempotent, issue #267, #443)
jobsRouter.post("/:id/proposals", requireAuth, idempotency(), validate(createProposalSchema), async (req, res, next) => {
  try {
    const { coverLetter, proposedRate } = req.body as {
      coverLetter?: string;
      proposedRate?: string | number;
    };

    try {
      // Job status is re-read inside a Serializable transaction: a concurrent
      // cancellation updates the same Job row, so one of the two transactions
      // aborts and is retried, and a cancelled job can never gain a PENDING
      // proposal with a lost reject update.
      const created = await withTransactionRetry(() =>
        prisma.$transaction(
          async (tx) => {
            const job = await tx.job.findUnique({
              where: { id: req.params.id },
              include: { client: true },
            });
            if (!job) throw new AppError(404, "Job not found");

            if (job.client.stellarAddress === res.locals.stellarAddress) {
              throw new AppError(400, "Client cannot apply to their own job");
            }

            if (job.freelancerId || job.status !== "CREATED") {
              throw new AppError(400, "Job is not open for proposals");
            }

            const freelancer = await tx.user.upsert({
              where: { stellarAddress: res.locals.stellarAddress },
              create: { stellarAddress: res.locals.stellarAddress },
              update: {},
            });

            const proposal = await tx.proposal.create({
              data: {
                jobId: job.id,
                freelancerId: freelancer.id,
                coverLetter,
                proposedRate: proposedRate !== undefined ? String(proposedRate) : undefined,
              },
              include: { freelancer: true },
            });

            return { job, freelancer, proposal };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      );

      void notifyProposalSubmitted(
        { id: created.job.id, title: created.job.title, client: created.job.client },
        created.proposal,
        created.freelancer,
      );

      res.status(201).json(created.proposal);
    } catch (e: unknown) {
      if ((e as { code?: string })?.code === "P2002") {
        throw new AppError(409, "You have already applied for this job");
      }
      throw e;
    }
  } catch (err) {
    next(err);
  }
});

// GET /api/jobs/:id/proposals
//
// Bids, rates and cover letters are private to the people involved, so this is
// authenticated and follows the same visibility rule as the proposals embedded
// in GET /api/jobs/:id (issue #309): the job's client sees every proposal, a
// freelancer who applied sees only their own, and anyone else is refused.
jobsRouter.get("/:id/proposals", requireAuth, async (req, res, next) => {
  try {
    const job = await prisma.job.findUnique({
      where: { id: req.params.id },
      include: { client: true },
    });
    if (!job) throw new AppError(404, "Job not found");

    const callerAddress = res.locals.stellarAddress;
    const isClient = job.client?.stellarAddress === callerAddress;

    const proposals = await prisma.proposal.findMany({
      where: {
        jobId: job.id,
        ...(isClient ? {} : { freelancer: { stellarAddress: callerAddress } }),
      },
      include: { freelancer: true },
      orderBy: { createdAt: "desc" },
    });

    if (!isClient && proposals.length === 0) {
      throw new AppError(403, "Access denied: only the client or an applicant can view proposals");
    }

    res.json(proposals);
  } catch (err) {
    next(err);
  }
});

// PUT /api/jobs/:id/assign — assign freelancer under RepeatableRead isolation (issue #276, #267)
jobsRouter.put("/:id/assign", requireAuth, idempotency(), validate(assignJobSchema), async (req, res, next) => {
  try {
    const { freelancerAddress } = req.body as z.infer<typeof assignJobSchema>;

    // The job update, the winning proposal's ACCEPTED transition and the
    // rejection of competing PENDING proposals must commit or roll back
    // together, so a failure part-way never leaves a job assigned while its
    // proposals are still PENDING.
    const updated = (await withTransactionRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const job = await tx.job.findUnique({
            where: { id: req.params.id },
            include: { client: true },
          });
          if (!job) throw new AppError(404, "Job not found");
          if (job.client.stellarAddress !== res.locals.stellarAddress) {
            throw new AppError(403, "Only the client can assign a freelancer");
          }

          if (job.freelancerId) {
            throw new AppError(400, "Job is already assigned to a freelancer");
          }

          if (
            job.status !== "CREATED" ||
            (job.escrowId !== null && job.escrowId !== undefined)
          ) {
            throw new AppError(409, "Job is not open for assignment");
          }

          if (job.client.stellarAddress === freelancerAddress) {
            throw new AppError(400, "Client cannot be assigned as freelancer to their own job");
          }

          const freelancer = await tx.user.findUnique({
            where: { stellarAddress: freelancerAddress },
          });
          if (!freelancer) throw new AppError(404, "Freelancer not found");

          const assigned = await tx.job.update({
            where: { id: req.params.id },
            data: { freelancerId: freelancer.id },
          });

          // Accept selected proposal and reject other pending proposals
          await tx.proposal.updateMany({
            where: { jobId: job.id, freelancerId: freelancer.id },
            data: { status: "ACCEPTED" },
          });
          await tx.proposal.updateMany({
            where: { jobId: job.id, freelancerId: { not: freelancer.id }, status: "PENDING" },
            data: { status: "REJECTED" },
          });

          return { assigned, job, freelancer };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      ),
    )) as {
      assigned: Prisma.JobGetPayload<Record<string, never>>;
      job: Prisma.JobGetPayload<{ include: { client: true } }>;
      freelancer: Prisma.UserGetPayload<Record<string, never>>;
    };

    void notifyJobAssigned(
      { id: updated.job.id, title: updated.job.title, client: updated.job.client },
      updated.freelancer,
    );

    res.json(updated.assigned);
  } catch (err) {
    next(err);
  }
});

// POST /api/jobs/:jobId/milestones/:index/deliverables
jobsRouter.post(
  "/:jobId/milestones/:index/deliverables",
  requireAuth,
  validate(createDeliverableSchema),
  async (req, res, next) => {
    try {
      const milestoneIndex = parseInt(req.params.index, 10);
      const { job, milestone } = await resolveMilestoneByJobIndex(
        req.params.jobId,
        milestoneIndex,
      );
      const deliverable = await createMilestoneDeliverable({
        job,
        milestone,
        callerAddress: res.locals.stellarAddress,
        input: req.body as DeliverableInput,
      });

      const isStoredBlob =
        typeof deliverable.fileUrl === "string" &&
        (deliverable.fileUrl.startsWith("blob://") || deliverable.fileUrl.startsWith("data:"));
      res.status(201).json({
        ...deliverable,
        fileUrl: isStoredBlob ? null : deliverable.fileUrl,
        hasInlineContent: isStoredBlob,
        contentUrl: isStoredBlob
          ? `/api/jobs/${encodeURIComponent(job.id)}/milestones/${milestoneIndex}/deliverables/${encodeURIComponent(deliverable.id)}/content`
          : null,
      });
    } catch (err) {
      next(err);
    }
  },
);

// POST /api/jobs/:jobId/milestones/:index/deliverables/:deliverableId/replace
jobsRouter.post(
  "/:jobId/milestones/:index/deliverables/:deliverableId/replace",
  requireAuth,
  validate(replaceDeliverableSchema),
  async (req, res, next) => {
    try {
      const milestoneIndex = parseInt(req.params.index, 10);
      const { job, milestone } = await resolveMilestoneByJobIndex(
        req.params.jobId,
        milestoneIndex,
      );
      const deliverable = await replaceMilestoneDeliverable({
        job,
        milestone,
        deliverableId: req.params.deliverableId,
        callerAddress: res.locals.stellarAddress,
        input: req.body as ReplaceDeliverableInput,
      });
      res.status(201).json(deliverable);
    } catch (err) {
      next(err);
    }
  },
);

// GET /api/jobs/:jobId/milestones/:index/change-requests
jobsRouter.get("/:jobId/milestones/:index/change-requests", requireAuth, async (req, res, next) => {
  try {
    const milestoneIndex = parseInt(req.params.index, 10);
    if (isNaN(milestoneIndex)) throw new AppError(400, "Invalid milestone index");
    const items = await listMilestoneChangeRequests({
      target: { kind: "byJobIndex", jobId: req.params.jobId, index: milestoneIndex },
      callerAddress: res.locals.stellarAddress,
      arbitratorPanel: await getArbitratorPanel(),
    });
    res.json(items);
  } catch (err) {
    next(err);
  }
});

// GET /api/jobs/:jobId/milestones/:index/deliverables
//
// Deliverables are confidential work product, so this mirrors the access rule of
// GET /api/milestones/:id/deliverables: only the job's client, its assigned
// freelancer or a panel arbitrator may read them.
jobsRouter.get("/:jobId/milestones/:index/deliverables", requireAuth, async (req, res, next) => {
  try {
    const milestoneIndex = parseInt(req.params.index, 10);
    const { job, milestone } = await resolveMilestoneByJobIndex(
      req.params.jobId,
      milestoneIndex,
      res.locals.stellarAddress,
    );
    const statusParam =
      req.query.status === "CURRENT" || req.query.status === "SUPERSEDED"
        ? (req.query.status as DeliverableStatus)
        : undefined;

    const deliverables = await listMilestoneDeliverables({
      job,
      milestone,
      callerAddress: res.locals.stellarAddress,
      status: statusParam,
    });

    res.json(
      deliverables.map((d) => {
        const isStoredBlob =
          typeof d.fileUrl === "string" &&
          (d.fileUrl.startsWith("blob://") || d.fileUrl.startsWith("data:"));
        return {
          ...d,
          fileUrl: isStoredBlob ? null : d.fileUrl,
          hasInlineContent: isStoredBlob,
          contentUrl: isStoredBlob
            ? `/api/jobs/${encodeURIComponent(job.id)}/milestones/${milestoneIndex}/deliverables/${encodeURIComponent(d.id)}/content`
            : null,
        };
      }),
    );
  } catch (err) {
    next(err);
  }
});

// GET /api/jobs/:jobId/milestones/:index/deliverables/:deliverableId/content (#535)
jobsRouter.get(
  "/:jobId/milestones/:index/deliverables/:deliverableId/content",
  requireAuth,
  async (req, res, next) => {
    try {
      const milestoneIndex = parseInt(req.params.index, 10);
      if (isNaN(milestoneIndex)) throw new AppError(400, "Invalid milestone index");

      const job = await prisma.job.findUnique({
        where: { id: req.params.jobId },
        include: { client: true, freelancer: true },
      });
      if (!job) throw new AppError(404, "Job not found");

      const stellarAddress = res.locals.stellarAddress;
      const isParticipant =
        job.client?.stellarAddress === stellarAddress ||
        job.freelancer?.stellarAddress === stellarAddress;
      if (!isParticipant && !isListed(stellarAddress, await getArbitratorPanel())) {
        throw new AppError(403, "Access denied: you must be the client, freelancer, or arbitrator");
      }

      const milestone = await prisma.milestone.findFirst({
        where: { jobId: job.id, index: milestoneIndex },
      });
      if (!milestone) throw new AppError(404, "Milestone not found");

      const row = await prisma.deliverable.findFirst({
        where: { id: req.params.deliverableId, milestoneId: milestone.id },
      });
      if (!row) throw new AppError(404, "Deliverable not found");

      const safeFileName = (row.fileName ?? "deliverable").replace(/[^a-zA-Z0-9._-]/g, "_");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFileName}"`);
      res.setHeader("Cache-Control", "private, max-age=3600");

      const blobKey = fromBlobUri(row.fileUrl);
      if (blobKey) {
        const result = await getBlobStorage().getStream(blobKey);
        res.setHeader(
          "Content-Type",
          row.fileType || result.contentType || "application/octet-stream",
        );
        if (result.size > 0) res.setHeader("Content-Length", String(result.size));
        result.stream.pipe(res);
        return;
      }

      if (row.fileUrl.startsWith("data:")) {
        const comma = row.fileUrl.indexOf(",");
        if (comma >= 0) {
          const meta = row.fileUrl.slice(5, comma);
          const payload = row.fileUrl.slice(comma + 1);
          const parts = meta.split(";");
          const buffer = parts.includes("base64")
            ? Buffer.from(payload, "base64")
            : Buffer.from(decodeURIComponent(payload), "utf8");
          res.setHeader("Content-Type", row.fileType || parts[0] || "application/octet-stream");
          res.setHeader("Content-Length", String(buffer.length));
          res.send(buffer);
          return;
        }
      }

      throw new AppError(404, "Deliverable has no stored content");
    } catch (err) {
      next(err);
    }
  },
);

// DELETE /api/jobs/:jobId/milestones/:index/deliverables/:deliverableId (#535)
jobsRouter.delete(
  "/:jobId/milestones/:index/deliverables/:deliverableId",
  requireAuth,
  async (req, res, next) => {
    try {
      const milestoneIndex = parseInt(req.params.index, 10);
      if (isNaN(milestoneIndex)) throw new AppError(400, "Invalid milestone index");

      const job = await prisma.job.findUnique({
        where: { id: req.params.jobId },
        include: { freelancer: true },
      });
      if (!job) throw new AppError(404, "Job not found");
      if (job.freelancer?.stellarAddress !== res.locals.stellarAddress) {
        throw new AppError(403, "Only the assigned freelancer can delete deliverables");
      }

      const milestone = await prisma.milestone.findFirst({
        where: { jobId: job.id, index: milestoneIndex },
      });
      if (!milestone) throw new AppError(404, "Milestone not found");
      if (milestone.status === "RELEASED") {
        throw new AppError(400, "Cannot delete deliverables on a released milestone");
      }

      const row = await prisma.deliverable.findFirst({
        where: { id: req.params.deliverableId, milestoneId: milestone.id },
      });
      if (!row) throw new AppError(404, "Deliverable not found");

      await prisma.deliverable.delete({ where: { id: row.id } });
      const blobKey = fromBlobUri(row.fileUrl);
      if (blobKey) {
        await getBlobStorage().delete(blobKey).catch(() => {});
      }

      res.json({ deleted: true, id: row.id });
    } catch (err) {
      next(err);
    }
  },
);

export const verifyJobSchema = z.object({
  isVerified: z.boolean().default(true),
  verificationSource: sanitizedTextSchema({ min: 1, max: 100 }).nullable().optional(),
  reason: sanitizedTextSchema({ max: 500 }).optional(),
});

const requireVerifier: RequestHandler = (_req, res, next) => {
  const verifiers = parseList(config.JOB_VERIFIER_ADDRESSES);
  if (verifiers.length === 0) {
    return next(new AppError(503, "Verification is unavailable: no verifiers configured"));
  }
  if (!isListed(res.locals.stellarAddress, verifiers)) {
    return next(new AppError(403, "Only a configured verifier can verify jobs"));
  }
  next();
};

// PATCH /api/jobs/:id/verify (issue #314; verifier identity/audit trail #452)
jobsRouter.patch(
  "/:id/verify",
  requireAuth,
  requireVerifier,
  validate(verifyJobSchema),
  async (req, res, next) => {
    try {
      const { isVerified, verificationSource, reason } = req.body;
      const actorAddress = res.locals.stellarAddress;
      const now = new Date();

      const updated = await prisma.$transaction(async (tx) => {
        const existing = await tx.job.findUnique({
          where: { id: req.params.id },
        });
        if (!existing) {
          throw new AppError(404, "Job not found");
        }

        const nextSource = isVerified
          ? (verificationSource ?? "Stellar Community Fund")
          : null;

        const job = await tx.job.update({
          where: { id: req.params.id },
          data: {
            isVerified,
            verificationSource: nextSource,
            verifiedBy: isVerified ? actorAddress : null,
            verifiedAt: isVerified ? now : null,
          },
          include: {
            milestones: { orderBy: { index: "asc" } },
            client: { select: { id: true, stellarAddress: true, displayName: true } },
            freelancer: { select: { id: true, stellarAddress: true, displayName: true } },
          },
        });

        await tx.jobVerificationAudit.create({
          data: {
            jobId: existing.id,
            actorAddress,
            previousIsVerified: Boolean(existing.isVerified),
            previousVerificationSource: existing.verificationSource ?? null,
            newIsVerified: isVerified,
            newVerificationSource: nextSource,
            reason: reason || null,
            createdAt: now,
          },
        });

        return job;
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  },
);

// GET /api/jobs/:id/verification-audit
jobsRouter.get(
  "/:id/verification-audit",
  requireAuth,
  requireVerifier,
  async (req, res, next) => {
    try {
      const job = await prisma.job.findUnique({
        where: { id: req.params.id },
        select: {
          id: true,
          isVerified: true,
          verificationSource: true,
          verifiedBy: true,
          verifiedAt: true,
        },
      });
      if (!job) throw new AppError(404, "Job not found");

      const audits = await prisma.jobVerificationAudit.findMany({
        where: { jobId: job.id },
        orderBy: { createdAt: "desc" },
      });

      res.json({ ...job, audits });
    } catch (err) {
      next(err);
    }
  },
);
