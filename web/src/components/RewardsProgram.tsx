import { useEffect, useMemo, useState, type ChangeEvent } from "react";
import type { User } from "firebase/auth";
import { getDownloadURL, ref as storageRef, uploadBytesResumable } from "firebase/storage";
import {
  rewardsDeleteHistoryLog,
  rewardsGetMySummary,
  rewardsMarkVoucherRedeemed,
  rewardsRedeemVoucher,
  rewardsUpsertHistoryLog,
} from "../lib/firebase";
import { auth, onAuthStateChanged, signInWithGoogle } from "../lib/firebase-auth";
import { rememberPostAuthDestination } from "../lib/post-auth-redirect";
import { storage } from "../lib/firebase-storage";
import { getCampaignSummaries, type CampaignSummary } from "../lib/campaigns";

type RewardsMode = "rewards" | "account";
type LogType = "campaign" | "screening";
type LogStatus = "provisional" | "pending_verification" | "verified";
type RewardTier = "popcorn_60" | "discount5_140" | "ticket_280";

interface RewardProfile {
  totalPoints: number;
  verifiedPoints: number;
  provisionalPoints: number;
  pointsSpent: number;
  availablePoints: number;
  hasAttendedFirstScreening: boolean;
  verifiedItems: number;
  provisionalItems: number;
  pendingItems: number;
  activeVoucherCount: number;
  redeemedVoucherCount: number;
  campaignVoteCount: number;
  eventVoteCount: number;
  totalVoteCount: number;
  campaignMilestoneBonusPoints: number;
  campaignMilestoneLabel: string;
  campaignMilestoneMinVotes: number;
  emailSignupAwarded: boolean;
  emailSignupPoints: number;
}

interface RewardLog {
  id: string;
  type: LogType;
  referenceId: string;
  label: string;
  market?: string;
  status: LogStatus;
  isFirstScreening: boolean;
  guestCount: number;
  proofUrl?: string;
  pointsBase: number;
  pointsGuests: number;
  pointsVerifiedBonus: number;
  pointsTotal: number;
}

interface RewardRedemption {
  id: string;
  rewardTier: RewardTier;
  rewardLabel: string;
  pointsSpent: number;
  code: string;
  status: "active" | "redeemed" | "expired";
  screeningId?: string;
}

interface RewardCampaignVote {
  id: string;
  campaignId: string;
  campaignMovieId: string;
  title: string;
  market?: string;
  dateWindowLabel?: string;
  campaignStatus?: string;
  pointsBase: number;
  source?: string;
  updatedAtMs: number;
}

interface RewardSummary {
  profile: RewardProfile;
  logs: RewardLog[];
  campaignVotes: RewardCampaignVote[];
  redemptions: RewardRedemption[];
}

interface ScreeningFormState {
  checked: boolean;
  isFirstScreening: boolean;
  guestCount: number;
  notes: string;
  proofFile: File | null;
  proofFileName: string;
  proofUrl: string;
}

interface ScreeningChecklistItem {
  id: string;
  campaignId: string;
  label: string;
  eventName: string;
  movieTitle: string;
  posterUrl?: string;
  dateLabel: string;
  market: string;
}
const DEFAULT_SCREENING_CHECKLIST: ScreeningChecklistItem[] = [];

function formatScreeningDateLabel(value: string): string {
  const parsed = value ? new Date(value) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) {
    return "Completed screening";
  }
  return parsed.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function parseDateLabelMs(value: string): number {
  const label = String(value || "").trim();
  const match = label.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:,\s*(\d{4}))?/i);
  if (!match) return Number.NaN;

  const monthToken = String(match[1] || "").slice(0, 3).toLowerCase();
  const day = Number(match[2] || 0);
  const yearFromLabel = Number(match[3] || 0);
  const monthMap: Record<string, number> = {
    jan: 0,
    feb: 1,
    mar: 2,
    apr: 3,
    may: 4,
    jun: 5,
    jul: 6,
    aug: 7,
    sep: 8,
    oct: 9,
    nov: 10,
    dec: 11,
  };
  const monthIndex = monthMap[monthToken];
  if (!Number.isInteger(monthIndex) || !Number.isFinite(day) || day < 1 || day > 31) {
    return Number.NaN;
  }

  const year = Number.isFinite(yearFromLabel) && yearFromLabel > 0 ? yearFromLabel : new Date().getFullYear();
  return new Date(year, monthIndex, day).getTime();
}

function resolveCampaignScreeningDateMs(campaign: CampaignSummary): number {
  const rawCandidates = [
    campaign.deadTimeSlot?.screeningDateTime,
    campaign.screeningDateTime,
    campaign.campaignWindow?.endDate,
    campaign.campaignWindow?.startDate,
  ];

  for (const rawValue of rawCandidates) {
    const value = String(rawValue || "").trim();
    if (!value) continue;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }

  return parseDateLabelMs(campaign.dateWindowLabel);
}

function toChecklistItem(campaign: CampaignSummary): ScreeningChecklistItem {
  const dateMs = resolveCampaignScreeningDateMs(campaign);
  const movieTitle = String(campaign.selectedMovieTitle || campaign.choices?.[0]?.title || "Movie TBD").trim() || "Movie TBD";
  const matchingChoice = campaign.choices.find((choice) => String(choice.title || "").trim().toLowerCase() === movieTitle.toLowerCase());
  const posterUrl = String(matchingChoice?.posterUrl || campaign.choices?.[0]?.posterUrl || "").trim();
  const eventName = String(campaign.title || "Previous screening").trim() || "Previous screening";

  return {
    id: `screening-${campaign.id}`,
    campaignId: campaign.id,
    label: `${eventName} - ${movieTitle}`,
    eventName,
    movieTitle,
    posterUrl,
    dateLabel: Number.isFinite(dateMs)
      ? formatScreeningDateLabel(new Date(dateMs).toISOString())
      : (String(campaign.dateWindowLabel || "").trim() || "Completed screening"),
    market: String(campaign.market || "Community market").trim() || "Community market",
  };
}

function buildPreviousScreeningChecklist(campaigns: CampaignSummary[]): ScreeningChecklistItem[] {
  const nowMs = Date.now();

  return campaigns
    .filter((campaign) => {
      const status = String(campaign.status || "").trim().toLowerCase();
      return status !== "cancelled";
    })
    .map((campaign) => ({ campaign, screeningMs: resolveCampaignScreeningDateMs(campaign) }))
    .filter((row) => Number.isFinite(row.screeningMs) && row.screeningMs <= nowMs)
    .sort((a, b) => b.screeningMs - a.screeningMs)
    .map((row) => toChecklistItem(row.campaign));
}

const TIER_DEFS: Array<{ tier: RewardTier; label: string; points: number; description: string }> = [
  {
    tier: "popcorn_60",
    label: "Free Popcorn",
    points: 60,
    description: "Enjoy a free popcorn at an eligible ReelVotes screening.",
  },
  {
    tier: "discount5_140",
    label: "$5 Off Next ReelVotes Movie",
    points: 140,
    description: "Take $5 off your next eligible ReelVotes ticket.",
  },
  {
    tier: "ticket_280",
    label: "Free ReelVotes Movie Ticket",
    points: 280,
    description: "Claim a free ticket once verification requirements are met.",
  },
];

function emptyProfile(): RewardProfile {
  return {
    totalPoints: 0,
    verifiedPoints: 0,
    provisionalPoints: 0,
    pointsSpent: 0,
    availablePoints: 0,
    hasAttendedFirstScreening: false,
    verifiedItems: 0,
    provisionalItems: 0,
    pendingItems: 0,
    activeVoucherCount: 0,
    redeemedVoucherCount: 0,
    campaignVoteCount: 0,
    eventVoteCount: 0,
    totalVoteCount: 0,
    campaignMilestoneBonusPoints: 0,
    campaignMilestoneLabel: "",
    campaignMilestoneMinVotes: 0,
    emailSignupAwarded: false,
    emailSignupPoints: 0,
  };
}

function normalizeStatusLabel(status: LogStatus): string {
  if (status === "verified") return "Verified";
  if (status === "pending_verification") return "Pending Verification";
  return "Provisional";
}

function statusBadgeClass(status: LogStatus): string {
  if (status === "verified") return "border-emerald/30 bg-emerald/10 text-emerald";
  if (status === "pending_verification") return "border-amber-400/40 bg-amber-300/10 text-amber-300";
  return "border-line bg-paper text-ink-faint";
}

function toSafeInt(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function canonicalError(error: unknown): string {
  return String((error as any)?.message || "Something went wrong.");
}

function defaultScreeningForm(): ScreeningFormState {
  return {
    checked: false,
    isFirstScreening: false,
    guestCount: 0,
    notes: "",
    proofFile: null,
    proofFileName: "",
    proofUrl: "",
  };
}

interface AccountCampaignVote {
  campaignId: string;
  title: string;
  market: string;
  dateWindowLabel: string;
  status: string;
  href: string;
  subtitle: string;
}

export default function RewardsProgram({
  mode,
  accountCampaignVotes,
}: {
  mode: RewardsMode;
  accountCampaignVotes?: AccountCampaignVote[];
}) {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [summary, setSummary] = useState<RewardSummary>({
    profile: emptyProfile(),
    logs: [],
    campaignVotes: [],
    redemptions: [],
  });
  const [errorMessage, setErrorMessage] = useState("");
  const [successMessage, setSuccessMessage] = useState("");
  const [savingScreeningId, setSavingScreeningId] = useState("");
  const [redeemingTier, setRedeemingTier] = useState("");
  const [markingRedeemedId, setMarkingRedeemedId] = useState("");
  const [screeningChecklist, setScreeningChecklist] = useState<ScreeningChecklistItem[]>(DEFAULT_SCREENING_CHECKLIST);
  const [screeningForms, setScreeningForms] = useState<Record<string, ScreeningFormState>>({});

  const screeningLogsByRef = useMemo(() => {
    const map = new Map<string, RewardLog>();
    summary.logs.filter((log) => log.type === "screening").forEach((log) => {
      map.set(log.referenceId, log);
    });
    return map;
  }, [summary.logs]);

  const accountVoteHistory = useMemo(() => {
    const fromVotesTab = (accountCampaignVotes || []).map((vote) => ({
      id: vote.campaignId,
      title: vote.title,
      market: vote.market,
      dateWindowLabel: vote.dateWindowLabel,
      pointsBase: 10,
      href: vote.href,
      source: "campaign-movie-vote",
    }));

    const eventVotes = summary.campaignVotes
      .filter((vote) => String(vote.source || "") === "event-vote-email-match")
      .map((vote) => ({
        id: `event-${vote.id}`,
        title: vote.title || "Event vote",
        market: vote.market || "Community market",
        dateWindowLabel: vote.dateWindowLabel || "",
        pointsBase: 10,
        href: "/screenings#previous",
        source: "event-vote-email-match",
      }));

    return [...fromVotesTab, ...eventVotes];
  }, [accountCampaignVotes, summary.campaignVotes]);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => setUser(nextUser));
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (!user) {
      setSummary({ profile: emptyProfile(), logs: [], campaignVotes: [], redemptions: [] });
      setScreeningForms({});
      return;
    }

    refreshSummary();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid]);

  useEffect(() => {
    let cancelled = false;

    async function loadScreeningChecklist() {
      try {
        const campaigns = await getCampaignSummaries({ historicalVotesOnly: true });
        const nextChecklist = buildPreviousScreeningChecklist(campaigns);

        if (!cancelled) setScreeningChecklist(nextChecklist);
      } catch {
        if (!cancelled) setScreeningChecklist(DEFAULT_SCREENING_CHECKLIST);
      }
    }

    void loadScreeningChecklist();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const nextScreeningForms: Record<string, ScreeningFormState> = {};
    screeningChecklist.forEach((screening) => {
      const existing = screeningLogsByRef.get(screening.id);
      nextScreeningForms[screening.id] = {
        checked: Boolean(existing),
        isFirstScreening: existing?.isFirstScreening === true,
        guestCount: toSafeInt(existing?.guestCount || 0),
        notes: "",
        proofFile: null,
        proofFileName: "",
        proofUrl: existing?.proofUrl || "",
      };
    });
    setScreeningForms(nextScreeningForms);
  }, [screeningLogsByRef, screeningChecklist]);

  async function refreshSummary() {
    if (!user) return;
    setLoadingSummary(true);
    setErrorMessage("");
    try {
      const response: any = await rewardsGetMySummary({});
      const payload = response?.data || {};
      setSummary({
        profile: {
          ...emptyProfile(),
          ...(payload.profile || {}),
        },
        logs: Array.isArray(payload.logs) ? payload.logs : [],
        campaignVotes: Array.isArray(payload.campaignVotes) ? payload.campaignVotes : [],
        redemptions: Array.isArray(payload.redemptions) ? payload.redemptions : [],
      });
    } catch (error) {
      setErrorMessage(canonicalError(error));
    } finally {
      setLoadingSummary(false);
    }
  }

  async function handleSignIn() {
    setErrorMessage("");
    try {
      rememberPostAuthDestination(mode === "account" ? "/account" : "/rewards");
      await signInWithGoogle();
    } catch (error) {
      setErrorMessage(canonicalError(error));
    }
  }

  async function handleRedeem(tier: RewardTier) {
    if (!user) return;
    setRedeemingTier(tier);
    setErrorMessage("");
    setSuccessMessage("");
    try {
      const response: any = await rewardsRedeemVoucher({ rewardTier: tier });
      const payload = response?.data || {};
      setSummary({
        profile: { ...emptyProfile(), ...(payload.profile || {}) },
        logs: Array.isArray(payload.logs) ? payload.logs : [],
        campaignVotes: Array.isArray(payload.campaignVotes) ? payload.campaignVotes : [],
        redemptions: Array.isArray(payload.redemptions) ? payload.redemptions : [],
      });
      setSuccessMessage("Voucher created. Show the code at an eligible ReelVotes screening.");
    } catch (error) {
      setErrorMessage(canonicalError(error));
    } finally {
      setRedeemingTier("");
    }
  }

  async function handleMarkRedeemed(redemptionId: string) {
    setMarkingRedeemedId(redemptionId);
    setErrorMessage("");
    setSuccessMessage("");
    try {
      const response: any = await rewardsMarkVoucherRedeemed({ redemptionId });
      const payload = response?.data || {};
      setSummary({
        profile: { ...emptyProfile(), ...(payload.profile || {}) },
        logs: Array.isArray(payload.logs) ? payload.logs : [],
        campaignVotes: Array.isArray(payload.campaignVotes) ? payload.campaignVotes : [],
        redemptions: Array.isArray(payload.redemptions) ? payload.redemptions : [],
      });
      setSuccessMessage("Voucher marked as redeemed.");
    } catch (error) {
      setErrorMessage(canonicalError(error));
    } finally {
      setMarkingRedeemedId("");
    }
  }

  async function uploadProofIfNeeded(referenceId: string, file: File | null): Promise<{ proofUrl: string; proofPath: string }> {
    if (!user || !file) {
      return { proofUrl: "", proofPath: "" };
    }

    const safeName = file.name.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 120) || "proof";
    const objectPath = `reward-proofs/${user.uid}/${referenceId}/${Date.now()}-${safeName}`;
    const objectRef = storageRef(storage, objectPath);

    await new Promise<void>((resolve, reject) => {
      const task = uploadBytesResumable(objectRef, file, {
        contentType: file.type || "application/octet-stream",
      });
      task.on("state_changed", undefined, reject, () => resolve());
    });

    const proofUrl = await getDownloadURL(objectRef);
    return { proofUrl, proofPath: objectPath };
  }

  async function handleSaveScreening(screening: ScreeningChecklistItem) {
    if (!user) return;
    const form = screeningForms[screening.id] || defaultScreeningForm();

    setSavingScreeningId(screening.id);
    setErrorMessage("");
    setSuccessMessage("");
    try {
      const existing = screeningLogsByRef.get(screening.id);
      if (!form.checked && existing) {
        await rewardsDeleteHistoryLog({ logId: existing.id });
        await refreshSummary();
        setSuccessMessage(`${screening.label} removed from your history.`);
        return;
      }

      if (!form.checked) {
        setSuccessMessage(`No changes for ${screening.label}.`);
        return;
      }

      const uploaded = await uploadProofIfNeeded(screening.id, form.proofFile);
      await rewardsUpsertHistoryLog({
        type: "screening",
        referenceId: screening.id,
        label: screening.label,
        market: screening.market,
        isFirstScreening: form.isFirstScreening,
        guestCount: form.guestCount,
        notes: form.notes,
        proofUrl: uploaded.proofUrl || form.proofUrl || undefined,
        proofPath: uploaded.proofPath || undefined,
      });
      await refreshSummary();
      const hasProof = Boolean(uploaded.proofUrl || form.proofUrl);
      setSuccessMessage(
        hasProof
          ? `${screening.label} saved. We will verify your submission before points are added.`
          : `${screening.label} saved. No evidence provided, so we will verify ticket purchase with the theater before points are added.`,
      );
    } catch (error) {
      setErrorMessage(canonicalError(error));
    } finally {
      setSavingScreeningId("");
    }
  }

  function updateScreeningForm(referenceId: string, partial: Partial<ScreeningFormState>) {
    setScreeningForms((prev) => ({
      ...prev,
      [referenceId]: {
        ...(prev[referenceId] || defaultScreeningForm()),
        ...partial,
      },
    }));
  }

  function handleProofSelection(referenceId: string, event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0] || null;
    updateScreeningForm(referenceId, {
      proofFile: file,
      proofFileName: file ? file.name : "",
    });
  }

  const maxTierPoints = 280;
  const tierProgressPct = Math.min(100, (summary.profile.availablePoints / maxTierPoints) * 100);

  if (user === undefined) {
    return (
      <div className="rounded-2xl border border-line bg-paper p-6">
        <p className="text-sm text-ink-faint">Loading rewards…</p>
      </div>
    );
  }

  if (!user) {
    return (
      <section className="rounded-2xl border border-line bg-paper p-6">
        <h2 className="font-display text-2xl font-semibold text-ink">ReelVotes Rewards</h2>
        <p className="mt-2 text-sm text-ink-soft">Sign in to track points, verify activity, and redeem rewards.</p>
        <button
          type="button"
          onClick={handleSignIn}
          className="mt-5 rounded-full bg-marquee px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-marquee-dark"
        >
          Sign In
        </button>
        {errorMessage ? <p className="mt-3 text-xs text-red-600">{errorMessage}</p> : null}
      </section>
    );
  }

  if (mode === "rewards") {
    return (
      <section className="space-y-5">
        <article className="rounded-2xl border border-line bg-paper p-5">
          <h2 className="font-display text-2xl font-semibold text-ink">ReelVotes Rewards</h2>
          <p className="mt-2 text-sm text-ink-soft">
            Rewards are earned from voting and verified screening activity. Manage activity logs, verification uploads,
            and point updates in your account rewards section.
          </p>
          <div className="mt-4">
            <a
              href="/account#rewards-history"
              className="inline-flex items-center gap-2 rounded-full bg-marquee px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-marquee-dark"
            >
              Update points in Account Rewards
            </a>
          </div>
        </article>

        <article className="rounded-2xl border border-line bg-paper p-5">
          <h3 className="font-display text-xl font-semibold text-ink">How Points Work</h3>
          <ul className="mt-3 space-y-2 text-sm text-ink-soft">
            <li>Email signup: 10 pts once your signup email matches this account</li>
            <li>Vote activity: 10 pts per recorded vote entry</li>
            <li>Attend a screening: 50 pts per screening</li>
            <li>First ReelVotes screening bonus: +25 pts</li>
            <li>Bring guests: +40 pts for each verified guest ticket</li>
            <li>Vote milestones are non-stacking: highest tier applies (5 +20, 15 +60, 30 +120)</li>
          </ul>
        </article>

        <article className="rounded-2xl border border-line bg-paper p-5">
          <h3 className="font-display text-xl font-semibold text-ink">Reward Tiers</h3>
          <div className="mt-4 grid gap-3 md:grid-cols-3">
            {TIER_DEFS.map((tier) => (
              <div key={tier.tier} className="rounded-xl border border-line bg-cream p-4">
                <p className="text-sm font-semibold text-ink">{tier.label}</p>
                <p className="mt-1 text-xs text-ink-faint">{tier.points} pts</p>
                <p className="mt-2 text-xs text-ink-soft">{tier.description}</p>
              </div>
            ))}
          </div>
        </article>
      </section>
    );
  }

  return (
    <section className="space-y-5">
      <article className="rounded-2xl border border-line bg-paper p-5">
        <h2 className="font-display text-2xl font-semibold text-ink">ReelVotes Rewards</h2>
        <p className="mt-2 text-sm text-ink-soft">
          Earn points for voting on local screenings, showing up at the theater, and bringing your crew.
          Redeem points for snacks, ticket discounts, and free movies.
        </p>

        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-line bg-cream p-3">
            <p className="text-[11px] uppercase tracking-wide text-ink-faint">Available</p>
            <p className="mt-1 text-xl font-semibold text-ink">{summary.profile.availablePoints} pts</p>
          </div>
          <div className="rounded-xl border border-line bg-cream p-3">
            <p className="text-[11px] uppercase tracking-wide text-ink-faint">Verified</p>
            <p className="mt-1 text-xl font-semibold text-ink">{summary.profile.verifiedPoints} pts</p>
          </div>
          <div className="rounded-xl border border-line bg-cream p-3">
            <p className="text-[11px] uppercase tracking-wide text-ink-faint">Provisional</p>
            <p className="mt-1 text-xl font-semibold text-ink">{summary.profile.provisionalPoints} pts</p>
          </div>
          <div className="rounded-xl border border-line bg-cream p-3">
            <p className="text-[11px] uppercase tracking-wide text-ink-faint">Pending Verification</p>
            <p className="mt-1 text-xl font-semibold text-ink">{summary.profile.pendingItems}</p>
          </div>
        </div>

        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-line bg-cream p-3">
            <p className="text-[11px] uppercase tracking-wide text-ink-faint">Campaign Milestone Bonus</p>
            <p className="mt-1 text-lg font-semibold text-ink">+{summary.profile.campaignMilestoneBonusPoints} pts</p>
            <p className="mt-1 text-[11px] text-ink-faint">
              {summary.profile.campaignMilestoneLabel
                ? `${summary.profile.campaignMilestoneLabel} reached`
                : "No milestone reached yet"}
            </p>
          </div>
          <div className="rounded-xl border border-line bg-cream p-3">
            <p className="text-[11px] uppercase tracking-wide text-ink-faint">Email Signup Bonus</p>
            <p className="mt-1 text-lg font-semibold text-ink">
              {summary.profile.emailSignupAwarded ? `+${summary.profile.emailSignupPoints} pts` : "Not claimed"}
            </p>
            <p className="mt-1 text-[11px] text-ink-faint">
              {summary.profile.emailSignupAwarded ? "Email signup found" : "Sign up for updates to unlock this bonus"}
            </p>
          </div>
        </div>

        <div className="mt-4 rounded-xl border border-line bg-cream p-4">
          <div className="flex items-center justify-between text-xs text-ink-soft">
            <span>Progress toward Free ReelVotes Movie Ticket</span>
            <span>{summary.profile.availablePoints} / {maxTierPoints} pts</span>
          </div>
          <div className="mt-2 h-2 rounded-full bg-line">
            <div className="h-full rounded-full bg-marquee" style={{ width: `${tierProgressPct}%` }} />
          </div>
        </div>
      </article>

      <article className="rounded-2xl border border-line bg-paper p-5">
        <h3 className="font-display text-xl font-semibold text-ink">How Points Work</h3>
        <ul className="mt-3 space-y-2 text-sm text-ink-soft">
          <li>Email signup: 10 pts once your signup email matches this account</li>
          <li>First ReelVotes screening: 75 pts (includes +25 pt first-timer bonus)</li>
          <li>Attend a screening: 50 pts per screening</li>
          <li>Bring extra guests: +40 pts for each verified guest ticket</li>
          <li>Vote in a campaign: 10 pts per campaign</li>
          <li>Campaign vote milestones are non-stacking: only your highest tier bonus applies (5 votes +20, 15 votes +60, 30 votes +120 cap)</li>
          <li>Verify past activity: +25 bonus pts when confirmed via ticket/receipt or matched records</li>
          <li>Screening points are added after verification. If you skip proof upload, we verify with the theater first.</li>
        </ul>
      </article>

      <article className="rounded-2xl border border-line bg-paper p-5">
        <h3 className="font-display text-xl font-semibold text-ink">Rewards</h3>
        <div className="mt-4 grid gap-3 md:grid-cols-3">
          {TIER_DEFS.map((tier) => {
            const canRedeem = summary.profile.availablePoints >= tier.points;
            const needsVerified = tier.tier === "ticket_280" && summary.profile.verifiedPoints < tier.points;
            return (
              <div key={tier.tier} className="rounded-xl border border-line bg-cream p-4">
                <p className="text-sm font-semibold text-ink">{tier.label}</p>
                <p className="mt-1 text-xs text-ink-faint">{tier.points} pts</p>
                <p className="mt-2 text-xs text-ink-soft">{tier.description}</p>
                <button
                  type="button"
                  disabled={redeemingTier === tier.tier || !canRedeem || needsVerified}
                  onClick={() => handleRedeem(tier.tier)}
                  className="mt-3 rounded-full bg-marquee px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-marquee-dark disabled:opacity-50"
                >
                  {redeemingTier === tier.tier ? "Redeeming..." : "Redeem"}
                </button>
                {needsVerified ? <p className="mt-2 text-[11px] text-amber-300">Verified points required for this tier.</p> : null}
              </div>
            );
          })}
        </div>
        <p className="mt-3 text-xs text-ink-faint">
          Rewards apply to eligible ReelVotes screenings and may be subject to availability, verification, and per-event limits.
        </p>
      </article>

      <article className="rounded-2xl border border-line bg-paper p-5">
        <div className="flex items-center justify-between">
          <h3 className="font-display text-xl font-semibold text-ink">Vouchers</h3>
          <span className="text-xs text-ink-faint">{summary.redemptions.length} total</span>
        </div>

        {summary.redemptions.length === 0 ? (
          <p className="mt-3 text-sm text-ink-soft">No vouchers yet. Redeem points to generate your first voucher code.</p>
        ) : (
          <div className="mt-3 space-y-2">
            {summary.redemptions.map((voucher) => (
              <div key={voucher.id} className="rounded-xl border border-line bg-cream p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-semibold text-ink">{voucher.rewardLabel || voucher.rewardTier}</p>
                    <p className="text-xs text-ink-faint">Code: {voucher.code} • {voucher.pointsSpent} pts</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${voucher.status === "active" ? "border-emerald/30 bg-emerald/10 text-emerald" : "border-line bg-paper text-ink-faint"}`}>
                      {voucher.status}
                    </span>
                    {voucher.status === "active" ? (
                      <button
                        type="button"
                        disabled={markingRedeemedId === voucher.id}
                        onClick={() => handleMarkRedeemed(voucher.id)}
                        className="rounded-full border border-line px-2.5 py-1 text-[10px] font-semibold text-ink-soft transition-colors hover:text-marquee disabled:opacity-50"
                      >
                        {markingRedeemedId === voucher.id ? "Saving..." : "Mark redeemed"}
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </article>

      <article className="rounded-2xl border border-line bg-paper p-5">
        <h3 className="font-display text-xl font-semibold text-ink">Rewards Activity</h3>
        <p className="mt-2 text-sm text-ink-soft">
          Screening attendance can be self-logged here and then move from provisional to verified points after review.
        </p>

        {mode === "account" ? (
          <div className="mt-5 rounded-xl border border-line bg-cream p-4">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold text-ink">Vote history (campaigns + events)</h4>
              <span className="text-xs text-ink-faint">
                {accountVoteHistory.length} votes • +{accountVoteHistory.length * 10} pts
              </span>
            </div>
            {accountVoteHistory.length === 0 ? (
              <p className="mt-3 text-xs text-ink-soft">
                No vote history found yet. Vote in campaigns or event ballots and this updates automatically.
              </p>
            ) : (
              <div className="mt-3 space-y-2">
                {accountVoteHistory.map((vote) => (
                  <a key={vote.id} href={vote.href} className="block rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink-soft transition-colors hover:border-marquee">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="font-semibold text-ink">{vote.title || "Campaign"}</p>
                        <p className="text-[11px] text-ink-faint">{vote.market || "Community market"}{vote.dateWindowLabel ? ` • ${vote.dateWindowLabel}` : ""}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-[11px] font-semibold text-emerald">+{vote.pointsBase} pts</p>
                        <p className="text-[10px] text-ink-faint">{vote.source === "event-vote-email-match" ? "From event vote email match" : "From Votes tab"}</p>
                      </div>
                    </div>
                  </a>
                ))}
              </div>
            )}
          </div>
        ) : null}

        <div className="mt-4 rounded-xl border border-line bg-cream p-4">
            <h4 className="text-sm font-semibold text-ink">Screening checklist</h4>
            <p className="mt-2 text-xs text-ink-faint">
              This list mirrors the Previous screenings tab. Add your screening activity here and it will flow through the provisional to verified rewards process.
            </p>
            {screeningChecklist.length === 0 ? (
              <p className="mt-3 rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink-soft">
                No previous screenings are available yet.
              </p>
            ) : (
            <div className="mt-3 max-h-[34rem] space-y-3 overflow-y-auto pr-1">
              {screeningChecklist.map((screening) => {
                const form = screeningForms[screening.id] || defaultScreeningForm();
                const existing = screeningLogsByRef.get(screening.id);
                const potentialPoints = 50 + (form.isFirstScreening ? 25 : 0);
                const potentialGuestVerified = form.guestCount * 40;
                return (
                  <div key={screening.id} className="min-h-[22rem] rounded-lg border border-line bg-paper p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-3">
                        {screening.posterUrl ? (
                          <img
                            src={screening.posterUrl}
                            alt={`${screening.movieTitle} poster`}
                            loading="lazy"
                            className="h-14 w-10 shrink-0 rounded object-cover"
                          />
                        ) : null}
                        <label className="flex min-w-0 items-center gap-2 text-sm font-semibold text-ink">
                          <input
                            type="checkbox"
                            checked={form.checked}
                            onChange={(event) => updateScreeningForm(screening.id, { checked: event.target.checked })}
                          />
                          <span className="min-w-0">
                            <span className="block truncate">{screening.eventName}</span>
                            <span className="block truncate text-xs font-medium text-ink-soft">{screening.movieTitle}</span>
                          </span>
                        </label>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-ink-faint">{screening.dateLabel}</span>
                        {existing ? (
                          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${statusBadgeClass(existing.status)}`}>
                            {normalizeStatusLabel(existing.status)}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="mt-3 grid gap-2 sm:grid-cols-2">
                      <label className="rounded-lg border border-line bg-cream px-3 py-2 text-xs text-ink-soft">
                        <span className="block">First ReelVotes screening?</span>
                        <select
                          value={form.isFirstScreening ? "yes" : "no"}
                          onChange={(event) => updateScreeningForm(screening.id, { isFirstScreening: event.target.value === "yes" })}
                          className="mt-1 w-full rounded-md border border-line bg-paper px-2 py-1 text-xs text-ink"
                        >
                          <option value="no">No</option>
                          <option value="yes">Yes</option>
                        </select>
                      </label>

                      <label className="rounded-lg border border-line bg-cream px-3 py-2 text-xs text-ink-soft">
                        <span className="block">Guests brought (verified bonus)</span>
                        <select
                          value={String(form.guestCount)}
                          onChange={(event) => updateScreeningForm(screening.id, { guestCount: toSafeInt(event.target.value) })}
                          className="mt-1 w-full rounded-md border border-line bg-paper px-2 py-1 text-xs text-ink"
                        >
                          <option value="0">0</option>
                          <option value="1">1</option>
                          <option value="2">2</option>
                          <option value="3">3</option>
                          <option value="4">4</option>
                          <option value="5">5+</option>
                        </select>
                      </label>
                    </div>

                    <label className="mt-2 block rounded-lg border border-line bg-cream px-3 py-2 text-xs text-ink-soft">
                      <span className="block">Optional notes</span>
                      <textarea
                        value={form.notes}
                        onChange={(event) => updateScreeningForm(screening.id, { notes: event.target.value.slice(0, 300) })}
                        className="mt-1 w-full rounded-md border border-line bg-paper px-2 py-1 text-xs text-ink"
                        rows={2}
                        placeholder="Anything helpful for verification"
                      />
                    </label>

                    <label className="mt-2 block rounded-lg border border-line bg-cream px-3 py-2 text-xs text-ink-soft">
                      <span className="block">Upload proof (ticket, receipt, confirmation)</span>
                      <input
                        type="file"
                        accept="image/*,application/pdf"
                        onChange={(event) => handleProofSelection(screening.id, event)}
                        className="mt-1 w-full text-xs"
                      />
                      <span className="mt-1 block text-[11px] text-ink-faint">No upload? We will verify ticket purchase with the theater before points are added.</span>
                      {form.proofFileName ? <span className="mt-1 block text-[11px] text-ink-faint">Selected: {form.proofFileName}</span> : null}
                      {!form.proofFileName && form.proofUrl ? <span className="mt-1 block text-[11px] text-ink-faint">Proof already attached</span> : null}
                    </label>

                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-faint">
                      <span>Provisional preview: +{potentialPoints} pts</span>
                      <span>Guest bonus when verified: +{potentialGuestVerified} pts</span>
                    </div>

                    <button
                      type="button"
                      disabled={savingScreeningId === screening.id}
                      onClick={() => handleSaveScreening(screening)}
                      className="mt-3 rounded-full bg-marquee px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-marquee-dark disabled:opacity-60"
                    >
                      {savingScreeningId === screening.id ? "Saving..." : "Save Activity"}
                    </button>
                  </div>
                );
              })}
            </div>
            )}
        </div>
      </article>

      {loadingSummary ? <p className="text-xs text-ink-faint">Refreshing rewards…</p> : null}
      {successMessage ? <p className="rounded-lg border border-emerald/30 bg-emerald/10 px-3 py-2 text-xs text-emerald">{successMessage}</p> : null}
      {errorMessage ? <p className="rounded-lg border border-red-300/30 bg-red-900/20 px-3 py-2 text-xs text-red-200">{errorMessage}</p> : null}
    </section>
  );
}
