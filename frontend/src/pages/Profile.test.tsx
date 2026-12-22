/**
 * Profile.test.tsx
 *
 * The reputation view is read-only, but it is the page a client checks before
 * paying someone. The states that matter are: the aggregate, the job history and
 * the individual ratings behind it (issue #69), the indexed on-chain history for
 * the address's escrows (issue #72), an address with nothing yet, and a read that
 * failed. The wallet, the SDK and the API client are mocked — no network, no
 * Freighter.
 *
 * Issue #448: additionally covers all five notifyOn* flags, email verification
 * state, the separate email/pref save flows, and the pending-verification path.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({
  /** The route param, so a test can point the page at another address. */
  address: "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B",
  escrow: {
    getReputation: vi.fn(),
    isPending: vi.fn((kind?: string) => kind === "reputation"),
    error: null as string | null,
  },
  wallet: {
    publicKey: "GVIEWER" as string | null,
    connect: vi.fn(async () => "GVIEWER"),
    signMessage: vi.fn(async () => "mock-signature"),
  },
  api: {
    fetchUserProfile: vi.fn(),
    updateUserProfile: vi.fn(),
    authenticate: vi.fn(async () => "test-jwt-token"),
    fetchUserJobs: vi.fn(),
    fetchRatingsReceived: vi.fn(),
    fetchTransactions: vi.fn(),
  },
}));

vi.mock("react-router-dom", () => ({
  useParams: () => ({ address: h.address }),
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));
vi.mock("../hooks/wallet-context", () => ({ useWallet: () => h.wallet }));
vi.mock("../hooks/useEscrow", () => ({ useEscrow: () => h.escrow }));
vi.mock("../lib/api", () => ({
  fetchUserJobs: h.api.fetchUserJobs,
  fetchRatingsReceived: h.api.fetchRatingsReceived,
  fetchTransactions: h.api.fetchTransactions,
  fetchUserProfile: h.api.fetchUserProfile,
  updateUserProfile: h.api.updateUserProfile,
  authenticate: h.api.authenticate,
}));

import { ContractReadError } from "../lib/errors";
import Profile from "./Profile";
import type { JobApi, ReceivedRatingApi, TransactionApi } from "../lib/api";

const ADDRESS = h.address;

/** The rendered summary line, whatever markup it is spread across. */
const summary = (text: string) =>
  screen.findByText((_content, element) => element?.textContent === text);

function job(overrides: Partial<JobApi> = {}): JobApi {
  return {
    id: "job-1",
    escrowId: 7,
    title: "Landing page redesign",
    status: "COMPLETED",
    asset: "USDC",
    totalAmount: "2.5",
    createdAt: "2026-01-02T00:00:00.000Z",
    client: { stellarAddress: ADDRESS },
    freelancer: { stellarAddress: "GFREELANCER" },
    ...overrides,
  };
}

function ratingsPage(
  data: ReceivedRatingApi[],
  pagination: Partial<{ limit: number; total: number; nextCursor: string | null }> = {},
) {
  return {
    data,
    pagination: {
      limit: 20,
      total: data.length,
      nextCursor: null,
      ...pagination,
    },
  };
}

function rating(overrides: Partial<ReceivedRatingApi> = {}): ReceivedRatingApi {
  return {
    id: "rating-1",
    score: 5,
    comment: null,
    createdAt: "2026-01-03T00:00:00.000Z",
    job: { id: "job-1", title: "Landing page redesign", escrowId: 7, status: "COMPLETED" },
    rater: { stellarAddress: "GFREELANCER" },
    ...overrides,
  };
}

function transaction(overrides: Partial<TransactionApi> = {}): TransactionApi {
  return {
    id: "evt-42",
    escrowId: "7",
    action: "milestone_released",
    amount: "0.3",
    asset: "USDC",
    txHash: "abc123def4567890",
    ledger: 42,
    createdAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  h.escrow.getReputation.mockReset();
  // A public read resolves to the contract's aggregate, or rejects with a typed
  // `ContractReadError` (it is never a silent `undefined`).
  h.escrow.getReputation.mockResolvedValue({ total_score: 0n, weight: 0n, count: 0n });
  h.escrow.isPending.mockReset();
  h.escrow.isPending.mockReturnValue(false);
  h.escrow.error = null;
  h.wallet.publicKey = "GVIEWER";
  h.api.fetchUserJobs.mockReset();
  h.api.fetchUserJobs.mockResolvedValue([]);
  h.api.fetchRatingsReceived.mockReset();
  h.api.fetchRatingsReceived.mockResolvedValue(ratingsPage([]));
  h.api.fetchTransactions.mockReset();
  h.api.fetchTransactions.mockResolvedValue({
    data: [],
    pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
  });
  h.api.fetchUserProfile.mockReset();
  h.api.fetchUserProfile.mockResolvedValue(null);
  h.api.updateUserProfile.mockReset();
  h.api.updateUserProfile.mockResolvedValue({});
  h.api.authenticate.mockReset();
  h.api.authenticate.mockResolvedValue("test-jwt-token");
});

afterEach(() => cleanup());

describe("Profile reputation", () => {
  it("shows the weighted average for the address in the route", async () => {
    h.escrow.getReputation.mockResolvedValue({ total_score: 9n, weight: 2n, count: 2n });

    render(<Profile />);

    expect(await summary("Rating: 4.50 / 5 from 2 review(s)")).toBeTruthy();
    expect(h.escrow.getReputation).toHaveBeenCalledWith(ADDRESS);
  });

  it("falls back to the raw count for aggregates written before weighting", async () => {
    // `weight` is 0 for ratings stored before the amount-weighted aggregate
    // existed, so the plain mean is the only thing available.
    h.escrow.getReputation.mockResolvedValue({ total_score: 8n, weight: 0n, count: 2n });

    render(<Profile />);

    expect(await summary("Rating: 4.00 / 5 from 2 review(s)")).toBeTruthy();
  });

  it("formats large u64/i128 reputation aggregates without Number precision loss (#526)", async () => {
    const largeWeight = 18_446_744_073_709_551_615n; // u64::MAX
    const largeTotal = largeWeight * 4n + largeWeight / 4n; // 4.25
    h.escrow.getReputation.mockResolvedValue({
      total_score: largeTotal,
      weight: largeWeight,
      count: 42n,
    });

    render(<Profile />);

    expect(await summary("Rating: 4.25 / 5 from 42 review(s)")).toBeTruthy();
  });

  it("says there is nothing to show yet for an unrated address", async () => {
    h.escrow.getReputation.mockResolvedValue({ total_score: 0n, weight: 0n, count: 0n });

    render(<Profile />);

    expect(await screen.findByText("No ratings yet.")).toBeTruthy();
  });

  it("shows a loading state while the read is in flight", async () => {
    h.escrow.getReputation.mockImplementation(() => new Promise(() => {}));

    render(<Profile />);

    expect(screen.getByText("Loading reputation…")).toBeTruthy();
    expect(screen.queryByText("No ratings yet.")).toBeNull();
  });

  it("reports a failed read instead of claiming the address has no ratings", async () => {
    h.escrow.getReputation.mockRejectedValue(
      new ContractReadError("unavailable", "Failed to fetch"),
    );

    render(<Profile />);

    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Couldn't reach Stellar/,
    );
    expect(screen.queryByText("No ratings yet.")).toBeNull();
  });

  it("calls an address that cannot exist a bad link, not an empty profile", async () => {
    h.escrow.getReputation.mockRejectedValue(
      new ContractReadError("not-found", "Unsupported address type: nope"),
    );

    render(<Profile />);

    expect((await screen.findByRole("alert")).textContent).toMatch(
      /doesn't look like a Stellar account/,
    );
    expect(screen.queryByText("No ratings yet.")).toBeNull();
  });

  it("reads the aggregate with no wallet connected (issue #108)", async () => {
    // A profile is public: neither the address nor the aggregate waits for a
    // wallet, and the page no longer nags the visitor to connect one.
    h.wallet.publicKey = null;
    h.escrow.getReputation.mockResolvedValue({ total_score: 9n, weight: 2n, count: 2n });

    render(<Profile />);

    expect(await summary("Rating: 4.50 / 5 from 2 review(s)")).toBeTruthy();
    expect(screen.getByText(ADDRESS)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Connect .*wallet/i })).toBeNull();
    expect(h.wallet.connect).not.toHaveBeenCalled();
  });

  it("does not render notification preferences if the connected wallet is not the profile owner", () => {
    h.wallet.publicKey = "GDIFFERENT";
    render(<Profile />);
    expect(screen.queryByLabelText("Notification Preferences")).toBeNull();
    expect(screen.queryByText("Email Notifications")).toBeNull();
  });

  it("renders notification preferences and saves updated preferences for the profile owner", async () => {
    h.wallet.publicKey = ADDRESS;
    h.api.fetchUserProfile.mockResolvedValue({
      id: "u-1",
      stellarAddress: ADDRESS,
      email: "existing@example.com",
      emailVerifiedAt: "2026-01-01T00:00:00.000Z",
      notifyOnDispute: true,
      notifyOnRelease: false,
      notifyOnRefund: true,
      notifyOnProposal: false,
      notifyOnAssignment: true,
    });
    h.api.updateUserProfile.mockResolvedValue({
      id: "u-1",
      stellarAddress: ADDRESS,
      email: "existing@example.com",
      emailVerifiedAt: "2026-01-01T00:00:00.000Z",
      notifyOnDispute: true,
      notifyOnRelease: true,
      notifyOnRefund: false,
      notifyOnProposal: true,
      notifyOnAssignment: false,
    });

    render(<Profile />);

    // Waits for the form to populate
    const emailInput = (await screen.findByLabelText("Email Address")) as HTMLInputElement;
    await waitFor(() => {
      expect(emailInput.value).toBe("existing@example.com");
    });

    const disputeCheckbox = screen.getByLabelText(
      "A dispute is opened on one of my jobs",
    ) as HTMLInputElement;
    const releaseCheckbox = screen.getByLabelText("A milestone is released") as HTMLInputElement;
    const refundCheckbox = screen.getByLabelText("An escrow is refunded") as HTMLInputElement;
    const proposalCheckbox = screen.getByLabelText(
      "A freelancer submits a proposal on one of my jobs",
    ) as HTMLInputElement;
    const assignmentCheckbox = screen.getByLabelText(
      "I am assigned to a job",
    ) as HTMLInputElement;
    const cancellationCheckbox = screen.getByLabelText(
      "A job I applied to is cancelled",
    ) as HTMLInputElement;

    expect(disputeCheckbox.checked).toBe(true);
    expect(releaseCheckbox.checked).toBe(false);
    expect(refundCheckbox.checked).toBe(true);
    expect(proposalCheckbox.checked).toBe(false);
    expect(assignmentCheckbox.checked).toBe(true);
    expect(cancellationCheckbox.checked).toBe(true);

    // Modify notification prefs
    fireEvent.click(releaseCheckbox);
    fireEvent.click(refundCheckbox);
    fireEvent.click(proposalCheckbox);
    fireEvent.click(assignmentCheckbox);
    fireEvent.click(cancellationCheckbox);

    expect(releaseCheckbox.checked).toBe(true);
    expect(refundCheckbox.checked).toBe(false);
    expect(proposalCheckbox.checked).toBe(true);
    expect(assignmentCheckbox.checked).toBe(false);
    expect(cancellationCheckbox.checked).toBe(false);

    // Submit the prefs form (not the email form)
    fireEvent.click(screen.getByRole("button", { name: "Save Preferences" }));

    await waitFor(() => {
      expect(h.api.authenticate).toHaveBeenCalledWith(ADDRESS, h.wallet.signMessage);
      expect(h.api.updateUserProfile).toHaveBeenCalledWith(
        {
          notifyOnDispute: true,
          notifyOnRelease: true,
          notifyOnRefund: false,
          notifyOnProposal: true,
          notifyOnAssignment: false,
          notifyOnCancellation: false,
        },
        "test-jwt-token",
      );
    });

    expect(await screen.findByText("Notification preferences saved.")).toBeTruthy();
  });
});

describe("Profile invite link (#80)", () => {
  it("offers a job-form link that pre-fills this freelancer's address", async () => {
    render(<Profile />);

    const link = await screen.findByRole("link", { name: "Open the job form" });
    expect(link.getAttribute("href")).toBe(`/post?freelancer=${ADDRESS}`);
    // The full link is printed too, as a fallback when copying is unavailable.
    expect(screen.getByText(`${window.location.origin}/post?freelancer=${ADDRESS}`)).toBeTruthy();
  });
});

describe("Profile job history (#69)", () => {
  it("lists past jobs with the role, the status and a link to the escrow", async () => {
    h.api.fetchUserJobs.mockResolvedValue([
      job(),
      job({
        id: "job-2",
        escrowId: null,
        title: "Draft job",
        status: "CREATED",
        client: { stellarAddress: "GSOMEONE_ELSE" },
        freelancer: { stellarAddress: ADDRESS },
      }),
    ]);

    render(<Profile />);

    // The job where the profile address is the client, and the one where it is
    // the freelancer, both belong to the history.
    expect(await screen.findByText("Landing page redesign")).toBeTruthy();
    expect(screen.getByText("Draft job")).toBeTruthy();
    expect(screen.getByText(/Client · Total: 2\.5 USDC/)).toBeTruthy();
    expect(screen.getByText(/Freelancer · Total: 2\.5 USDC/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open job #7" }).getAttribute("href")).toBe(
      "/jobs/7",
    );
    // A job with no on-chain escrow is listed but not linked.
    expect(screen.getByText("Not funded on-chain yet")).toBeTruthy();
    expect(h.api.fetchUserJobs).toHaveBeenCalledWith(ADDRESS);
  });

  it("shows the loaded job count for a history over 100 jobs", async () => {
    h.api.fetchUserJobs.mockResolvedValue(
      Array.from({ length: 120 }, (_, i) => job({ id: `job-${i}`, title: `Job ${i}` })),
    );

    render(<Profile />);

    expect(await screen.findByText("Showing all 120 job(s).")).toBeTruthy();
    expect(h.api.fetchUserJobs).toHaveBeenCalledWith(ADDRESS);
  });

  it("shows an empty state when the address has no jobs", async () => {
    render(<Profile />);

    expect(await screen.findByText("No jobs yet.")).toBeTruthy();
  });

  it("reports a failed history load instead of showing an empty list", async () => {
    h.api.fetchUserJobs.mockRejectedValue(new Error("Could not load jobs (HTTP 500)"));
    h.api.fetchRatingsReceived.mockResolvedValue(ratingsPage([]));

    render(<Profile />);

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not load jobs (HTTP 500)",
    );
    expect(screen.queryByText("No jobs yet.")).toBeNull();
  });
});

describe("Profile rating breakdown (#69)", () => {
  it("shows each rating's score, job and date", async () => {
    h.api.fetchRatingsReceived.mockResolvedValue(
      ratingsPage([
        rating({ score: 5, createdAt: "2026-01-03T00:00:00.000Z", comment: "Great work" }),
        rating({
          id: "rating-2",
          score: 3,
          createdAt: "2026-02-04T00:00:00.000Z",
          job: { id: "job-2", title: "Logo refresh", escrowId: null, status: "COMPLETED" },
        }),
      ]),
    );

    render(<Profile />);

    // Score and job title, so a rating is attributable rather than an anonymous
    // number, plus the date it was given.
    expect(await screen.findByText("5 / 5")).toBeTruthy();
    expect(screen.getByText("3 / 5")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Landing page redesign" }).getAttribute("href")).toBe(
      "/jobs/7",
    );
    // A rating whose job never reached the chain is still shown, unlinked.
    expect(screen.getByText("Logo refresh")).toBeTruthy();
    expect(
      screen.getByText(new Date("2026-01-03T00:00:00.000Z").toLocaleDateString()),
    ).toBeTruthy();
    expect(screen.getByText("“Great work”")).toBeTruthy();
    expect(h.api.fetchRatingsReceived).toHaveBeenCalledWith(ADDRESS);
  });

  it("loads older ratings beyond the first page with Load more (#450)", async () => {
    h.api.fetchRatingsReceived.mockImplementation(
      async (_address: string, query: { cursor?: string } = {}) => {
        if (query.cursor === "rating-2") {
          return ratingsPage([rating({ id: "rating-3", score: 4 })], { total: 3 });
        }
        return ratingsPage([rating({ id: "rating-1", score: 5 }), rating({ id: "rating-2", score: 3 })], {
          total: 3,
          nextCursor: "rating-2",
        });
      },
    );

    render(<Profile />);

    expect(await screen.findByText("5 / 5")).toBeTruthy();
    expect(screen.getByText("Showing 2 of 3 rating(s).")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load more ratings" }));

    expect(await screen.findByText("4 / 5")).toBeTruthy();
    expect(h.api.fetchRatingsReceived).toHaveBeenLastCalledWith(ADDRESS, {
      cursor: "rating-2",
    });
    expect(screen.getByText("Showing 3 of 3 rating(s).")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load more ratings" })).toBeNull();
  });

  it("shows an empty state when the address has not been rated", async () => {
    render(<Profile />);

    expect(await screen.findByText("No ratings received yet.")).toBeTruthy();
  });
});

describe("Profile transaction history (#72)", () => {
  it("lists escrow, action, amount and an explorer link per indexed event", async () => {
    h.api.fetchTransactions.mockImplementation(async (_address, page = 1) => ({
      data: [
        transaction(),
        transaction({
          id: "evt-9",
          escrowId: "7",
          action: "created",
          amount: null,
          txHash: "ffff0000aaaa",
          ledger: 9,
        }),
      ],
      pagination: { page, limit: 20, total: 21, totalPages: 2 },
    }));

    render(<Profile />);

    // The raw event name is not what a client should have to read.
    expect(await screen.findByText("Milestone released")).toBeTruthy();
    expect(screen.getByText("Escrow created")).toBeTruthy();
    // Both rows are on the same escrow and link to it.
    expect(screen.getAllByRole("link", { name: "#7" })[0].getAttribute("href")).toBe("/jobs/7");
    expect(screen.getByText("0.3 USDC")).toBeTruthy();
    // An event that moved nothing shows a dash rather than "0".
    expect(screen.getByText("—")).toBeTruthy();
    const explorer = screen.getByRole("link", { name: "abc123def456…" });
    expect(explorer.getAttribute("href")).toContain("/tx/abc123def4567890");
    expect(h.api.fetchTransactions).toHaveBeenCalledWith(ADDRESS, 1);
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    expect(
      await screen.findByText(
        (_content, element) =>
          element?.textContent?.replace(/\s+/g, " ").trim() === "Page 2 of 2",
      ),
    ).toBeTruthy();
    expect(h.api.fetchTransactions).toHaveBeenLastCalledWith(ADDRESS, 2);
  });

  it("shows an empty state when there is no on-chain activity", async () => {
    render(<Profile />);

    expect(await screen.findByText("No on-chain activity yet.")).toBeTruthy();
  });
});

describe("Profile notification preferences — issue #448", () => {
  it("loads and displays all six notification toggles for the owner", async () => {
    h.wallet.publicKey = ADDRESS;
    h.api.fetchUserProfile.mockResolvedValue({
      id: "u-1",
      stellarAddress: ADDRESS,
      email: "owner@example.com",
      emailVerifiedAt: "2026-05-01T00:00:00.000Z",
      notifyOnDispute: true,
      notifyOnRelease: true,
      notifyOnRefund: false,
      notifyOnProposal: true,
      notifyOnAssignment: false,
    });

    render(<Profile />);

    await waitFor(() => {
      expect(
        (screen.getByLabelText("A dispute is opened on one of my jobs") as HTMLInputElement)
          .checked,
      ).toBe(true);
    });
    expect(
      (screen.getByLabelText("A milestone is released") as HTMLInputElement).checked,
    ).toBe(true);
    expect((screen.getByLabelText("An escrow is refunded") as HTMLInputElement).checked).toBe(
      false,
    );
    expect(
      (
        screen.getByLabelText(
          "A freelancer submits a proposal on one of my jobs",
        ) as HTMLInputElement
      ).checked,
    ).toBe(true);
    expect(
      (screen.getByLabelText("I am assigned to a job") as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByLabelText("A job I applied to is cancelled") as HTMLInputElement).checked,
    ).toBe(true);
  });

  it("shows verified email status when emailVerifiedAt is set", async () => {
    h.wallet.publicKey = ADDRESS;
    h.api.fetchUserProfile.mockResolvedValue({
      id: "u-1",
      stellarAddress: ADDRESS,
      email: "verified@example.com",
      emailVerifiedAt: "2026-05-01T00:00:00.000Z",
      notifyOnDispute: true,
      notifyOnRelease: true,
      notifyOnRefund: true,
      notifyOnProposal: true,
      notifyOnAssignment: true,
    });

    render(<Profile />);

    await waitFor(() => {
      expect(screen.getByText(/Email verified on/)).toBeTruthy();
    });
  });

  it("shows unverified warning when email is set but emailVerifiedAt is null", async () => {
    h.wallet.publicKey = ADDRESS;
    h.api.fetchUserProfile.mockResolvedValue({
      id: "u-1",
      stellarAddress: ADDRESS,
      email: "pending@example.com",
      emailVerifiedAt: null,
      notifyOnDispute: false,
      notifyOnRelease: false,
      notifyOnRefund: false,
      notifyOnProposal: false,
      notifyOnAssignment: false,
    });

    render(<Profile />);

    await waitFor(() => {
      expect(
        screen.getByText("Email not yet verified. Notifications require a verified address."),
      ).toBeTruthy();
    });
  });

  it("saves email separately from notification prefs", async () => {
    h.wallet.publicKey = ADDRESS;
    h.api.fetchUserProfile.mockResolvedValue({
      id: "u-1",
      stellarAddress: ADDRESS,
      email: "old@example.com",
      emailVerifiedAt: "2026-05-01T00:00:00.000Z",
      notifyOnDispute: true,
      notifyOnRelease: true,
      notifyOnRefund: true,
      notifyOnProposal: true,
      notifyOnAssignment: true,
    });
    h.api.updateUserProfile.mockResolvedValue({
      id: "u-1",
      stellarAddress: ADDRESS,
      email: "new@example.com",
      emailVerifiedAt: "2026-05-01T00:00:00.000Z",
    });

    render(<Profile />);

    const emailInput = (await screen.findByLabelText("Email Address")) as HTMLInputElement;
    await waitFor(() => expect(emailInput.value).toBe("old@example.com"));

    fireEvent.change(emailInput, { target: { value: "new@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Email" }));

    await waitFor(() => {
      expect(h.api.updateUserProfile).toHaveBeenCalledWith(
        { email: "new@example.com" },
        "test-jwt-token",
      );
    });

    expect(await screen.findByText("Email address saved.")).toBeTruthy();
  });

  it("shows pending-verification message when saving a new email resets prefs", async () => {
    h.wallet.publicKey = ADDRESS;
    h.api.fetchUserProfile.mockResolvedValue({
      id: "u-1",
      stellarAddress: ADDRESS,
      email: "old@example.com",
      emailVerifiedAt: "2026-05-01T00:00:00.000Z",
      notifyOnDispute: true,
      notifyOnRelease: true,
      notifyOnRefund: true,
      notifyOnProposal: true,
      notifyOnAssignment: true,
    });
    // Backend resets verification and prefs when email changes.
    h.api.updateUserProfile.mockResolvedValue({
      id: "u-1",
      stellarAddress: ADDRESS,
      email: "changed@example.com",
      emailVerifiedAt: null,
      notifyOnDispute: false,
      notifyOnRelease: false,
      notifyOnRefund: false,
      notifyOnProposal: false,
      notifyOnAssignment: false,
    });

    render(<Profile />);

    const emailInput = (await screen.findByLabelText("Email Address")) as HTMLInputElement;
    await waitFor(() => expect(emailInput.value).toBe("old@example.com"));

    fireEvent.change(emailInput, { target: { value: "changed@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Email" }));

    // The page must NOT show a generic "saved" message — it must surface that
    // verification is now required (issue #448).
    expect(
      await screen.findByText(
        "Verification email sent. Check your inbox and verify before enabling notifications.",
      ),
    ).toBeTruthy();

    // All toggles should now reflect the reset state from the backend.
    await waitFor(() => {
      expect(
        (screen.getByLabelText("A milestone is released") as HTMLInputElement).checked,
      ).toBe(false);
      expect(
        (screen.getByLabelText("A job I applied to is cancelled") as HTMLInputElement).checked,
      ).toBe(false);
    });
  });

  it("surfaces a backend error from saving prefs rather than optimistically succeeding", async () => {
    h.wallet.publicKey = ADDRESS;
    h.api.fetchUserProfile.mockResolvedValue({
      id: "u-1",
      stellarAddress: ADDRESS,
      email: null,
      emailVerifiedAt: null,
      notifyOnDispute: false,
      notifyOnRelease: false,
      notifyOnRefund: false,
      notifyOnProposal: false,
      notifyOnAssignment: false,
    });
    h.api.updateUserProfile.mockRejectedValue(
      new Error("Email must be verified before enabling notifications."),
    );

    render(<Profile />);

    // Wait for the form to render.
    await screen.findByRole("button", { name: "Save Preferences" });

    fireEvent.click(
      screen.getByLabelText("A dispute is opened on one of my jobs"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save Preferences" }));

    expect(
      await screen.findByText("Email must be verified before enabling notifications."),
    ).toBeTruthy();
  });
});
