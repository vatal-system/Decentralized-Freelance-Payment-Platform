# Solution plan: issues #439 to #442

How each issue would be solved. This document only describes the approach; no source, schema or test files are changed here.

All four issues were checked against the current `main` (`backend/src/routes/jobs.ts`, `backend/src/lib/schemas.ts`, `backend/prisma/schema.prisma` and `contracts/escrow/src/lib.rs`). Some of what they describe has since been fixed, so each section lists what is already true and what is still open. Line numbers are approximate.

## #439: assignment checks (`PUT /api/jobs/:id/assign`, `jobs.ts` around line 733)

### Already in place

- The job must be unassigned (`freelancerId` empty) and in status `CREATED` with no `escrowId`, otherwise 409 "Job is not open for assignment". The issue's claim that a cancelled, funded or completed job can be assigned is out of date.
- Only the client can assign, and the client cannot assign themselves.
- The assign step runs in a transaction that accepts the chosen proposal and rejects the other pending ones.

### Still open

- **No proposal is required.** The route only loads the user by `freelancerAddress`. The proposal update is an `updateMany`, which silently changes nothing when the freelancer never applied, so an arbitrary registered user can be assigned with no proposal and every other pending proposal is then rejected.
- **Which proposal status is acceptable** is not checked: a `REJECTED` proposal (or, after #441, a withdrawn one) should not be assignable.

### Plan

1. Inside the transaction, look up the proposal with `tx.proposal.findUnique({ where: { jobId_freelancerId: { jobId, freelancerId } } })`.
2. Return 400 ("Freelancer has not applied to this job") when there is none, and 409 when its status is not `PENDING`.
3. Update that proposal by id (not `updateMany`) so a missing row can never pass silently.
4. Keep the existing job status and escrow checks as they are, and add tests for them if missing.
5. Tests (extend `jobAssign.test.ts`): assigning without a proposal gives 400 and changes nothing; assigning with a rejected proposal gives 409; the happy path still accepts one proposal and rejects the others; a cancelled job is refused; two concurrent assigns leave exactly one winner.

## #440: proposals on expired jobs (`POST /api/jobs/:id/proposals`, `jobs.ts` around line 627)

### Confirmed

The handler checks that the job exists, that the applicant is not the client, and that `job.freelancerId` is empty and the status is `CREATED`. It never reads `job.expiresAt`. `GET` job listings also give no signal that bidding is closed.

### Plan

1. In the same transaction, after the status check: if `job.expiresAt` is set and is not in the future, throw `AppError(409, "Proposal deadline has passed")`. Use one shared helper (`isBiddingOpen(job, now)`) so the check is the same everywhere.
2. Apply the same check to `assign` (a client may still want to assign after expiry; decide and document, since the issue says assignment of expired jobs should also be considered), and make that decision explicit in a comment.
3. Expose `biddingOpen: boolean` on the job in `GET /api/jobs` and `GET /api/jobs/:id` so the frontend can show and disable the apply action.
4. Take the time from the database clock or a single `now` captured at the start of the request, never from the client.
5. Tests (extend `proposals.test.ts`): a proposal before expiry works; at and after expiry it gives 409; a job with no `expiresAt` is always open; the listing shows `biddingOpen` correctly.

## #441: edit and withdraw proposals

### Confirmed

`jobsRouter` has only `POST /:id/proposals` and `GET /:id/proposals`. `ProposalStatus` has `PENDING`, `ACCEPTED` and `REJECTED`. The frontend API module only fetches proposals. There is a `@@unique([jobId, freelancerId])` constraint.

### Plan

1. **Schema:** add `WITHDRAWN` to `ProposalStatus` (a migration under `backend/prisma/migrations`). The unique constraint means a freelancer who withdrew can never apply again; decide whether re-applying reuses the row (set it back to `PENDING` and reset the fields), which is the simplest option that keeps the constraint.
2. **Edit:** `PATCH /api/jobs/:id/proposals/:proposalId` with the existing proposal fields (`coverLetter`, `proposedRate`), all optional with at least one required, validated with the same schema pieces as creation. Allowed only for the proposal's owner, only while the proposal is `PENDING`, the job is `CREATED` and bidding is open (#440's helper).
3. **Withdraw:** `POST /api/jobs/:id/proposals/:proposalId/withdraw` (or `DELETE`, which would suit a soft status change less well). It sets `WITHDRAWN` while the proposal is `PENDING`; an accepted proposal cannot be withdrawn here (that needs the cancel or dispute flow).
4. **Races with assign:** both routes use a Serializable transaction and re-read the job and proposal inside it, like the create route does, so a withdrawal and an assignment cannot both succeed.
5. **Visibility:** withdrawn proposals are hidden from the client's list (or shown as withdrawn, decided once) and cannot be assigned (#439's status check covers this). Notify the client on withdrawal and edit, using the existing notification helpers.
6. **Frontend:** API client functions `updateProposal` and `withdrawProposal`, plus edit and withdraw controls on the freelancer's own pending proposal.
7. **Tests:** only the owner can edit or withdraw (403 otherwise); only pending proposals can; an edit validates the amount; withdraw then assign is refused; re-applying after withdrawing works; concurrent assign and withdraw leaves a consistent state.

## #442: job creation validation against contract limits

### Already in place

- `milestoneDeadlineSchema` requires a valid ISO-8601 datetime strictly in the future.
- `updateJobSchema` (the edit route) requires `expiresAt` to be in the future.
- `createAmountSchema({ decimals })` checks decimal places, and `createJobSchemaForAsset(decimals)` binds the milestone amounts to an asset's precision.
- `parseDecimalToBaseUnits` returns `null` for an amount with more fractional digits than the asset supports, so over-precise amounts are rejected rather than truncated (this is different from what the issue says; confirm with a test).

### Still open

- **Milestone count:** `createJobSchema` has `.min(1)` but no maximum. The contract rejects more than `MAX_MILESTONES = 20`.
- **`expiresAt` on creation** is only `z.string().datetime().optional()`: no future check and no upper bound. The contract requires it to be in the future and at most `MAX_ESCROW_DURATION_SECONDS` (365 days) ahead.
- **Deadline against expiry:** the contract requires each milestone deadline to be `0` or in `(now, expiry]`. The API never compares deadlines with `expiresAt`, and does not check that an `expiresAt` exists when deadlines do.
- **Asset precision is not enforced by the route.** `POST /api/jobs` validates with the default `createJobSchema` (up to 18 decimal places) and only afterwards looks up the asset, while the per-asset schema is not used there. An amount with more decimals than the asset supports gets past validation and fails later in `toBaseUnits`, which returns `null`, and the route does not handle that. Confirm the exact outcome first (it may be a 500) and fix it.

### Plan

1. **Shared constants:** `MAX_MILESTONES = 20` and `MAX_ESCROW_DURATION_SECONDS` in a small module, with a comment pointing to `contracts/escrow/src/lib.rs`, and a test that fails if the contract constants change (read from the Rust source, or from the deployed contract's configuration).
2. **Schema:** `milestones: z.array(milestoneSchema).min(1).max(MAX_MILESTONES)`; `expiresAt` with a future check and a 365-day maximum; a `superRefine` on the whole job that requires every deadline to be after now and no later than `expiresAt`. Decide about milestone ordering: the contract does not require sorted deadlines, so the safest rule is to not impose an order unless the product wants one, and to say so.
3. **Asset precision:** resolve the asset first and validate with `createJobSchemaForAsset(assetInfo.decimals)` (for example by building the validator inside the route or in a `validate` factory that reads `asset` from the body), and turn a `null` from `toBaseUnits` into a 400 with the allowed number of decimals.
4. **Total check:** reject a job whose summed base units exceed the `i128` limit or are zero, using the same helpers as the contract path.
5. **Tests:** 21 milestones are rejected and 20 pass; `expiresAt` in the past, now and 366 days out are rejected, 364 days passes; a deadline after `expiresAt` is rejected; an amount with too many decimals for a 7-decimal asset gives 400 with a clear message; the existing valid payloads still pass. Add a test that a payload accepted by the API also builds a valid escrow call (the on-chain build simulation).

## Order

1. #439 and #440 (small route fixes, no schema change).
2. #442 (schema and route validation).
3. #441 (needs a migration and frontend work), after #440's helper exists.
