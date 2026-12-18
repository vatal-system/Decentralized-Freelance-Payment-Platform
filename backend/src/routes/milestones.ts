import { Router } from "express";
import { prisma } from "../db";
import { requireAuth } from "../middleware/auth";
import { validate } from "../middleware/validate";
import { AppError } from "../middleware/errorHandler";
import { createDeliverableSchema } from "../lib/schemas";
import { isListed } from "../lib/access";
import { getArbitratorPanel } from "../lib/arbitratorPanel";
import {
  attachDeliverableAndSubmit,
  createChangeRequestSchema,
  listMilestoneChangeRequests,
  requestMilestoneChanges,
  resubmitMilestoneSchema,
  resubmitMilestoneWork,
  submitMilestoneSchema,
  submitMilestoneWork,
  type DeliverablePayload,
} from "../lib/milestoneLifecycle";

export const milestonesRouter = Router();

// POST /api/milestones/:id/deliverables
milestonesRouter.post(
  "/:id/deliverables",
  requireAuth,
  validate(createDeliverableSchema),
  async (req, res, next) => {
    try {
      const { deliverable, milestone } = await attachDeliverableAndSubmit({
        target: { kind: "byId", milestoneId: req.params.id },
        callerAddress: res.locals.stellarAddress,
        payload: req.body as DeliverablePayload,
      });

      res.status(201).json({ ...deliverable, milestone });
    } catch (err) {
      next(err);
    }
  },
);

// POST /api/milestones/:id/submit
milestonesRouter.post(
  "/:id/submit",
  requireAuth,
  validate(submitMilestoneSchema),
  async (req, res, next) => {
    try {
      const { submitTxHash, note } = req.body as { submitTxHash?: string; note?: string };
      const milestone = await submitMilestoneWork({
        target: { kind: "byId", milestoneId: req.params.id },
        callerAddress: res.locals.stellarAddress,
        submitTxHash,
        note,
      });
      res.json(milestone);
    } catch (err) {
      next(err);
    }
  },
);

// POST /api/milestones/:id/change-requests
milestonesRouter.post(
  "/:id/change-requests",
  requireAuth,
  validate(createChangeRequestSchema),
  async (req, res, next) => {
    try {
      const { reason, deliverableId } = req.body as { reason: string; deliverableId?: string };
      const result = await requestMilestoneChanges({
        target: { kind: "byId", milestoneId: req.params.id },
        callerAddress: res.locals.stellarAddress,
        reason,
        deliverableId,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);

// POST /api/milestones/:id/resubmit
milestonesRouter.post(
  "/:id/resubmit",
  requireAuth,
  validate(resubmitMilestoneSchema),
  async (req, res, next) => {
    try {
      const { note, deliverableId, deliverable } = req.body as {
        note?: string;
        deliverableId?: string;
        deliverable?: DeliverablePayload;
      };
      const result = await resubmitMilestoneWork({
        target: { kind: "byId", milestoneId: req.params.id },
        callerAddress: res.locals.stellarAddress,
        note,
        deliverableId,
        deliverable,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

// GET /api/milestones/:id/change-requests
milestonesRouter.get("/:id/change-requests", requireAuth, async (req, res, next) => {
  try {
    const items = await listMilestoneChangeRequests({
      target: { kind: "byId", milestoneId: req.params.id },
      callerAddress: res.locals.stellarAddress,
      arbitratorPanel: await getArbitratorPanel(),
    });
    res.json(items);
  } catch (err) {
    next(err);
  }
});

// GET /api/milestones/:id/deliverables
milestonesRouter.get("/:id/deliverables", requireAuth, async (req, res, next) => {
  try {
    const milestone = await prisma.milestone.findUnique({
      where: { id: req.params.id },
      include: { job: { include: { freelancer: true, client: true } } },
    });
    if (!milestone) throw new AppError(404, "Milestone not found");

    const stellarAddress = res.locals.stellarAddress;
    const isClient = milestone.job.client?.stellarAddress === stellarAddress;
    const isFreelancer = milestone.job.freelancer?.stellarAddress === stellarAddress;
    const isArbitrator = isListed(stellarAddress, await getArbitratorPanel());

    if (!isClient && !isFreelancer && !isArbitrator) {
      throw new AppError(403, "Access denied: you must be the client, freelancer, or arbitrator");
    }

    const deliverables = await prisma.deliverable.findMany({
      where: { milestoneId: req.params.id },
      include: { uploadedBy: true },
      orderBy: { createdAt: "desc" },
    });

    res.json(deliverables);
  } catch (err) {
    next(err);
  }
});
