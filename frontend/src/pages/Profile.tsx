/**
 * Profile.tsx
 *
 * A public view of one address: its on-chain reputation aggregate, the jobs it
 * took part in, the individual ratings behind the aggregate (issue #69), and the
 * indexed on-chain activity for its escrows (issue #72).
 *
 * Contributor Notes:
 * - The aggregate comes from the reputation contract (`useEscrow.getReputation`),
 *   a public view. It is simulated from the read-only source, so it renders for
 *   an unconnected visitor too (issue #108); the job history, rating list and
 *   transaction history come from the backend API.
 * - Job rows are merged from the client and freelancer filters (`fetchUserJobs`),
 *   which walks every API page with a bounded safety cap, and deduplicated by
 *   job id, so an address that is both parties sees one row and a history over
 *   100 jobs per role is not silently truncated.
 * - The transaction history is derived from indexed events, so it is the one
 *   place a client sees a consolidated record of what happened on-chain rather
 *   than one action at a time.
 * - "No ratings yet" is only shown after the contract has actually answered: a
 *   failed read is reported as a network/configuration problem, never as an
 *   empty reputation.
 * - Issue #448: all five notifyOn* flags are managed here, email verification
 *   state is displayed, and email update is separated from notification pref
 *   updates so a backend reset does not silently appear as a success.
 */

import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import Layout from "../components/Layout";
import AddressField from "../components/AddressField";
import InviteLink from "../components/InviteLink";
import StatusBadge from "../components/StatusBadge";
import { useEscrow, type ReputationView } from "../hooks/useEscrow";
import { formatReputationAverage } from "../lib/reputation";
import { useWallet } from "../hooks/wallet-context";
import {
  asReadError,
  describeReadFailure,
  type ContractReadError,
} from "../lib/errors";
import {
  authenticate,
  fetchRatingsReceived,
  fetchTransactions,
  fetchUserJobs,
  fetchUserProfile,
  updateUserProfile,
  type JobApi,
  type ReceivedRatingApi,
  type TransactionApi,
  type TransactionHistoryApi,
  type UserProfileApi,
} from "../lib/api";
import { actionLabel } from "../lib/activity";
import { explorerTxUrl } from "../lib/stellar";
import { formatDate } from "../lib/time";

export default function Profile() {
  const { address } = useParams<{ address: string }>();
  const { getReputation } = useEscrow();
  const [reputation, setReputation] = useState<ReputationView | null>(null);
  // Typed so the page can tell a bad address from an unreachable network, and
  // never render either as "No ratings yet".
  const [readFailure, setReadFailure] = useState<ContractReadError | null>(null);
  const [reputationLoading, setReputationLoading] = useState(true);

  // `null` means "not loaded yet"; an empty array means "loaded, nothing there".
  const [jobs, setJobs] = useState<JobApi[] | null>(null);
  const [ratings, setRatings] = useState<ReceivedRatingApi[] | null>(null);
  const [ratingsNextCursor, setRatingsNextCursor] = useState<string | null>(null);
  const [ratingsTotal, setRatingsTotal] = useState<number | null>(null);
  const [ratingsLoadingMore, setRatingsLoadingMore] = useState(false);
  const [transactions, setTransactions] = useState<TransactionApi[] | null>(null);
  const [transactionPagination, setTransactionPagination] =
    useState<TransactionHistoryApi["pagination"] | null>(null);
  const [transactionPage, setTransactionPage] = useState(1);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // Notification preferences (issue #67, #448): only the profile's owner may see
  // or edit them, and they live off-chain on the `User` row.
  const { publicKey, signMessage } = useWallet();
  const isOwner = Boolean(publicKey && address && publicKey === address);

  // Email section (issue #448): separate from notification pref updates so that
  // a verification-required reset by the backend is surfaced, not silently swallowed.
  const [email, setEmail] = useState("");
  const [emailVerifiedAt, setEmailVerifiedAt] = useState<string | null>(null);
  const [emailStatus, setEmailStatus] = useState<
    "idle" | "saving" | "pending-verification" | "saved" | "error"
  >("idle");
  const [emailMessage, setEmailMessage] = useState<string | null>(null);

  // Notification preference state for all six flags (issue #448, #443).
  const [notifyOnDispute, setNotifyOnDispute] = useState(true);
  const [notifyOnRelease, setNotifyOnRelease] = useState(true);
  const [notifyOnRefund, setNotifyOnRefund] = useState(true);
  const [notifyOnProposal, setNotifyOnProposal] = useState(true);
  const [notifyOnAssignment, setNotifyOnAssignment] = useState(true);
  const [notifyOnCancellation, setNotifyOnCancellation] = useState(true);
  const [prefStatus, setPrefStatus] = useState<
    "idle" | "loading" | "saving" | "saved" | "error"
  >("idle");
  const [prefMessage, setPrefMessage] = useState<string | null>(null);

  // The read is public, so this runs before a wallet is connected (issue #108).
  useEffect(() => {
    if (!address) {
      setReputationLoading(false);
      return;
    }
    let cancelled = false;
    setReputationLoading(true);
    setReputation(null);
    setReadFailure(null);
    void getReputation(address)
      .then((r) => {
        if (cancelled) return;
        setReputation(r);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setReadFailure(asReadError(e));
      })
      .finally(() => {
        if (!cancelled) setReputationLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [address, getReputation]);

  // The viewed address, not the viewer: a profile is public, so this runs even
  // before a wallet is connected.
  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    setHistoryError(null);
    setJobs(null);
    setTransactions(null);
    setTransactionPagination(null);
    void Promise.all([
      fetchUserJobs(address),
      fetchTransactions(address, transactionPage),
    ])
      .then(([jobRows, history]) => {
        if (cancelled) return;
        setJobs(jobRows);
        setTransactions(history.data);
        setTransactionPagination(history.pagination);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setHistoryError(err instanceof Error ? err.message : String(err));
        // Distinguish "could not load" from "nothing to show".
        setJobs([]);
        setTransactions([]);
        setTransactionPagination(null);
      });
    return () => {
      cancelled = true;
    };
  }, [address, transactionPage]);

  // Ratings are cursor-paginated (#450): load the first page when the address
  // changes, then append older pages on demand with the returned cursor.
  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    setRatings(null);
    setRatingsNextCursor(null);
    setRatingsTotal(null);
    void fetchRatingsReceived(address)
      .then((page) => {
        if (cancelled) return;
        setRatings(page.data);
        setRatingsNextCursor(page.pagination.nextCursor);
        setRatingsTotal(page.pagination.total);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setHistoryError(err instanceof Error ? err.message : String(err));
        setRatings([]);
        setRatingsNextCursor(null);
        setRatingsTotal(null);
      });
    return () => {
      cancelled = true;
    };
  }, [address]);

  async function handleLoadMoreRatings() {
    if (!address || !ratingsNextCursor || ratingsLoadingMore) return;
    setRatingsLoadingMore(true);
    try {
      const page = await fetchRatingsReceived(address, { cursor: ratingsNextCursor });
      setRatings((current) => [...(current ?? []), ...page.data]);
      setRatingsNextCursor(page.pagination.nextCursor);
      setRatingsTotal(page.pagination.total);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : String(err));
    } finally {
      setRatingsLoadingMore(false);
    }
  }

  useEffect(() => {
    setTransactionPage(1);
  }, [address]);

  useEffect(() => {
    if (!isOwner || !address) return;
    let active = true;
    setPrefStatus("loading");
    void fetchUserProfile(address)
      .then((profile: UserProfileApi | null) => {
        if (!active) return;
        if (profile) {
          setEmail(profile.email ?? "");
          setEmailVerifiedAt(profile.emailVerifiedAt ?? null);
          setNotifyOnDispute(profile.notifyOnDispute ?? true);
          setNotifyOnRelease(profile.notifyOnRelease ?? true);
          setNotifyOnRefund(profile.notifyOnRefund ?? true);
          setNotifyOnProposal(profile.notifyOnProposal ?? true);
          setNotifyOnAssignment(profile.notifyOnAssignment ?? true);
          setNotifyOnCancellation(profile.notifyOnCancellation ?? true);
        }
        setPrefStatus("idle");
      })
      .catch((err: unknown) => {
        if (!active) return;
        setPrefStatus("idle");
        console.warn("Could not load off-chain user profile:", err);
      });
    return () => {
      active = false;
    };
  }, [isOwner, address]);

  /**
   * Save only the email address. When the backend sends a verification email and
   * resets notification prefs, the UI shows "pending verification" rather than a
   * generic success (issue #448).
   */
  async function handleSaveEmail(e: React.FormEvent) {
    e.preventDefault();
    if (!publicKey || !signMessage) return;
    setEmailStatus("saving");
    setEmailMessage(null);
    try {
      const token = await authenticate(publicKey, signMessage);
      const updated = await updateUserProfile({ email: email.trim() || null }, token);
      // If the email changed and verification was reset, the backend clears all
      // notification prefs. Reflect that in state so we don't show stale toggles.
      if (updated.emailVerifiedAt !== emailVerifiedAt) {
        setEmailVerifiedAt(updated.emailVerifiedAt ?? null);
        setNotifyOnDispute(updated.notifyOnDispute ?? false);
        setNotifyOnRelease(updated.notifyOnRelease ?? false);
        setNotifyOnRefund(updated.notifyOnRefund ?? false);
        setNotifyOnProposal(updated.notifyOnProposal ?? false);
        setNotifyOnAssignment(updated.notifyOnAssignment ?? false);
        setNotifyOnCancellation(updated.notifyOnCancellation ?? false);
        setEmailStatus("pending-verification");
        setEmailMessage(
          "Verification email sent. Check your inbox and verify before enabling notifications.",
        );
      } else {
        setEmailStatus("saved");
        setEmailMessage("Email address saved.");
      }
    } catch (err) {
      setEmailStatus("error");
      setEmailMessage(err instanceof Error ? err.message : "Failed to save email.");
    }
  }

  /**
   * Save only the six notification preference toggles. Requires a verified email
   * on the server side; the backend 400 is surfaced here rather than optimistically
   * reporting success (issue #448).
   */
  async function handleSavePreferences(e: React.FormEvent) {
    e.preventDefault();
    if (!publicKey || !signMessage) return;
    setPrefStatus("saving");
    setPrefMessage(null);
    try {
      const token = await authenticate(publicKey, signMessage);
      await updateUserProfile(
        {
          notifyOnDispute,
          notifyOnRelease,
          notifyOnRefund,
          notifyOnProposal,
          notifyOnAssignment,
          notifyOnCancellation,
        },
        token,
      );
      setPrefStatus("saved");
      setPrefMessage("Notification preferences saved.");
    } catch (err) {
      setPrefStatus("error");
      setPrefMessage(err instanceof Error ? err.message : "Failed to save preferences.");
    }
  }

  // Weighted average = total_score / weight; fall back to the raw count for
  // aggregates written before weighting existed. Uses pure bigint arithmetic
  // so large u64/i128 totals never lose precision via Number() (#526).
  const average = formatReputationAverage(reputation, 2);

  // `fetchUserJobs` attaches the server totals; plain arrays (e.g. in tests)
  // simply have no metadata and still render a loaded count.
  const jobMeta = (
    jobs as (JobApi[] & {
      meta?: { totalClient: number; totalFreelancer: number; truncated: boolean };
    }) | null
  )?.meta;

  const emailIsVerified = Boolean(emailVerifiedAt);

  return (
    <Layout>
      <h1>Profile</h1>
      {address && (
        <p>
          Address: <AddressField address={address} label="profile address" qr />
        </p>
      )}

      {/* Generate a job-form link with this address pre-filled (issue #80). */}
      {address && <InviteLink address={address} />}

      {reputationLoading && (
        <p role="status" aria-live="polite" className="muted">
          Loading reputation…
        </p>
      )}
      {!reputationLoading && readFailure && (
        <p role="alert" aria-live="assertive" className="alert alert-error">
          {/* A bad address is a dead link; anything else is our problem, not theirs. */}
          {readFailure.kind === "not-found"
            ? "That address doesn't look like a Stellar account — check the link."
            : describeReadFailure(readFailure.kind, "this reputation")}
          {readFailure.kind === "unknown" && <> ({readFailure.message})</>}
        </p>
      )}

      {!reputationLoading && reputation && (
        <p role="status" aria-live="polite">
          {average === null ? (
            <>No ratings yet.</>
          ) : (
            <>
              Rating: <strong>{average} / 5</strong> from{" "}
              {reputation.count.toString()} review(s)
            </>
          )}
        </p>
      )}

      <section>
        <h2>Job history</h2>
        {historyError && (
          <p role="alert" className="alert alert-error">
            {historyError}
          </p>
        )}
        {jobs === null && <p>Loading jobs…</p>}
        {jobs !== null && jobs.length === 0 && !historyError && (
          <p className="muted">No jobs yet.</p>
        )}
        {jobs !== null && jobs.length > 0 && (
          <p className="muted">
            {jobMeta?.truncated
              ? `Showing ${jobs.length} jobs (older jobs not loaded; server reports ${jobMeta.totalClient + jobMeta.totalFreelancer} role records).`
              : `Showing all ${jobs.length} job(s).`}
          </p>
        )}
        {jobs !== null && jobs.length > 0 && (
          <ul className="job-list">
            {jobs.map((job) => {
              const role =
                job.client?.stellarAddress === address ? "Client" : "Freelancer";
              return (
                <li key={job.id}>
                  <strong>{job.title}</strong> <StatusBadge status={job.status} />
                  <br />
                  <span className="muted">
                    {role} · Total: {String(job.totalAmount)} {job.asset ?? ""}
                    {job.createdAt ? ` · ${formatDate(job.createdAt)}` : ""}
                  </span>
                  <br />
                  {job.escrowId !== null && job.escrowId !== undefined ? (
                    <Link to={`/jobs/${job.escrowId}`}>
                      Open job #{String(job.escrowId)}
                    </Link>
                  ) : (
                    <span className="muted">Not funded on-chain yet</span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section>
        <h2>Ratings received</h2>
        {ratings === null && <p>Loading ratings…</p>}
        {ratings !== null && ratings.length === 0 && !historyError && (
          <p className="muted">No ratings received yet.</p>
        )}
        {ratings !== null && ratings.length > 0 && (
          <p className="muted">
            Showing {ratings.length}
            {ratingsTotal !== null ? ` of ${ratingsTotal}` : ""} rating(s).
          </p>
        )}
        {ratings !== null && ratings.length > 0 && (
          <ul className="rating-list">
            {ratings.map((rating) => (
              <li key={rating.id}>
                <strong>{rating.score} / 5</strong>{" "}
                {rating.job ? (
                  rating.job.escrowId !== null && rating.job.escrowId !== undefined ? (
                    <Link to={`/jobs/${rating.job.escrowId}`}>{rating.job.title}</Link>
                  ) : (
                    <span>{rating.job.title}</span>
                  )
                ) : (
                  <span className="muted">Unknown job</span>
                )}{" "}
                · <time dateTime={rating.createdAt}>{formatDate(rating.createdAt)}</time>
                {rating.comment && <p className="muted">“{rating.comment}”</p>}
              </li>
            ))}
          </ul>
        )}
        {ratings !== null && ratingsNextCursor && (
          <button
            type="button"
            onClick={() => void handleLoadMoreRatings()}
            disabled={ratingsLoadingMore}
          >
            {ratingsLoadingMore ? "Loading more ratings…" : "Load more ratings"}
          </button>
        )}
      </section>

      <section>
        <h2>Transaction history</h2>
        {transactions === null && <p>Loading transactions…</p>}
        {transactions !== null && transactions.length === 0 && !historyError && (
          <p className="muted">No on-chain activity yet.</p>
        )}
        {transactions !== null && transactions.length > 0 && (
          <table className="tx-history">
            <thead>
              <tr>
                <th>Escrow</th>
                <th>Action</th>
                <th>Amount</th>
                <th>Date</th>
                <th>Transaction</th>
              </tr>
            </thead>
            <tbody>
              {transactions.map((tx) => (
                <tr key={tx.id}>
                  <td>
                    <Link to={`/jobs/${tx.escrowId}`}>#{tx.escrowId}</Link>
                  </td>
                  <td>{actionLabel(tx.action)}</td>
                  <td>
                    {tx.amount === null
                      ? "—"
                      : `${tx.amount}${tx.asset ? ` ${tx.asset}` : ""}`}
                  </td>
                  <td>
                    <time dateTime={tx.createdAt}>{formatDate(tx.createdAt)}</time>
                  </td>
                  <td>
                    {tx.txHash ? (
                      <a
                        href={explorerTxUrl(tx.txHash)}
                        target="_blank"
                        rel="noreferrer"
                        title={tx.txHash}
                      >
                        <code>{tx.txHash.slice(0, 12)}…</code>
                      </a>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {transactionPagination && transactionPagination.totalPages > 1 && (
          <nav aria-label="Transaction history pages">
            <button
              type="button"
              onClick={() => setTransactionPage((page) => Math.max(1, page - 1))}
              disabled={transactionPagination.page <= 1}
            >
              Previous
            </button>
            <span>
              Page {transactionPagination.page} of {transactionPagination.totalPages}
            </span>
            <button
              type="button"
              onClick={() => setTransactionPage((page) => page + 1)}
              disabled={transactionPagination.page >= transactionPagination.totalPages}
            >
              Next
            </button>
          </nav>
        )}
      </section>

      {isOwner && (
        <section aria-label="Notification Preferences">
          <h2>Email Notifications</h2>
          <p className="muted">
            Opt in to email notifications for critical escrow events. Delivery is off-chain
            and never affects an on-chain action.
          </p>

          {/* Email address sub-form — separated so a new email triggers
              verification and updates the UI without silently resetting prefs. */}
          <form onSubmit={(e) => void handleSaveEmail(e)}>
            <p>
              <label htmlFor="user-email">
                Email Address
                <br />
                <input
                  id="user-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="freelancer@example.com"
                />
              </label>
            </p>

            {/* Verification status (issue #448) */}
            {email && (
              <p
                role={emailIsVerified ? "status" : "alert"}
                aria-live="polite"
                className={emailIsVerified ? "muted" : "alert alert-warning"}
              >
                {emailIsVerified
                  ? `Email verified on ${formatDate(emailVerifiedAt!)}.`
                  : "Email not yet verified. Notifications require a verified address."}
              </p>
            )}

            {emailMessage && (
              <p
                role={
                  emailStatus === "error" || emailStatus === "pending-verification"
                    ? "alert"
                    : "status"
                }
              >
                {emailMessage}
              </p>
            )}

            <button type="submit" disabled={emailStatus === "saving"}>
              {emailStatus === "saving" ? "Saving…" : "Save Email"}
            </button>
          </form>

          {/* Notification preference toggles — a separate form so saving prefs
              never also changes the email, and so the backend 400 for an
              unverified email is surfaced rather than hidden behind a success
              message (issue #448). */}
          <form onSubmit={(e) => void handleSavePreferences(e)}>
            <fieldset>
              <legend>Notify me when:</legend>

              <label>
                <input
                  type="checkbox"
                  checked={notifyOnDispute}
                  onChange={(e) => setNotifyOnDispute(e.target.checked)}
                />{" "}
                A dispute is opened on one of my jobs
              </label>
              <br />
              <label>
                <input
                  type="checkbox"
                  checked={notifyOnRelease}
                  onChange={(e) => setNotifyOnRelease(e.target.checked)}
                />{" "}
                A milestone is released
              </label>
              <br />
              <label>
                <input
                  type="checkbox"
                  checked={notifyOnRefund}
                  onChange={(e) => setNotifyOnRefund(e.target.checked)}
                />{" "}
                An escrow is refunded
              </label>
              <br />
              <label>
                <input
                  type="checkbox"
                  checked={notifyOnProposal}
                  onChange={(e) => setNotifyOnProposal(e.target.checked)}
                />{" "}
                A freelancer submits a proposal on one of my jobs
              </label>
              <br />
              <label>
                <input
                  type="checkbox"
                  checked={notifyOnAssignment}
                  onChange={(e) => setNotifyOnAssignment(e.target.checked)}
                />{" "}
                I am assigned to a job
              </label>
              <br />
              <label>
                <input
                  type="checkbox"
                  checked={notifyOnCancellation}
                  onChange={(e) => setNotifyOnCancellation(e.target.checked)}
                />{" "}
                A job I applied to is cancelled
              </label>
            </fieldset>

            {prefMessage && (
              <p role={prefStatus === "error" ? "alert" : "status"}>{prefMessage}</p>
            )}

            <button type="submit" disabled={prefStatus === "saving" || prefStatus === "loading"}>
              {prefStatus === "saving" ? "Saving…" : "Save Preferences"}
            </button>
          </form>
        </section>
      )}
    </Layout>
  );
}
