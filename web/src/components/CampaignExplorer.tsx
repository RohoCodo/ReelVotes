import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type TouchEvent as ReactTouchEvent, type UIEvent } from "react";
import { createPortal } from "react-dom";
import type { User } from "firebase/auth";
import { collection, deleteDoc, doc, onSnapshot, setDoc } from "firebase/firestore";
import { DayPicker, type DateRange } from "react-day-picker";
import "react-day-picker/dist/style.css";
import { getCampaignSummaries, rankCampaignChoices, type CampaignSummary } from "../lib/campaigns";
import { calculateInterestThreshold } from "../lib/campaign-policy";
import {
  adminGetCampaignAvailability,
  adminSetCampaignStatus,
  createReservationSetup,
  getPostVoteExperimentMetrics,
  logPostVoteExperimentEvent,
  rewardsAdminSetScreeningOutcome,
  submitScreeningAvailability,
  updateCampaignMovies,
  upsertCampaignMovieVote,
  upsertCampaignSupport,
} from "../lib/firebase";
import { db } from "../lib/firebase";
import ReservePaymentModal from "./ReservePaymentModal";
import ScreeningAvailabilityModal, { type AvailabilityPayload } from "./ScreeningAvailabilityModal";
import {
  auth,
  isPopupSignInCancellation,
  onAuthStateChanged,
  signInWithGoogle,
  waitForSignedInUser,
} from "../lib/firebase-auth";
import { dbLite } from "../lib/firebase-lite";
import { getMovieMetadataByTitle } from "../lib/tmdb";

const PENDING_CAMPAIGN_VOTE_KEY = "reelvotes:pending-campaign-vote";
const LOCAL_BOOKMARKS_KEY_PREFIX = "reelvotes:local-bookmarks:";
const VOTE_SUCCESS_AB_TEST_KEY = "reelvotes:ab:post-vote-invite:v1";

type PendingCampaignVote = {
  campaignId: string;
  campaignMovieId: string;
  createdAt: number;
};

type VoteSuccessVariant = "control_a" | "variant_b";

interface PostVoteExperimentSummary {
  testId: string;
  sinceDays: number;
  scannedEvents: number;
  totals: {
    impressions: number;
    inviteClicks: number;
    dismisses: number;
  };
  variants: {
    control_a: {
      impression: number;
      invite_click: number;
      dismiss: number;
      inviteClickRate: number;
      dismissRate: number;
    };
    variant_b: {
      impression: number;
      invite_click: number;
      dismiss: number;
      inviteClickRate: number;
      dismissRate: number;
    };
  };
  lift: {
    inviteClickRateDelta: number;
    inviteClickRateDeltaPct: number;
  };
}

const ADMIN_EMAILS = new Set([
  "rohan@reelvotes.com",
]);

const adminStatusOptions = [
  "active",
  "theater-check",
  "movie-available",
  "scheduled",
  "confirmed",
  "suspended",
  "expired",
  "cancelled",
  "archived",
] as const;

const statusLabel: Record<string, string> = {
  draft: "Draft",
  active: "Active",
  "licensing-pending": "Licensing not confirmed",
  "theater-check": "Theater checking availability",
  "movie-available": "Movie availability confirmed",
  tipped: "Tipped",
  scheduled: "Scheduled",
  confirmed: "Screening confirmed",
  screening: "Screening in progress",
  completed: "Completed",
  suspended: "Suspended",
  expired: "Expired",
  cancelled: "Cancelled",
  archived: "Archived",
};

const statusTone: Record<string, string> = {
  draft: "border-line text-ink-faint",
  active: "border-marquee/30 text-marquee",
  "licensing-pending": "border-line text-ink-faint",
  "theater-check": "border-gold/35 text-rose",
  "movie-available": "border-emerald/40 text-emerald",
  tipped: "border-gold/40 text-rose",
  scheduled: "border-emerald/40 text-emerald",
  confirmed: "border-emerald/40 text-emerald",
  screening: "border-emerald/40 text-emerald",
  completed: "border-emerald/40 text-emerald",
  suspended: "border-red-300/40 text-red-300",
  expired: "border-line text-ink-faint",
  cancelled: "border-line text-ink-faint",
  archived: "border-line text-ink-faint",
};

function isShareCancellation(error: unknown): boolean {
  const name = String((error as any)?.name || "").toLowerCase();
  const message = String((error as any)?.message || "").toLowerCase();
  return name === "aborterror" || message.includes("share canceled") || message.includes("share cancelled");
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to the legacy copy path below.
    }
  }

  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const copied = document.execCommand("copy");
    document.body.removeChild(textarea);
    return copied;
  } catch {
    return false;
  }
}

function meter(value: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((value / total) * 100)));
}

function campaignHandle(slug: string): string {
  return String(slug || "campaign")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24) || "campaign";
}

function canonicalizeEmail(email: string): string {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized.includes("@")) return normalized;
  const [localPart, domainPart] = normalized.split("@");
  const canonicalLocalPart = String(localPart || "").split("+")[0];
  return `${canonicalLocalPart}@${String(domainPart || "")}`;
}

function isPermissionDeniedError(error: unknown): boolean {
  const code = String((error as any)?.code || "").toLowerCase();
  const message = String((error as any)?.message || "").toLowerCase();
  return code.includes("permission-denied") || message.includes("insufficient permissions");
}

function localBookmarksStorageKey(uid: string): string {
  return `${LOCAL_BOOKMARKS_KEY_PREFIX}${String(uid || "anon").trim() || "anon"}`;
}

function readLocalBookmarksByUser(uid: string): Record<string, boolean> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(localBookmarksStorageKey(uid));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const next: Record<string, boolean> = {};
    Object.entries(parsed).forEach(([campaignId, value]) => {
      if (value) next[String(campaignId)] = true;
    });
    return next;
  } catch {
    return {};
  }
}

function writeLocalBookmarksByUser(uid: string, bookmarksById: Record<string, boolean>) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(localBookmarksStorageKey(uid), JSON.stringify(bookmarksById));
  } catch {
    // Ignore storage write failures.
  }
}

function parseLegacyEventIdFromCampaignId(campaignId: string): string | null {
  const raw = String(campaignId || "").trim();
  const prefix = "legacy_vote_";
  if (!raw.startsWith(prefix)) return null;
  const eventId = raw.slice(prefix.length).trim();
  return eventId || null;
}

function rankBadgeClass(rank: number): string {
  if (rank === 1) return "bg-marquee/90 text-white";
  if (rank === 2) return "bg-gold/80 text-ink";
  return "bg-ink/75 text-cream";
}

function availabilityLabel(status: CampaignSummary["choices"][number]["availabilityStatus"]): string {
  if (status === "available") return "Available";
  if (status === "unavailable") return "Unavailable";
  if (status === "awaiting-theater-check") return "Awaiting theater check";
  return "Not checked";
}

function availabilityClass(status: CampaignSummary["choices"][number]["availabilityStatus"]): string {
  if (status === "available") return "bg-emerald-soft/60 text-emerald";
  if (status === "unavailable") return "bg-red-100 text-red-500";
  if (status === "awaiting-theater-check") return "bg-gold/25 text-rose";
  return "bg-paper text-ink-faint";
}

function availabilityTagText(status: CampaignSummary["choices"][number]["availabilityStatus"]): string {
  if (status === "available") return "Checked • Available";
  if (status === "unavailable") return "Checked • Unavailable";
  if (status === "awaiting-theater-check") return "Checking";
  return "Not checked";
}

function rightsTagText(status: CampaignSummary["status"]): string {
  if (status === "active" || status === "licensing-pending") return "Rights Pending";
  return "Confirmed";
}

function rightsTagClass(status: CampaignSummary["status"]): string {
  if (status === "active" || status === "licensing-pending") return "border-gold/35 bg-gold/10 text-rose";
  return "border-emerald/35 bg-emerald/10 text-emerald";
}

function rightsInfoMessage(status: CampaignSummary["status"]): string {
  if (status === "active" || status === "licensing-pending") {
    return "Rights pending: we are confirming licensing and theater availability for the leading title.";
  }
  if (status === "theater-check") {
    return "Rights check in progress: theater availability and licensing are being verified now.";
  }
  if (status === "movie-available") {
    return "Rights confirmed: the leading title is available for scheduling.";
  }
  return "Rights status updates as the campaign moves from voting to theater confirmation.";
}

const RESERVE_INFO_MESSAGE = "Reserving is a pledge toward the licensing fee ($15 minimum, more if you want to push it over the top). Your card is saved now and only charged once total pledges cover the fee and the screening is confirmed — if the goal isn't reached, you're never charged.";

function InfoHoverIcon({
  label,
  message,
  className = "",
}: {
  label: string;
  message: string;
  className?: string;
}) {
  const [isHoverOpen, setIsHoverOpen] = useState(false);
  const [isPinnedOpen, setIsPinnedOpen] = useState(false);
  const [tooltipStyle, setTooltipStyle] = useState<CSSProperties | null>(null);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const isOpen = isHoverOpen || isPinnedOpen;

  useEffect(() => {
    if (!isPinnedOpen || typeof window === "undefined") return;

    const handlePointerDown = (event: PointerEvent) => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const target = event.target as Node | null;
      if (target && anchor.contains(target)) return;
      setIsPinnedOpen(false);
      setIsHoverOpen(false);
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setIsPinnedOpen(false);
      setIsHoverOpen(false);
    };

    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleEscape);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleEscape);
    };
  }, [isPinnedOpen]);

  useEffect(() => {
    if (!isOpen || typeof window === "undefined") return;

    const updateTooltipPosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;

      const rect = anchor.getBoundingClientRect();
      const viewportWidth = window.innerWidth || 0;
      const tooltipWidth = 224;
      const gutter = 8;
      const maxLeft = Math.max(gutter, viewportWidth - tooltipWidth - gutter);
      const left = Math.max(gutter, Math.min(rect.right - tooltipWidth, maxLeft));
      // Always anchor tooltip above the info icon.
      setTooltipStyle({
        left,
        top: rect.top - gutter,
        transform: "translateY(-100%)",
      });
    };

    updateTooltipPosition();
    window.addEventListener("resize", updateTooltipPosition);
    window.addEventListener("scroll", updateTooltipPosition, true);

    return () => {
      window.removeEventListener("resize", updateTooltipPosition);
      window.removeEventListener("scroll", updateTooltipPosition, true);
    };
  }, [isOpen]);

  return (
    <span
      className={`relative inline-flex ${className}`}
      onMouseEnter={() => setIsHoverOpen(true)}
      onMouseLeave={() => setIsHoverOpen(false)}
    >
      <button
        ref={anchorRef}
        type="button"
        aria-label={label}
        aria-expanded={isOpen}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setIsPinnedOpen((prev) => !prev);
        }}
        className="inline-flex h-7 w-7 items-center justify-center rounded-full border border-line text-[11px] font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
      >
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 10v6" />
          <circle cx="12" cy="7.2" r="1" fill="currentColor" stroke="none" />
        </svg>
      </button>
      {isOpen && tooltipStyle && typeof document !== "undefined"
        ? createPortal(
            <span
              className="pointer-events-none fixed z-[200] block w-56 whitespace-normal border border-line bg-paper px-2.5 py-2 text-left text-[11px] leading-relaxed text-ink-soft shadow-lg"
              style={tooltipStyle}
            >
              {message}
            </span>,
            document.body,
          )
        : null}
    </span>
  );
}

type BookmarkedCampaignRecord = {
  campaignId: string;
  slug: string;
  title: string;
  market: string;
  dateWindowLabel: string;
  status: CampaignSummary["status"];
  bookmarkedAtMs: number;
};

function comparableTitle(value: string): string {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTheaterNameForDisplay(name: string): string {
  const cleaned = String(name || "").trim();
  if (cleaned.toLowerCase().includes("new parkway")) {
    return "The New Parkway Theater";
  }
  return cleaned;
}

function getDisplayTheaterName(campaign: CampaignSummary): string {
  const theater =
    String(campaign.deadTimeSlot?.theaterName || "").trim() ||
    String(campaign.preferredTheaters?.[0] || "").trim();
  return normalizeTheaterNameForDisplay(theater);
}

function campaignTitleWithTheater(campaign: CampaignSummary): string {
  const title = String(campaign.title || "").trim();
  const theater = getDisplayTheaterName(campaign);
  if (!theater) return title;
  const existingMarker = `@ ${theater}`.toLowerCase();
  if (title.toLowerCase().includes(existingMarker)) return title;
  return `${title} @ ${theater}`;
}

function campaignTitleWithoutTheater(campaign: CampaignSummary): string {
  const rawTitle = String(campaign.title || "").trim();
  const theater = getDisplayTheaterName(campaign);
  if (!rawTitle || !theater) return rawTitle;

  const suffix = `@ ${theater}`;
  const lowerRaw = rawTitle.toLowerCase();
  const lowerSuffix = suffix.toLowerCase();
  if (lowerRaw.endsWith(lowerSuffix)) {
    return rawTitle.slice(0, rawTitle.length - suffix.length).trim();
  }

  return rawTitle;
}

function toDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function campaignDateKey(campaign: CampaignSummary): string {
  const rawCandidates = [
    campaign.campaignWindow?.startDate,
    campaign.deadTimeSlot?.screeningDateTime,
    campaign.screeningDateTime,
  ];

  for (const rawValue of rawCandidates) {
    const value = String(rawValue || "").trim();
    if (!value) continue;

    // Prefer direct yyyy-mm-dd values when present.
    const dateOnlyMatch = value.match(/^(\d{4}-\d{2}-\d{2})/);
    if (dateOnlyMatch) {
      return dateOnlyMatch[1];
    }

    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return toDateKey(parsed);
    }
  }

  // Fallback for labels like "Oct 27 @ 9 pm ..." used by legacy records.
  const label = String(campaign.dateWindowLabel || "").trim();
  const monthDayMatch = label.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:,\s*(\d{4}))?/i);
  if (monthDayMatch) {
    const monthToken = String(monthDayMatch[1] || "").slice(0, 3).toLowerCase();
    const day = Number(monthDayMatch[2] || 0);
    const yearFromLabel = Number(monthDayMatch[3] || 0);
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
    if (Number.isInteger(monthIndex) && Number.isFinite(day) && day >= 1 && day <= 31) {
      const inferredYear = Number.isFinite(yearFromLabel) && yearFromLabel > 0 ? yearFromLabel : new Date().getFullYear();
      const parsed = new Date(inferredYear, monthIndex, day);
      if (!Number.isNaN(parsed.getTime())) {
        return toDateKey(parsed);
      }
    }
  }

  return "";
}

function screeningDateKeyForTabFilter(campaign: CampaignSummary): string {
  // For Screenings tabs, classify by the actual screening datetime first.
  const rawCandidates = [
    campaign.deadTimeSlot?.screeningDateTime,
    campaign.screeningDateTime,
    campaign.campaignWindow?.endDate,
    campaign.campaignWindow?.startDate,
  ];

  for (const rawValue of rawCandidates) {
    const value = String(rawValue || "").trim();
    if (!value) continue;

    const dateOnlyMatch = value.match(/^(\d{4}-\d{2}-\d{2})/);
    if (dateOnlyMatch) {
      return dateOnlyMatch[1];
    }

    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return toDateKey(parsed);
    }
  }

  // Fallback: parse human-readable labels such as "Oct 27 @ 9 pm ...".
  const label = String(campaign.dateWindowLabel || "").trim();
  if (label) {
    const monthDayMatch = label.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:,\s*(\d{4}))?/i);
    if (monthDayMatch) {
      const monthToken = String(monthDayMatch[1] || "").slice(0, 3).toLowerCase();
      const day = Number(monthDayMatch[2] || 0);
      const yearFromLabel = Number(monthDayMatch[3] || 0);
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
      if (Number.isInteger(monthIndex) && Number.isFinite(day) && day >= 1 && day <= 31) {
        const now = new Date();
        const inferredYear = Number.isFinite(yearFromLabel) && yearFromLabel > 0 ? yearFromLabel : now.getFullYear();
        const parsed = new Date(inferredYear, monthIndex, day);
        if (!Number.isNaN(parsed.getTime())) {
          return toDateKey(parsed);
        }
      }
    }
  }

  return "";
}

function formatRangeLabel(range: DateRange | undefined): string {
  if (!range?.from && !range?.to) return "Dates";
  const formatter = new Intl.DateTimeFormat(undefined, {month: "short", day: "numeric"});
  if (range?.from && !range?.to) {
    return formatter.format(range.from);
  }
  if (range?.from && range?.to) {
    return `${formatter.format(range.from)} - ${formatter.format(range.to)}`;
  }
  return "Dates";
}

function rememberPendingCampaignVote(campaignId: string, campaignMovieId: string) {
  if (typeof window === "undefined") return;
  try {
    const payload: PendingCampaignVote = {
      campaignId: String(campaignId || "").trim(),
      campaignMovieId: String(campaignMovieId || "").trim(),
      createdAt: Date.now(),
    };

    if (!payload.campaignId || !payload.campaignMovieId) return;
    window.sessionStorage.setItem(PENDING_CAMPAIGN_VOTE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage failures.
  }
}

function readPendingCampaignVote(): PendingCampaignVote | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(PENDING_CAMPAIGN_VOTE_KEY);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as Partial<PendingCampaignVote> | null;
    const campaignId = String(parsed?.campaignId || "").trim();
    const campaignMovieId = String(parsed?.campaignMovieId || "").trim();
    const createdAt = Number(parsed?.createdAt || 0);

    if (!campaignId || !campaignMovieId) return null;
    if (!Number.isFinite(createdAt) || Date.now() - createdAt > 30 * 60 * 1000) {
      clearPendingCampaignVote();
      return null;
    }

    return { campaignId, campaignMovieId, createdAt };
  } catch {
    return null;
  }
}

function clearPendingCampaignVote() {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(PENDING_CAMPAIGN_VOTE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

function hashToUInt32(value: string): number {
  let h = 2166136261;
  const s = String(value || "");
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function chooseVariantFromSeed(seed: string): VoteSuccessVariant {
  const hash = hashToUInt32(seed);
  return hash % 2 === 0 ? "control_a" : "variant_b";
}

function resolveVoteSuccessVariant(seedHint: string): VoteSuccessVariant {
  if (typeof window === "undefined") return "control_a";

  try {
    const existing = String(window.localStorage.getItem(VOTE_SUCCESS_AB_TEST_KEY) || "").trim();
    if (existing === "control_a" || existing === "variant_b") {
      return existing;
    }

    const seed = seedHint || `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const chosen = chooseVariantFromSeed(seed);
    window.localStorage.setItem(VOTE_SUCCESS_AB_TEST_KEY, chosen);
    return chosen;
  } catch {
    return chooseVariantFromSeed(seedHint || "fallback");
  }
}

async function trackVoteModalExperimentEvent(eventName: "impression" | "invite_click" | "dismiss", payload: {
  variant: VoteSuccessVariant;
  campaignId: string;
}) {
  if (typeof window === "undefined") return;
  const eventPayload = {
    event: "post_vote_modal_ab_test",
    ab_test: "post_vote_invite_v1",
    ab_event: eventName,
    variant: payload.variant,
    campaign_id: payload.campaignId,
  };

  const dataLayer = (window as any).dataLayer;
  if (Array.isArray(dataLayer)) {
    dataLayer.push(eventPayload);
  }

  try {
    await logPostVoteExperimentEvent({
      eventName,
      variant: payload.variant,
      campaignId: payload.campaignId,
    });
  } catch (error) {
    console.warn("Could not persist post-vote A/B event:", error);
  }
}

function percentFromRatio(value: number): string {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return "0.0%";
  return `${(n * 100).toFixed(1)}%`;
}

function AdminPostVoteExperimentMetrics({
  adminEmail,
  visible,
}: {
  adminEmail: string;
  visible: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<PostVoteExperimentSummary | null>(null);

  const loadMetrics = useCallback(async () => {
    if (!visible || !adminEmail) return;
    setLoading(true);
    setError("");
    try {
      const response: any = await getPostVoteExperimentMetrics({ adminEmail, sinceDays: 30 });
      const data = response?.data?.summary || null;
      setSummary(data);
    } catch (err: any) {
      console.error("Could not load post-vote experiment metrics:", err);
      setError(String(err?.message || "Could not load experiment metrics."));
    } finally {
      setLoading(false);
    }
  }, [visible, adminEmail]);

  useEffect(() => {
    void loadMetrics();
  }, [loadMetrics]);

  if (!visible) return null;

  return (
    <section className="mb-4 rounded-2xl border border-line bg-cream p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Experiment Dashboard</p>
          <h3 className="mt-1 font-display text-lg font-semibold text-ink">Post-vote Invite A/B Test (30d)</h3>
        </div>
        <button
          type="button"
          onClick={() => {
            void loadMetrics();
          }}
          className="rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
        >
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}

      {summary && !error && (
        <>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded-xl border border-line bg-paper p-3">
              <p className="text-[11px] uppercase tracking-wide text-ink-faint">Impressions</p>
              <p className="mt-1 font-display text-xl font-semibold text-ink">{summary.totals.impressions}</p>
            </div>
            <div className="rounded-xl border border-line bg-paper p-3">
              <p className="text-[11px] uppercase tracking-wide text-ink-faint">Invite clicks</p>
              <p className="mt-1 font-display text-xl font-semibold text-ink">{summary.totals.inviteClicks}</p>
            </div>
            <div className="rounded-xl border border-line bg-paper p-3">
              <p className="text-[11px] uppercase tracking-wide text-ink-faint">Dismisses</p>
              <p className="mt-1 font-display text-xl font-semibold text-ink">{summary.totals.dismisses}</p>
            </div>
            <div className="rounded-xl border border-line bg-paper p-3">
              <p className="text-[11px] uppercase tracking-wide text-ink-faint">CTR lift (B vs A)</p>
              <p className={`mt-1 font-display text-xl font-semibold ${summary.lift.inviteClickRateDeltaPct >= 0 ? "text-emerald" : "text-red-600"}`}>
                {summary.lift.inviteClickRateDeltaPct >= 0 ? "+" : ""}{summary.lift.inviteClickRateDeltaPct.toFixed(2)}%
              </p>
            </div>
          </div>

          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[520px] border-collapse text-sm">
              <thead>
                <tr className="border-b border-line text-left text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                  <th className="pb-2 pr-3">Variant</th>
                  <th className="pb-2 pr-3">Impressions</th>
                  <th className="pb-2 pr-3">Invite clicks</th>
                  <th className="pb-2 pr-3">Invite CTR</th>
                  <th className="pb-2">Dismiss rate</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-b border-line-soft">
                  <td className="py-2.5 pr-3 font-semibold text-ink">Control A</td>
                  <td className="py-2.5 pr-3 text-ink-soft">{summary.variants.control_a.impression}</td>
                  <td className="py-2.5 pr-3 text-ink-soft">{summary.variants.control_a.invite_click}</td>
                  <td className="py-2.5 pr-3 text-ink-soft">{percentFromRatio(summary.variants.control_a.inviteClickRate)}</td>
                  <td className="py-2.5 text-ink-soft">{percentFromRatio(summary.variants.control_a.dismissRate)}</td>
                </tr>
                <tr>
                  <td className="py-2.5 pr-3 font-semibold text-ink">Variant B</td>
                  <td className="py-2.5 pr-3 text-ink-soft">{summary.variants.variant_b.impression}</td>
                  <td className="py-2.5 pr-3 text-ink-soft">{summary.variants.variant_b.invite_click}</td>
                  <td className="py-2.5 pr-3 text-ink-soft">{percentFromRatio(summary.variants.variant_b.inviteClickRate)}</td>
                  <td className="py-2.5 text-ink-soft">{percentFromRatio(summary.variants.variant_b.dismissRate)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </>
      )}

      {!summary && !loading && !error && (
        <p className="mt-3 text-sm text-ink-soft">No metrics yet. Events will appear after post-vote modal activity.</p>
      )}
    </section>
  );
}

interface AvailabilityDateSummary {
  date: string;
  voters: number;
  afternoon: number;
  evening: number;
  night: number;
}

const AVAILABILITY_BUCKETS: Array<{ key: "afternoon" | "evening" | "night"; label: string }> = [
  { key: "afternoon", label: "Aft" },
  { key: "evening", label: "Eve" },
  { key: "night", label: "Night" },
];

function formatAvailabilityDay(dateKey: string): string {
  const parsed = new Date(`${dateKey}T12:00:00`);
  if (Number.isNaN(parsed.getTime())) return dateKey;
  return parsed.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

// Admin-only, on-demand heatmap of voter screening availability for a
// campaign (data collected by ScreeningAvailabilityModal after votes).
function AdminAvailabilitySummary({ campaignId }: { campaignId: string }) {
  const [phase, setPhase] = useState<"idle" | "loading" | "loaded" | "error">("idle");
  const [totalRespondents, setTotalRespondents] = useState(0);
  const [dates, setDates] = useState<AvailabilityDateSummary[]>([]);

  async function load() {
    setPhase("loading");
    try {
      const response: any = await adminGetCampaignAvailability({ campaignId });
      const rows = Array.isArray(response?.data?.dates) ? response.data.dates : [];
      setDates(
        rows.map((row: any) => ({
          date: String(row?.date || ""),
          voters: Math.max(0, Number(row?.voters || 0)),
          afternoon: Math.max(0, Number(row?.afternoon || 0)),
          evening: Math.max(0, Number(row?.evening || 0)),
          night: Math.max(0, Number(row?.night || 0)),
        })),
      );
      setTotalRespondents(Math.max(0, Number(response?.data?.totalRespondents || 0)));
      setPhase("loaded");
    } catch {
      setPhase("error");
    }
  }

  if (phase === "idle" || phase === "error" || phase === "loading") {
    return (
      <div className="mt-2">
        <button
          type="button"
          disabled={phase === "loading"}
          onClick={load}
          className="rounded-full border border-line px-3 py-1.5 text-[11px] font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee disabled:opacity-60"
        >
          {phase === "loading" ? "Loading availability…" : "Show voter availability"}
        </button>
        {phase === "error" && (
          <span className="ml-2 text-[11px] font-semibold text-red-500">Could not load availability.</span>
        )}
      </div>
    );
  }

  if (dates.length === 0) {
    return (
      <p className="mt-2 text-[11px] text-ink-faint">
        No voter availability submitted yet{totalRespondents ? ` (${totalRespondents} responses on other dates)` : ""}.
      </p>
    );
  }

  const maxCount = dates.reduce(
    (max, row) => Math.max(max, row.afternoon, row.evening, row.night),
    0,
  );

  let best: { date: string; label: string; count: number } | null = null;
  for (const row of dates) {
    for (const bucket of AVAILABILITY_BUCKETS) {
      const count = row[bucket.key];
      if (count > 0 && (!best || count > best.count)) {
        best = { date: row.date, label: bucket.label, count };
      }
    }
  }

  return (
    <div className="mt-2 rounded-xl border border-line bg-cream p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
          Voter availability · {totalRespondents} respondent{totalRespondents === 1 ? "" : "s"}
        </p>
        <button
          type="button"
          onClick={load}
          className="text-[11px] font-semibold text-marquee hover:underline"
        >
          Refresh
        </button>
      </div>

      {best && (
        <p className="mt-1.5 text-[11px] text-ink-soft">
          Best window:{" "}
          <span className="font-semibold text-ink">
            {formatAvailabilityDay(best.date)} · {best.label === "Aft" ? "Afternoon" : best.label === "Eve" ? "Evening" : "Night"}
          </span>{" "}
          ({best.count} voter{best.count === 1 ? "" : "s"})
        </p>
      )}

      <table className="mt-2 w-full border-separate border-spacing-0.5 text-[11px]">
        <thead>
          <tr className="text-left text-[10px] font-semibold uppercase text-ink-faint">
            <th className="px-1.5 py-1">Date</th>
            <th className="px-1.5 py-1 text-center">Voters</th>
            {AVAILABILITY_BUCKETS.map((bucket) => (
              <th key={bucket.key} className="px-1.5 py-1 text-center">
                {bucket.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {dates.map((row) => (
            <tr key={row.date}>
              <td className="px-1.5 py-1 font-semibold text-ink">{formatAvailabilityDay(row.date)}</td>
              <td className="px-1.5 py-1 text-center text-ink-soft">{row.voters}</td>
              {AVAILABILITY_BUCKETS.map((bucket) => {
                const count = row[bucket.key];
                const intensity = maxCount > 0 ? count / maxCount : 0;
                return (
                  <td
                    key={bucket.key}
                    className="rounded px-1.5 py-1 text-center font-semibold text-ink"
                    style={
                      count > 0
                        ? { backgroundColor: `rgba(16, 185, 129, ${(0.15 + 0.55 * intensity).toFixed(2)})` }
                        : undefined
                    }
                  >
                    {count || "—"}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function CampaignExplorer({
  compact = false,
  layout = "grid",
  mode = "all",
  sortBy = "default",
  allowDateSortControls = false,
  screeningWindowFilter = "all",
  showCreateButton = true,
  showSearch = true,
  statusFilter,
  readOnly = false,
  allowHistoricalAdminControls = false,
}: {
  compact?: boolean;
  layout?: "grid" | "feed";
  mode?: "all" | "historical-votes";
  sortBy?: "default" | "votes-desc" | "date-desc" | "date-asc";
  allowDateSortControls?: boolean;
  screeningWindowFilter?: "all" | "future" | "past";
  showCreateButton?: boolean;
  showSearch?: boolean;
  statusFilter?: CampaignSummary["status"][];
  readOnly?: boolean;
  allowHistoricalAdminControls?: boolean;
}) {
  const [campaigns, setCampaigns] = useState<CampaignSummary[] | null>(null);
  const [search, setSearch] = useState("");
  const [isMobileViewport, setIsMobileViewport] = useState(false);
  const [selectedRange, setSelectedRange] = useState<DateRange | undefined>(undefined);
  const [showDateFilter, setShowDateFilter] = useState(false);
  const [datePickerMonths, setDatePickerMonths] = useState(1);
  const [authUser, setAuthUser] = useState<User | null | undefined>(undefined);
  const [hasAdminClaim, setHasAdminClaim] = useState(false);
  const [pendingById, setPendingById] = useState<Record<string, boolean>>({});
  const [pendingVoteById, setPendingVoteById] = useState<Record<string, boolean>>({});
  const [pendingBookmarkById, setPendingBookmarkById] = useState<Record<string, boolean>>({});
  const [adminPendingById, setAdminPendingById] = useState<Record<string, boolean>>({});
  const [adminStatusById, setAdminStatusById] = useState<Record<string, string>>({});
  const [adminMovieById, setAdminMovieById] = useState<Record<string, string>>({});
  const [adminTicketById, setAdminTicketById] = useState<Record<string, string>>({});
  const [adminPriceById, setAdminPriceById] = useState<Record<string, string>>({});
  const [adminFeeById, setAdminFeeById] = useState<Record<string, string>>({});
  const [adminDateStartById, setAdminDateStartById] = useState<Record<string, string>>({});
  const [adminDateEndById, setAdminDateEndById] = useState<Record<string, string>>({});
  const [showArchived, setShowArchived] = useState(false);
  const [editMovies, setEditMovies] = useState<{ campaign: CampaignSummary; titles: string[] } | null>(null);
  const [editMoviesPending, setEditMoviesPending] = useState(false);
  const [editMoviesError, setEditMoviesError] = useState("");
  const [adminAvailabilityByCampaignId, setAdminAvailabilityByCampaignId] = useState<Record<string, Record<string, string>>>({});
  const [adminNoteById, setAdminNoteById] = useState<Record<string, string>>({});
  const [bookmarkedById, setBookmarkedById] = useState<Record<string, boolean>>({});
  const [activeChoiceByCampaignId, setActiveChoiceByCampaignId] = useState<Record<string, number>>({});
  const [actionError, setActionError] = useState("");
  const [canRenderFloatingCreate, setCanRenderFloatingCreate] = useState(false);
  const [floatingCreateRight, setFloatingCreateRight] = useState(16);
  const [showFloatingCreate, setShowFloatingCreate] = useState(false);
  const [dateSortOrder, setDateSortOrder] = useState<"date-desc" | "date-asc">(
    sortBy === "date-asc" ? "date-asc" : "date-desc",
  );
  const [activeCompactCampaignIndex, setActiveCompactCampaignIndex] = useState(0);
  const [voteSuccessCampaignId, setVoteSuccessCampaignId] = useState<string | null>(null);
  const [voteSuccessVariant, setVoteSuccessVariant] = useState<VoteSuccessVariant>("control_a");
  const [availabilityPrompt, setAvailabilityPrompt] = useState<{
    campaign: CampaignSummary;
    votedTitle: string;
  } | null>(null);
  const [reserveModal, setReserveModal] = useState<{
    campaign: CampaignSummary;
    clientSecret: string;
    publishableKey: string;
    minPledgeCents: number;
    licensingFeeCents: number | null;
    totalPledgedCents: number;
  } | null>(null);
  const feedContainerRef = useRef<HTMLDivElement | null>(null);
  const compactCarouselRef = useRef<HTMLDivElement | null>(null);
  const compactSnapTimeoutRef = useRef<number | null>(null);
  const compactTouchStartXRef = useRef<number | null>(null);
  const compactTouchStartIndexRef = useRef<number | null>(null);
  const compactCarouselSwiping = useRef<boolean>(false);
  const pendingVoteResumeRef = useRef(false);
  const lastAutoScrolledHashRef = useRef("");
  const floatingCreateTriggerRef = useRef<HTMLDivElement | null>(null);
  const datePickerRef = useRef<HTMLDivElement | null>(null);
  const isFeedLayout = layout === "feed" && !compact;

  useEffect(() => {
    if (sortBy === "date-asc" || sortBy === "date-desc") {
      setDateSortOrder(sortBy);
    }
  }, [sortBy]);

  function handleCarouselScroll(campaignId: string, event: UIEvent<HTMLDivElement>) {
    const container = event.currentTarget;
    const viewportWidth = container.clientWidth || 1;
    const nextIndex = Math.max(0, Math.round(container.scrollLeft / viewportWidth));
    setActiveChoiceByCampaignId((prev) => (
      prev[campaignId] === nextIndex
        ? prev
        : { ...prev, [campaignId]: nextIndex }
    ));
  }

  function handleCompactCarouselScroll(event: UIEvent<HTMLDivElement>) {
    const container = event.currentTarget;
    const cards = Array.from(container.children) as HTMLElement[];
    if (cards.length <= 1) {
      setActiveCompactCampaignIndex(0);
      return;
    }

    const viewportCenter = container.scrollLeft + container.clientWidth / 2;
    let closestIndex = 0;
    let closestDistance = Number.POSITIVE_INFINITY;

    cards.forEach((card, index) => {
      const cardCenter = card.offsetLeft + card.clientWidth / 2;
      const distance = Math.abs(cardCenter - viewportCenter);
      if (distance < closestDistance) {
        closestDistance = distance;
        closestIndex = index;
      }
    });

    if (compactSnapTimeoutRef.current !== null) {
      window.clearTimeout(compactSnapTimeoutRef.current);
    }

    compactSnapTimeoutRef.current = window.setTimeout(() => {
      const target = cards[closestIndex];
      if (!target) return;
      const targetLeft = Math.max(0, target.offsetLeft);
      const delta = Math.abs(container.scrollLeft - targetLeft);
      if (delta <= 1) return;
      container.scrollTo({ left: targetLeft, behavior: "auto" });
    }, 110);

    setActiveCompactCampaignIndex((prev) => (prev === closestIndex ? prev : closestIndex));
  }

  function handleCompactCarouselTouchStart(event: ReactTouchEvent<HTMLDivElement>) {
    const container = event.currentTarget;
    const cards = Array.from(container.children) as HTMLElement[];
    if (cards.length <= 1) return;

    const viewportCenter = container.scrollLeft + container.clientWidth / 2;
    let closestIndex = 0;
    let closestDistance = Number.POSITIVE_INFINITY;

    cards.forEach((card, index) => {
      const cardCenter = card.offsetLeft + card.clientWidth / 2;
      const distance = Math.abs(cardCenter - viewportCenter);
      if (distance < closestDistance) {
        closestDistance = distance;
        closestIndex = index;
      }
    });

    compactTouchStartXRef.current = event.touches[0]?.clientX ?? null;
    compactTouchStartIndexRef.current = closestIndex;
  }

  function handleCompactCarouselTouchEnd(event: ReactTouchEvent<HTMLDivElement>) {
    const startX = compactTouchStartXRef.current;
    const startIndex = compactTouchStartIndexRef.current;
    compactTouchStartXRef.current = null;
    compactTouchStartIndexRef.current = null;
    if (startX === null || startIndex === null) return;

    const container = event.currentTarget;
    const cards = Array.from(container.children) as HTMLElement[];
    if (cards.length <= 1) return;

    const endX = event.changedTouches[0]?.clientX ?? startX;
    const deltaX = endX - startX;
    const swipeThresholdPx = 20;
    if (Math.abs(deltaX) < swipeThresholdPx) return;

    const direction = deltaX < 0 ? 1 : -1;
    const targetIndex = Math.max(0, Math.min(cards.length - 1, startIndex + direction));
    const target = cards[targetIndex];
    if (!target) return;

    if (compactSnapTimeoutRef.current !== null) {
      window.clearTimeout(compactSnapTimeoutRef.current);
      compactSnapTimeoutRef.current = null;
    }

    container.scrollTo({ left: target.offsetLeft, behavior: "smooth" });
    setActiveCompactCampaignIndex((prev) => (prev === targetIndex ? prev : targetIndex));
  }

  function scrollCompactCarouselByDirection(direction: -1 | 1) {
    const container = compactCarouselRef.current;
    if (!container) return;

    const cards = Array.from(container.children) as HTMLElement[];
    if (cards.length <= 1) return;

    const viewportCenter = container.scrollLeft + container.clientWidth / 2;
    let closestIndex = 0;
    let closestDistance = Number.POSITIVE_INFINITY;

    cards.forEach((card, index) => {
      const cardCenter = card.offsetLeft + card.clientWidth / 2;
      const distance = Math.abs(cardCenter - viewportCenter);
      if (distance < closestDistance) {
        closestDistance = distance;
        closestIndex = index;
      }
    });

    const targetIndex = Math.max(0, Math.min(cards.length - 1, closestIndex + direction));
    const target = cards[targetIndex];
    if (!target) return;

    if (compactSnapTimeoutRef.current !== null) {
      window.clearTimeout(compactSnapTimeoutRef.current);
      compactSnapTimeoutRef.current = null;
    }

    container.scrollTo({ left: target.offsetLeft, behavior: "smooth" });
    setActiveCompactCampaignIndex((prev) => (prev === targetIndex ? prev : targetIndex));
  }

  function formatCount(value: number): string {
    if (!Number.isFinite(value) || value <= 0) return "0";
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
    return String(Math.round(value));
  }

  async function handleShare(campaign: CampaignSummary) {
    const shareUrl = `${window.location.origin}/campaigns#${campaign.id}`;
    const shareText = `${campaign.title} • ${campaign.market}`;
    const sharePayload = `${shareText}\n${shareUrl}`;

    try {
      if (navigator.share) {
        try {
          await navigator.share({ title: campaign.title, text: shareText, url: shareUrl });
          return;
        } catch (error) {
          if (isShareCancellation(error)) return;
        }
      }

      const copied = await copyTextToClipboard(sharePayload);
      if (copied) return;

      window.prompt("Copy this campaign link:", sharePayload);
    } catch {
      window.prompt("Copy this campaign link:", sharePayload);
    }
  }

  function closeVoteSuccessDialog() {
    if (voteSuccessCampaignId) {
      void trackVoteModalExperimentEvent("dismiss", {
        variant: voteSuccessVariant,
        campaignId: voteSuccessCampaignId,
      });
    }
    setVoteSuccessCampaignId(null);
  }

  function openVoteSuccessDialog(campaignId: string) {
    setVoteSuccessCampaignId(String(campaignId || "").trim() || null);
  }

  async function handleBookmark(campaign: CampaignSummary) {
    setActionError("");
    let effectiveAuthUser = authUser;
    let signInError: unknown = null;

    if (effectiveAuthUser === undefined) {
      effectiveAuthUser = await waitForSignedInUser(1500);
      if (effectiveAuthUser) {
        setAuthUser(effectiveAuthUser);
      }
    }

    if (!effectiveAuthUser && auth.currentUser) {
      effectiveAuthUser = auth.currentUser;
      setAuthUser(auth.currentUser);
    }

    if (!effectiveAuthUser) {
      try {
        const signInResult = await signInWithGoogle();
        const popupUser = signInResult?.user || await waitForSignedInUser();
        if (popupUser) {
          effectiveAuthUser = popupUser;
          setAuthUser(popupUser);
        } else if (auth.currentUser) {
          effectiveAuthUser = auth.currentUser;
          setAuthUser(auth.currentUser);
        }
      } catch (error) {
        signInError = error;
        const recoveredUser = await waitForSignedInUser(2000);
        if (recoveredUser) {
          effectiveAuthUser = recoveredUser;
          setAuthUser(recoveredUser);
        }
      }

      if (!effectiveAuthUser) {
        if (isPopupSignInCancellation(signInError)) return;
        setActionError("Sign-in required to bookmark campaigns.");
        return;
      }
    }

    const bookmarkRef = doc(db, "userProfiles", effectiveAuthUser.uid, "bookmarks", campaign.id);
    const nextBookmarked = !bookmarkedById[campaign.id];
    const uid = effectiveAuthUser.uid;

    setPendingBookmarkById((prev) => ({ ...prev, [campaign.id]: true }));
    setBookmarkedById((prev) => ({ ...prev, [campaign.id]: nextBookmarked }));
    try {
      if (nextBookmarked) {
        const payload: BookmarkedCampaignRecord = {
          campaignId: campaign.id,
          slug: campaign.slug,
          title: campaign.title,
          market: campaign.market,
          dateWindowLabel: campaign.dateWindowLabel,
          status: campaign.status,
          bookmarkedAtMs: Date.now(),
        };
        await setDoc(bookmarkRef, payload, { merge: true });
      } else {
        await deleteDoc(bookmarkRef);
      }
      setBookmarkedById((prev) => {
        const merged = { ...prev, [campaign.id]: nextBookmarked };
        writeLocalBookmarksByUser(uid, merged);
        return merged;
      });
    } catch (error) {
      if (isPermissionDeniedError(error)) {
        setBookmarkedById((prev) => {
          const merged = { ...prev, [campaign.id]: nextBookmarked };
          writeLocalBookmarksByUser(uid, merged);
          return merged;
        });
        setActionError("Bookmark saved on this device. Account bookmark permissions are not enabled yet.");
      } else {
        setActionError(String((error as any)?.message || "Could not update bookmark right now."));
        setBookmarkedById((prev) => ({ ...prev, [campaign.id]: !nextBookmarked }));
      }
    } finally {
      setPendingBookmarkById((prev) => ({ ...prev, [campaign.id]: false }));
    }
  }

  async function openTrailerSearch(movieTitle: string) {
    const title = String(movieTitle || "").trim();
    if (!title) return;

    try {
      const metadata = await getMovieMetadataByTitle(title);
      const trailerUrl = String(metadata?.trailerUrl || "").trim();

      if (trailerUrl.includes("youtube.com/watch")) {
        const parsed = new URL(trailerUrl);
        parsed.searchParams.set("autoplay", "1");
        parsed.searchParams.set("rel", "0");
        window.open(parsed.toString(), "_blank", "noopener,noreferrer");
        return;
      }

      // Bias fallback search toward highly viewed uploads.
      const query = `${title} official trailer most viewed`;
      const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=CAMSAhAB`;
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      const query = `${title} official trailer most viewed`;
      const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=CAMSAhAB`;
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }

  useEffect(() => {
    let cancelled = false;
    const timeoutMs = 8000;
    const timeoutHandle = window.setTimeout(() => {
      if (!cancelled) {
        console.warn("[CampaignExplorer] Campaign load timed out; showing empty state.");
        setCampaigns([]);
      }
    }, timeoutMs);

    getCampaignSummaries({
      includeHistoricalVotes: mode === "historical-votes",
      historicalVotesOnly: mode === "historical-votes",
      includeArchived: showArchived,
    })
      .then((rows) => {
        if (!cancelled) {
          window.clearTimeout(timeoutHandle);
          setCampaigns(rows);
        }
      })
      .catch((error) => {
        console.error("[CampaignExplorer] Could not load campaigns:", error);
        if (!cancelled) {
          window.clearTimeout(timeoutHandle);
          setCampaigns([]);
        }
      });

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutHandle);
    };
  }, [mode, showArchived]);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => setAuthUser(user));
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    let active = true;

    async function resolveAdminClaim() {
      if (!authUser) {
        if (active) setHasAdminClaim(false);
        return;
      }

      try {
        // Force refresh so custom claims (admin/super_admin) are up to date.
        const tokenResult = await authUser.getIdTokenResult(true);
        const claims = (tokenResult?.claims || {}) as Record<string, unknown>;
        const role = String(claims.role || "").trim().toLowerCase();
        const nextIsAdmin = claims.admin === true || role === "super_admin";
        if (active) setHasAdminClaim(Boolean(nextIsAdmin));
      } catch {
        if (active) setHasAdminClaim(false);
      }
    }

    void resolveAdminClaim();
    return () => {
      active = false;
    };
  }, [authUser?.uid]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mediaQuery = window.matchMedia("(max-width: 639px)");
    const syncViewport = () => setIsMobileViewport(mediaQuery.matches);
    syncViewport();

    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", syncViewport);
      return () => mediaQuery.removeEventListener("change", syncViewport);
    }

    mediaQuery.addListener(syncViewport);
    return () => mediaQuery.removeListener(syncViewport);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;

    if (!authUser) {
      setBookmarkedById({});
      return;
    }

    const bookmarksRef = collection(db, "userProfiles", authUser.uid, "bookmarks");
    const unsubscribe = onSnapshot(
      bookmarksRef,
      (snapshot) => {
        const next: Record<string, boolean> = {};
        snapshot.forEach((bookmarkDoc) => {
          next[bookmarkDoc.id] = true;
        });
        setBookmarkedById(next);
        writeLocalBookmarksByUser(authUser.uid, next);
      },
      (error) => {
        if (isPermissionDeniedError(error)) {
          setBookmarkedById(readLocalBookmarksByUser(authUser.uid));
          return;
        }
        console.error("[CampaignExplorer] Could not load bookmarks:", error);
        setBookmarkedById({});
      },
    );

    return () => unsubscribe();
  }, [authUser]);

  useEffect(() => {
    setCanRenderFloatingCreate(true);

    const updateFloatingCta = () => {
      const viewportWidth = window.innerWidth || 0;
      const viewportHeight = window.innerHeight || 0;
      const feedRect = feedContainerRef.current?.getBoundingClientRect();
      if (feedRect) {
        const nextRight = Math.max(16, (viewportWidth - feedRect.right) + 16);
        setFloatingCreateRight(Math.round(nextRight));
      } else {
        const fallbackMaxWidth = 1152;
        const nextRight = Math.max(16, ((viewportWidth - fallbackMaxWidth) / 2) + 16);
        setFloatingCreateRight(Math.round(nextRight));
      }

      if (!feedRect || !isFeedLayout || !showCreateButton) {
        setShowFloatingCreate(false);
        return;
      }

      const topCreateButton = document.querySelector('[data-create-campaign-top="true"]') as HTMLElement | null;
      const externalTriggerPassed = topCreateButton ? topCreateButton.getBoundingClientRect().bottom <= 0 : false;
      const internalTriggerPassed = floatingCreateTriggerRef.current
        ? floatingCreateTriggerRef.current.getBoundingClientRect().top <= 0
        : false;
      const hasPassedTopTrigger = externalTriggerPassed || (!topCreateButton && internalTriggerPassed);

      // Keep button visible only while feed still has room behind the fixed CTA.
      const floatingButtonHeight = 56;
      const floatingBottomOffset = 24;
      const floatingButtonTop = viewportHeight - (floatingBottomOffset + floatingButtonHeight);
      const aboveFeedTop = feedRect.top < (viewportHeight - 48);
      const aboveFeedBottom = feedRect.bottom > (floatingButtonTop + 8);
      const withinFeedBounds = aboveFeedTop && aboveFeedBottom;
      setShowFloatingCreate(hasPassedTopTrigger && withinFeedBounds);
    };

    updateFloatingCta();
    window.addEventListener("resize", updateFloatingCta);
    window.addEventListener("scroll", updateFloatingCta, { passive: true });
    window.visualViewport?.addEventListener("resize", updateFloatingCta);
    window.visualViewport?.addEventListener("scroll", updateFloatingCta);

    return () => {
      window.removeEventListener("resize", updateFloatingCta);
      window.removeEventListener("scroll", updateFloatingCta);
      window.visualViewport?.removeEventListener("resize", updateFloatingCta);
      window.visualViewport?.removeEventListener("scroll", updateFloatingCta);
    };
  }, [isFeedLayout, showCreateButton]);

  useEffect(() => {
    if (!showDateFilter) return;

    const onDocPointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (datePickerRef.current?.contains(target)) return;
      setShowDateFilter(false);
    };

    document.addEventListener("mousedown", onDocPointerDown);
    document.addEventListener("touchstart", onDocPointerDown, {passive: true});
    return () => {
      document.removeEventListener("mousedown", onDocPointerDown);
      document.removeEventListener("touchstart", onDocPointerDown);
    };
  }, [showDateFilter]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const media = window.matchMedia("(min-width: 640px)");
    const syncMonths = () => setDatePickerMonths(media.matches ? 2 : 1);
    syncMonths();

    const onChange = () => syncMonths();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  async function finalizeSupport(
    campaign: CampaignSummary,
    level: "interested" | "backing" | "none",
    setupIntentId?: string,
    pledgeAmountCents?: number,
  ) {
    const response: any = await upsertCampaignSupport({
      campaignId: campaign.id,
      level,
      ...(setupIntentId ? { setupIntentId } : {}),
      ...(pledgeAmountCents ? { pledgeAmountCents } : {}),
    });
    const nextCounts = response?.data?.counts || {};
    const nextStatus = String(response?.data?.status || campaign.status);
    const viewerSupport =
      response?.data?.viewerSupport === "backing" || response?.data?.viewerSupport === "interested"
        ? response.data.viewerSupport
        : null;

    setCampaigns((prev) => {
      if (!prev) return prev;
      return prev.map((row) =>
        row.id === campaign.id
          ? {
              ...row,
              status: nextStatus as CampaignSummary["status"],
              counts: {
                interested: Math.max(0, Number(nextCounts.interested || 0)),
                backing: Math.max(0, Number(nextCounts.backing || 0)),
              },
              viewerSupport,
            }
          : row,
      );
    });
  }

  async function handleSupport(campaign: CampaignSummary, level: "interested" | "backing" | "none") {
    setActionError("");

    if (!authUser) {
      try {
        await signInWithGoogle();
      } catch (error) {
        if (isPopupSignInCancellation(error)) {
          return;
        }
        setActionError("Sign-in required to support campaigns.");
        return;
      }
    }

    setPendingById((prev) => ({ ...prev, [campaign.id]: true }));
    try {
      if (level === "backing") {
        // Reserving may require saving a card first (charged only when the
        // screening is scheduled). The backend says whether payment applies.
        const setupResponse: any = await createReservationSetup({ campaignId: campaign.id });
        const setup = setupResponse?.data || {};
        if (setup.paymentRequired) {
          if (!setup.clientSecret || !setup.publishableKey) {
            setActionError("Reservations with payment aren't available right now. Please try again later.");
            return;
          }
          setReserveModal({
            campaign,
            clientSecret: String(setup.clientSecret),
            publishableKey: String(setup.publishableKey),
            minPledgeCents: Math.max(50, Number(setup.minPledgeCents || 1500)),
            licensingFeeCents: Number(setup.licensingFeeCents || 0) > 0 ? Number(setup.licensingFeeCents) : null,
            totalPledgedCents: Math.max(0, Number(setup.totalPledgedCents || 0)),
          });
          return;
        }
      }
      await finalizeSupport(campaign, level);
    } catch (error) {
      setActionError(String((error as any)?.message || "Could not update support right now."));
    } finally {
      setPendingById((prev) => ({ ...prev, [campaign.id]: false }));
    }
  }

  async function handleReserveCardSaved(setupIntentId: string, amountCents: number) {
    const modal = reserveModal;
    if (!modal) return;
    setReserveModal(null);
    setPendingById((prev) => ({ ...prev, [modal.campaign.id]: true }));
    try {
      await finalizeSupport(modal.campaign, "backing", setupIntentId, amountCents);
    } catch (error) {
      setActionError(String((error as any)?.message || "Could not complete your reservation right now."));
    } finally {
      setPendingById((prev) => ({ ...prev, [modal.campaign.id]: false }));
    }
  }

  function openEditMovies(campaign: CampaignSummary) {
    const orderedTitles = [...campaign.choices]
      .sort((a, b) => a.originalPosition - b.originalPosition)
      .map((choice) => choice.title);
    while (orderedTitles.length < 3) orderedTitles.push("");
    setEditMoviesError("");
    setEditMovies({ campaign, titles: orderedTitles.slice(0, 3) });
  }

  async function handleEditMoviesSave() {
    const current = editMovies;
    if (!current || editMoviesPending) return;
    const titles = current.titles.map((title) => title.trim());
    if (titles.some((title) => !title)) {
      setEditMoviesError("All three movie titles are required.");
      return;
    }
    if (new Set(titles.map((title) => title.toLowerCase())).size !== 3) {
      setEditMoviesError("Movie titles must be unique.");
      return;
    }

    setEditMoviesPending(true);
    setEditMoviesError("");
    try {
      const response: any = await updateCampaignMovies({ campaignId: current.campaign.id, choices: titles });
      const rawChoices = Array.isArray(response?.data?.choices) ? response.data.choices : [];
      const nextSelected = response?.data?.selectedMovieTitle ? String(response.data.selectedMovieTitle) : null;

      // Fill posters for newly added titles so cards don't show placeholders.
      const nextChoices = await Promise.all(
        rawChoices.map(async (raw: any, index: number) => {
          const base = {
            campaignMovieId: String(raw?.campaignMovieId || `${current.campaign.id}_${index + 1}`),
            campaignId: current.campaign.id,
            movieId: String(raw?.movieId || ""),
            title: String(raw?.title || ""),
            voteCount: Math.max(0, Number(raw?.voteCount || 0)),
            originalPosition: (Number(raw?.originalPosition || index + 1) as 1 | 2 | 3),
            availabilityStatus: (String(raw?.availabilityStatus || "not-checked") as CampaignSummary["choices"][number]["availabilityStatus"]),
            createdAt: null,
            updatedAt: null,
            posterUrl: raw?.posterUrl ? String(raw.posterUrl) : null,
          };
          if (!base.posterUrl && base.title) {
            try {
              const metadata = await getMovieMetadataByTitle(base.title);
              base.posterUrl = metadata.poster || null;
            } catch {
              // Poster enrichment is cosmetic only.
            }
          }
          return base;
        }),
      );

      setCampaigns((prev) => {
        if (!prev) return prev;
        return prev.map((row) =>
          row.id === current.campaign.id
            ? { ...row, choices: nextChoices, selectedMovieTitle: nextSelected }
            : row,
        );
      });
      setEditMovies(null);
    } catch (error) {
      setEditMoviesError(String((error as any)?.message || "Could not update the movies right now."));
    } finally {
      setEditMoviesPending(false);
    }
  }

  async function handleAdminUpdate(campaign: CampaignSummary) {
    setActionError("");
    const status = (adminStatusById[campaign.id] || campaign.status) as CampaignSummary["status"];
    const selectedMovieTitle = (adminMovieById[campaign.id] || campaign.selectedMovieTitle || "").trim();
    const ticketUrl = (adminTicketById[campaign.id] ?? campaign.ticketUrl ?? "").trim();
    const currentPriceLabel = campaign.ticketPriceCents ? (campaign.ticketPriceCents / 100).toFixed(2) : "";
    const priceDraft = (adminPriceById[campaign.id] ?? currentPriceLabel).trim();
    const movieAvailabilityByCampaignMovieId = adminAvailabilityByCampaignId[campaign.id] || {};
    const note = (adminNoteById[campaign.id] || "").trim();

    // Only send ticketPrice when there's something to set or clear; the
    // backend ignores the field entirely when the key is absent.
    let ticketPricePayload: Record<string, unknown> = {};
    if (priceDraft) {
      const parsedPrice = Number(priceDraft);
      if (!Number.isFinite(parsedPrice) || parsedPrice < 0.5) {
        setActionError("Ticket price must be a number of at least 0.50.");
        return;
      }
      ticketPricePayload = { ticketPrice: parsedPrice };
    } else if (campaign.ticketPriceCents) {
      ticketPricePayload = { ticketPrice: null };
    }

    const currentFeeLabel = campaign.licensingFeeCents ? (campaign.licensingFeeCents / 100).toFixed(2) : "";
    const feeDraft = (adminFeeById[campaign.id] ?? currentFeeLabel).trim();
    let licensingFeePayload: Record<string, unknown> = {};
    if (feeDraft) {
      const parsedFee = Number(feeDraft);
      if (!Number.isFinite(parsedFee) || parsedFee <= 0) {
        setActionError("Licensing fee must be a positive number.");
        return;
      }
      licensingFeePayload = { licensingFee: parsedFee };
    } else if (campaign.licensingFeeCents) {
      licensingFeePayload = { licensingFee: null };
    }

    const currentStart = campaign.campaignWindow?.startDate || "";
    const currentEnd = campaign.campaignWindow?.endDate || "";
    const startDraft = (adminDateStartById[campaign.id] ?? currentStart).trim();
    const endDraft = (adminDateEndById[campaign.id] ?? currentEnd).trim();
    let datePayload: Record<string, unknown> = {};
    if ((startDraft || endDraft) && (startDraft !== currentStart || endDraft !== currentEnd)) {
      const effectiveStart = startDraft || endDraft;
      const effectiveEnd = endDraft || startDraft;
      if (effectiveEnd < effectiveStart) {
        setActionError("Campaign end date must be on or after the start date.");
        return;
      }
      datePayload = { dateRangeStart: effectiveStart, dateRangeEnd: effectiveEnd };
    }

    setAdminPendingById((prev) => ({ ...prev, [campaign.id]: true }));
    try {
      const response: any = await adminSetCampaignStatus({
        campaignId: campaign.id,
        status,
        selectedMovieTitle,
        ticketUrl,
        movieAvailabilityByCampaignMovieId,
        note,
        ...ticketPricePayload,
        ...licensingFeePayload,
        ...datePayload,
      });

      const nextStatus = String(response?.data?.status || status) as CampaignSummary["status"];
      const nextSelectedMovieTitle = response?.data?.selectedMovieTitle
        ? String(response.data.selectedMovieTitle)
        : null;
      const nextTicketUrl = Object.prototype.hasOwnProperty.call(response?.data || {}, "ticketUrl")
        ? (response?.data?.ticketUrl ? String(response.data.ticketUrl) : null)
        : (ticketUrl || null);
      const nextTicketPriceCents = priceDraft ? Math.round(Number(priceDraft) * 100) : null;
      const nextLicensingFeeCents = feeDraft ? Math.round(Number(feeDraft) * 100) : null;
      const nextDateWindowLabel = response?.data?.dateWindowLabel ? String(response.data.dateWindowLabel) : null;
      const nextCampaignWindow = response?.data?.campaignWindow
        ? {
            startDate: String(response.data.campaignWindow.startDate || "") || null,
            endDate: String(response.data.campaignWindow.endDate || "") || null,
          }
        : null;

      setCampaigns((prev) => {
        if (!prev) return prev;
        return prev.map((row) =>
          row.id === campaign.id
            ? {
                ...row,
                status: nextStatus,
                selectedMovieTitle: nextSelectedMovieTitle,
                ticketUrl: nextTicketUrl,
                ticketPriceCents: nextTicketPriceCents,
                licensingFeeCents: nextLicensingFeeCents,
                ...(nextDateWindowLabel ? { dateWindowLabel: nextDateWindowLabel } : {}),
                ...(nextCampaignWindow ? { campaignWindow: nextCampaignWindow } : {}),
              }
            : row,
        );
      });

      setAdminNoteById((prev) => ({ ...prev, [campaign.id]: "" }));
      setAdminTicketById((prev) => ({ ...prev, [campaign.id]: nextTicketUrl || "" }));
      setAdminPriceById((prev) => ({
        ...prev,
        [campaign.id]: nextTicketPriceCents ? (nextTicketPriceCents / 100).toFixed(2) : "",
      }));
      setAdminFeeById((prev) => ({
        ...prev,
        [campaign.id]: nextLicensingFeeCents ? (nextLicensingFeeCents / 100).toFixed(2) : "",
      }));
    } catch (error) {
      setActionError(String((error as any)?.message || "Could not update campaign status."));
    } finally {
      setAdminPendingById((prev) => ({ ...prev, [campaign.id]: false }));
    }
  }

  async function handleAdminSetHistoricalOutcome(campaign: CampaignSummary, status: "scheduled" | "cancelled") {
    setActionError("");
    if (campaign.origin === "historical-vote") {
      const eventId = parseLegacyEventIdFromCampaignId(campaign.id);
      if (!eventId) {
        setActionError("Could not map this historical screening to an event record.");
        return;
      }

      setAdminPendingById((prev) => ({ ...prev, [campaign.id]: true }));
      try {
        await rewardsAdminSetScreeningOutcome({ eventId, outcome: status });
        setCampaigns((prev) => {
          if (!prev) return prev;
          return prev.map((row) => (row.id === campaign.id ? { ...row, status } : row));
        });
      } catch (error) {
        setActionError(String((error as any)?.message || "Could not update screening outcome."));
      } finally {
        setAdminPendingById((prev) => ({ ...prev, [campaign.id]: false }));
      }
      return;
    }

    setAdminPendingById((prev) => ({ ...prev, [campaign.id]: true }));
    try {
      const selectedMovieTitle = String(campaign.selectedMovieTitle || rankCampaignChoices(campaign.choices)[0]?.title || "").trim();
      const response: any = await adminSetCampaignStatus({
        campaignId: campaign.id,
        status,
        selectedMovieTitle,
        skipPledgePrereq: true,
      });

      const nextStatus = String(response?.data?.status || status) as CampaignSummary["status"];
      setCampaigns((prev) => {
        if (!prev) return prev;
        return prev.map((row) => (
          row.id === campaign.id
            ? {
                ...row,
                status: nextStatus,
              }
            : row
        ));
      });
    } catch (error) {
      setActionError(String((error as any)?.message || "Could not update screening outcome."));
    } finally {
      setAdminPendingById((prev) => ({ ...prev, [campaign.id]: false }));
    }
  }

  async function submitVoteForCampaign(campaign: CampaignSummary, campaignMovieId: string): Promise<boolean> {
    const previousVotedCampaignMovieId = campaign.viewerMovieVoteCampaignMovieId;
    const previousCampaignState = campaign;

    const adjustVoteCount = (choiceCampaignMovieId: string, delta: number, choices: CampaignSummary["choices"]) =>
      choices.map((choice) =>
        choice.campaignMovieId === choiceCampaignMovieId
          ? {
              ...choice,
              voteCount: Math.max(0, Number(choice.voteCount || 0) + delta),
            }
          : choice,
      );

    setPendingVoteById((prev) => ({ ...prev, [campaign.id]: true }));

    setCampaigns((prev) => {
      if (!prev) return prev;
      return prev.map((row) =>
        row.id === campaign.id
          ? {
              ...row,
              choices:
                previousVotedCampaignMovieId === campaignMovieId
                  ? adjustVoteCount(campaignMovieId, -1, row.choices)
                  : adjustVoteCount(
                      campaignMovieId,
                      1,
                      previousVotedCampaignMovieId ? adjustVoteCount(previousVotedCampaignMovieId, -1, row.choices) : row.choices,
                    ),
              viewerMovieVoteCampaignMovieId: previousVotedCampaignMovieId === campaignMovieId ? null : campaignMovieId,
            }
          : row,
      );
    });

    try {
      const response: any = await upsertCampaignMovieVote({ campaignId: campaign.id, campaignMovieId });
      const returnedMovies = Array.isArray(response?.data?.campaignMovies) ? response.data.campaignMovies : null;
      const responseData = response?.data || {};
      const canonicalCampaignMovieId = Object.prototype.hasOwnProperty.call(responseData, "campaignMovieId")
        ? (responseData.campaignMovieId ? String(responseData.campaignMovieId) : null)
        : campaignMovieId;
      const selectedMovieTitle = response?.data?.selectedMovieTitle ? String(response.data.selectedMovieTitle) : null;

      setCampaigns((prev) => {
        if (!prev) return prev;
        return prev.map((row) =>
          {
            if (row.id !== campaign.id) return row;

            let nextChoices = row.choices;
            if (returnedMovies) {
              const byId: Map<string, Record<string, any>> = new Map(
                returnedMovies
                  .map((movie: any): [string, Record<string, any>] => [String(movie?.campaignMovieId || ""), movie || {}])
                  .filter((entry: [string, any]) => Boolean(entry[0])),
              );
              const byPosition: Map<number, Record<string, any>> = new Map(
                returnedMovies
                  .map((movie: any): [number, Record<string, any>] => [Number(movie?.originalPosition || 0), movie || {}])
                  .filter((entry: [number, any]) => entry[0] > 0),
              );

              nextChoices = row.choices.map((choice) => {
                const matched = byId.get(choice.campaignMovieId) || byPosition.get(choice.originalPosition) || null;
                if (!matched) return choice;
                return {
                  ...choice,
                  ...matched,
                  posterUrl: choice.posterUrl || matched.posterUrl || null,
                };
              });
            }

            return {
              ...row,
              choices: nextChoices,
              selectedMovieTitle,
              viewerMovieVoteCampaignMovieId: canonicalCampaignMovieId,
            };
          },
        );
      });
      return true;
    } catch (error) {
      setActionError(String((error as any)?.message || "Could not submit vote right now."));
      setCampaigns((prev) => {
        if (!prev) return prev;
        return prev.map((row) =>
          row.id === campaign.id ? previousCampaignState : row,
        );
      });
      return false;
    } finally {
      setPendingVoteById((prev) => ({ ...prev, [campaign.id]: false }));
    }
  }

  async function handleVote(campaign: CampaignSummary, campaignMovieId: string) {
    setActionError("");
    let effectiveAuthUser = authUser;
    let signInError: unknown = null;

    if (effectiveAuthUser === undefined) {
      effectiveAuthUser = await waitForSignedInUser(1500);
      if (effectiveAuthUser) {
        setAuthUser(effectiveAuthUser);
      }
    }

    if (!effectiveAuthUser && auth.currentUser) {
      effectiveAuthUser = auth.currentUser;
      setAuthUser(auth.currentUser);
    }

    if (!effectiveAuthUser) {
      rememberPendingCampaignVote(campaign.id, campaignMovieId);
      try {
        const signInResult = await signInWithGoogle();
        const popupUser = signInResult?.user || await waitForSignedInUser();

        if (popupUser) {
          effectiveAuthUser = popupUser;
          setAuthUser(popupUser);
        } else if (auth.currentUser) {
          effectiveAuthUser = auth.currentUser;
          setAuthUser(auth.currentUser);
        } else {
          setActionError("Sign-in completed, but your session is still loading. Please wait a moment and try again.");
          return;
        }
      } catch (error) {
        signInError = error;
        const recoveredUser = await waitForSignedInUser(2000);
        if (recoveredUser) {
          effectiveAuthUser = recoveredUser;
          setAuthUser(recoveredUser);
        }
      }

      if (!effectiveAuthUser) {
        if (isPopupSignInCancellation(signInError)) {
          clearPendingCampaignVote();
          return;
        }
        setActionError("Sign-in required to vote.");
        return;
      }

      clearPendingCampaignVote();
    }

    if (effectiveAuthUser) {
      await effectiveAuthUser.getIdToken();
    }

    const wasAlreadyVotedForSameMovie = campaign.viewerMovieVoteCampaignMovieId === campaignMovieId;
    const succeeded = await submitVoteForCampaign(campaign, campaignMovieId);
    if (!succeeded || wasAlreadyVotedForSameMovie) return;
    // Ask for screening availability first; the thanks/share dialog follows
    // once the voter submits or skips.
    const votedChoice = campaign.choices.find((choice) => choice.campaignMovieId === campaignMovieId);
    setAvailabilityPrompt({ campaign, votedTitle: votedChoice?.title || campaign.title });
  }

  function availabilityWindowFor(campaign: CampaignSummary): { minDate: string; maxDate: string } {
    const todayKey = toDateKey(new Date());
    const fallbackEndKey = toDateKey(new Date(Date.now() + 13 * 24 * 60 * 60 * 1000));
    const isDateKey = (value: string) => /^\d{4}-\d{2}-\d{2}/.test(value);

    const rawStart = String(
      campaign.campaignWindow?.startDate || campaign.deadTimeSlot?.screeningDateTime || campaign.screeningDateTime || "",
    ).trim();
    const rawEnd = String(campaign.campaignWindow?.endDate || rawStart || "").trim();

    let minDate = isDateKey(rawStart) ? rawStart.slice(0, 10) : todayKey;
    let maxDate = isDateKey(rawEnd) ? rawEnd.slice(0, 10) : fallbackEndKey;
    if (maxDate < todayKey) {
      // Window already passed — fall back to the next two weeks.
      return { minDate: todayKey, maxDate: fallbackEndKey };
    }
    if (minDate < todayKey) minDate = todayKey;
    if (maxDate < minDate) maxDate = minDate;
    return { minDate, maxDate };
  }

  function handleAvailabilitySkip() {
    const current = availabilityPrompt;
    setAvailabilityPrompt(null);
    if (current) openVoteSuccessDialog(current.campaign.id);
  }

  async function handleAvailabilitySubmit(data: AvailabilityPayload) {
    const current = availabilityPrompt;
    setAvailabilityPrompt(null);
    if (current) openVoteSuccessDialog(current.campaign.id);
    try {
      await submitScreeningAvailability({ campaignId: data.eventId, availability: data.availability });
    } catch (error) {
      console.warn("[CampaignExplorer] Could not save screening availability:", error);
    }
  }

  const availabilityModal = availabilityPrompt && typeof document !== "undefined"
    ? (() => {
        const { minDate, maxDate } = availabilityWindowFor(availabilityPrompt.campaign);
        return createPortal(
          <ScreeningAvailabilityModal
            isOpen
            voteId={auth.currentUser?.uid || ""}
            eventId={availabilityPrompt.campaign.id}
            title={availabilityPrompt.votedTitle}
            minDate={minDate}
            maxDate={maxDate}
            onSubmit={handleAvailabilitySubmit}
            onSkip={handleAvailabilitySkip}
          />,
          document.body,
        );
      })()
    : null;

  const editMoviesModal = editMovies && typeof document !== "undefined"
    ? createPortal(
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-ink/50 p-4" role="dialog" aria-modal="true" aria-label="Edit campaign movies">
          <div className="w-full max-w-md rounded-2xl border border-line bg-paper p-6 shadow-xl">
            <h3 className="font-display text-xl font-semibold text-ink">Edit campaign movies</h3>
            <p className="mt-2 text-sm leading-relaxed text-ink-soft">
              Swap the three ranked movies for{" "}
              <span className="font-semibold text-ink">{editMovies.campaign.title}</span>. Votes for movies you keep are
              preserved; replaced movies start fresh at zero votes.
            </p>
            <div className="mt-4 grid gap-2">
              {editMovies.titles.map((title, index) => (
                <label key={index} className="grid gap-1">
                  <span className="text-[11px] font-semibold text-ink-faint">Choice {index + 1}</span>
                  <input
                    type="text"
                    value={title}
                    maxLength={200}
                    onChange={(event) => {
                      const next = [...editMovies.titles];
                      next[index] = event.target.value;
                      setEditMovies({ ...editMovies, titles: next });
                      setEditMoviesError("");
                    }}
                    placeholder={`Movie title ${index + 1}`}
                    className="rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink outline-none transition-colors focus:border-marquee"
                  />
                </label>
              ))}
            </div>
            {editMoviesError && <p className="mt-3 text-sm font-semibold text-red-500">{editMoviesError}</p>}
            <div className="mt-5 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setEditMovies(null)}
                disabled={editMoviesPending}
                className="rounded-full border border-line px-4 py-2 text-sm font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleEditMoviesSave}
                disabled={editMoviesPending}
                className="rounded-full bg-marquee px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-marquee/90 disabled:opacity-50"
              >
                {editMoviesPending ? "Saving…" : "Save movies"}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )
    : null;

  const voteSuccessCampaign = useMemo(() => {
    if (!voteSuccessCampaignId || !campaigns) return null;
    return campaigns.find((campaign) => campaign.id === voteSuccessCampaignId) || null;
  }, [campaigns, voteSuccessCampaignId]);

  useEffect(() => {
    if (!voteSuccessCampaign) return;
    const seedHint = [
      String(authUser?.uid || "").trim(),
      canonicalizeEmail(String(authUser?.email || "")),
      String(voteSuccessCampaign.id || "").trim(),
    ].filter(Boolean).join("|");

    const assigned = resolveVoteSuccessVariant(seedHint);
    setVoteSuccessVariant(assigned);
    void trackVoteModalExperimentEvent("impression", {
      variant: assigned,
      campaignId: voteSuccessCampaign.id,
    });
  }, [voteSuccessCampaign, authUser?.uid, authUser?.email]);

  const voteSuccessModal = voteSuccessCampaign && typeof document !== "undefined"
    ? createPortal(
      <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Vote success">
        <div className="w-full max-w-xl rounded-2xl border border-line bg-paper p-5 shadow-[0_24px_80px_-24px_rgba(0,0,0,0.75)] sm:p-6">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-marquee">
                {voteSuccessVariant === "variant_b" ? "Variant B" : "Control A"}
              </p>
              <h3 className="mt-2 font-display text-2xl font-semibold text-ink">
                {voteSuccessVariant === "variant_b" ? "Your vote counts!" : "Vote submitted!"}
              </h3>
            </div>
            <button
              type="button"
              onClick={closeVoteSuccessDialog}
              aria-label="Close vote success dialog"
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-line text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
            >
              <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                <path d="M18 6L6 18" />
                <path d="M6 6l12 12" />
              </svg>
            </button>
          </div>

          {voteSuccessVariant === "variant_b" ? (
            <p className="mt-3 text-sm leading-relaxed text-ink-soft">
              Know someone who loves this movie?
            </p>
          ) : (
            <p className="mt-3 text-sm leading-relaxed text-ink-soft">
              Thanks for voting.
            </p>
          )}

          <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-end">
            {voteSuccessVariant === "variant_b" ? (
              <button
                type="button"
                onClick={async () => {
                  void trackVoteModalExperimentEvent("invite_click", {
                    variant: voteSuccessVariant,
                    campaignId: voteSuccessCampaign.id,
                  });
                  await handleShare(voteSuccessCampaign);
                }}
                className="inline-flex items-center justify-center gap-2 rounded-full bg-marquee px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-marquee/90"
              >
                <span>Invite friends to vote</span>
              </button>
            ) : null}

            <a
              href="/campaigns"
              onClick={closeVoteSuccessDialog}
              className={`inline-flex items-center justify-center rounded-full px-4 py-2.5 text-sm font-semibold transition-colors ${
                voteSuccessVariant === "variant_b"
                  ? "border border-line text-ink hover:border-marquee hover:text-marquee"
                  : "bg-marquee text-white hover:bg-marquee/90"
              }`}
            >
              {voteSuccessVariant === "variant_b" ? "Not now" : "See More Campaigns"}
            </a>
          </div>
        </div>
      </div>,
      document.body,
    )
    : null;

  const signedInEmail = canonicalizeEmail(
    String(authUser?.email || auth.currentUser?.email || ""),
  );
  const isAdminUser = hasAdminClaim || Boolean(signedInEmail && ADMIN_EMAILS.has(signedInEmail));

  const visible = useMemo(() => {
    if (!campaigns) return null;
    const q = search.trim().toLowerCase();
    const start = selectedRange?.from ? toDateKey(selectedRange.from) : "";
    const end = selectedRange?.to
      ? toDateKey(selectedRange.to)
      : (selectedRange?.from ? toDateKey(selectedRange.from) : "");
    const allowedStatuses = statusFilter ? new Set(statusFilter) : null;
    const rows = campaigns.filter((campaign) => {
      if (allowedStatuses && !allowedStatuses.has(campaign.status)) return false;
      // Archived campaigns are hidden unless the admin explicitly shows them.
      if (!allowedStatuses && campaign.status === "archived" && !showArchived) return false;
      if (screeningWindowFilter !== "all") {
        const candidateDate = screeningDateKeyForTabFilter(campaign);
        if (!candidateDate) return false;
        const todayKey = toDateKey(new Date());
        if (screeningWindowFilter === "future" && candidateDate < todayKey) return false;
        if (screeningWindowFilter === "past" && candidateDate >= todayKey) return false;
      }
      if (start || end) {
        const candidateDate = campaignDateKey(campaign);
        if (!candidateDate) return false;
        if (start && candidateDate < start) return false;
        if (end && candidateDate > end) return false;
      }
      if (!q) return true;
      return (
        campaign.title.toLowerCase().includes(q) ||
        campaign.market.toLowerCase().includes(q) ||
        campaign.choices.some((choice) => choice.title.toLowerCase().includes(q))
      );
    });

    const effectiveSortBy = allowDateSortControls ? dateSortOrder : sortBy;
    const sortedRows = effectiveSortBy === "votes-desc"
      ? [...rows].sort((a, b) => {
          const totalVotesA = rankCampaignChoices(a.choices)
            .reduce((sum, choice) => sum + Math.max(0, Number(choice.voteCount || 0)), 0);
          const totalVotesB = rankCampaignChoices(b.choices)
            .reduce((sum, choice) => sum + Math.max(0, Number(choice.voteCount || 0)), 0);
          if (totalVotesB !== totalVotesA) return totalVotesB - totalVotesA;

          const interestedA = Math.max(0, Number(a.counts.interested || 0));
          const interestedB = Math.max(0, Number(b.counts.interested || 0));
          if (interestedB !== interestedA) return interestedB - interestedA;

          const dateA = campaignDateKey(a);
          const dateB = campaignDateKey(b);
          if (dateA && dateB && dateA !== dateB) return dateB.localeCompare(dateA);
          if (dateA && !dateB) return -1;
          if (!dateA && dateB) return 1;

          return a.title.localeCompare(b.title);
        })
      : (effectiveSortBy === "date-desc" || effectiveSortBy === "date-asc")
        ? [...rows].sort((a, b) => {
            const dateA = campaignDateKey(a);
            const dateB = campaignDateKey(b);
            if (dateA && dateB && dateA !== dateB) {
              return effectiveSortBy === "date-desc"
                ? dateB.localeCompare(dateA)
                : dateA.localeCompare(dateB);
            }
            if (dateA && !dateB) return -1;
            if (!dateA && dateB) return 1;
            return a.title.localeCompare(b.title);
          })
      : rows;

    return sortedRows;
  }, [allowDateSortControls, campaigns, compact, dateSortOrder, screeningWindowFilter, search, selectedRange, sortBy, statusFilter, showArchived]);

  const gridContainerClass = useMemo(() => {
    if (isFeedLayout) {
      return "mx-auto w-full max-w-6xl";
    }
    if (!compact) {
      return "grid grid-cols-1 gap-4 lg:grid-cols-2";
    }

    const count = visible?.length ?? 0;
    if (count <= 1) {
      return "mx-auto grid w-full max-w-2xl grid-cols-1 gap-4";
    }
    if (count === 2) {
      return "mx-auto grid w-full max-w-5xl grid-cols-1 gap-4 md:grid-cols-2";
    }
    return "mx-auto grid w-full max-w-6xl grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3";
  }, [compact, isFeedLayout, visible]);

  useEffect(() => {
    if (typeof window === "undefined" || visible === null || visible.length === 0) return;

    const hashCampaignId = decodeURIComponent(String(window.location.hash || "").replace(/^#/, "")).trim();
    if (!hashCampaignId) return;
    if (hashCampaignId === lastAutoScrolledHashRef.current) return;

    let cancelled = false;
    const scrollToTarget = () => {
      if (cancelled) return true;
      const target = document.getElementById(hashCampaignId);
      if (!target) return false;
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      lastAutoScrolledHashRef.current = hashCampaignId;
      return true;
    };

    if (scrollToTarget()) {
      return;
    }

    const timeoutHandle = window.setTimeout(() => {
      scrollToTarget();
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutHandle);
    };
  }, [visible]);

  useEffect(() => {
    if (typeof window === "undefined" || !authUser || !campaigns || pendingVoteResumeRef.current) {
      return;
    }

    const pendingVote = readPendingCampaignVote();
    if (!pendingVote) return;

    const campaign = campaigns.find((row) => row.id === pendingVote.campaignId);
    if (!campaign) return;

    if (campaign.viewerMovieVoteCampaignMovieId === pendingVote.campaignMovieId) {
      clearPendingCampaignVote();
      return;
    }

    pendingVoteResumeRef.current = true;
    setActionError("");
    window.history.replaceState(null, "", `#${campaign.id}`);

    void (async () => {
      try {
        await authUser.getIdToken();
        const succeeded = await submitVoteForCampaign(campaign, pendingVote.campaignMovieId);
        if (succeeded) {
          clearPendingCampaignVote();
        } else {
          clearPendingCampaignVote();
          setActionError("Your sign-in worked, but the vote did not finish. Please tap Vote again.");
        }
      } finally {
        pendingVoteResumeRef.current = false;
      }
    })();
  }, [authUser, campaigns]);

  if (visible === null) {
    if (compact) {
      return (
        <div className="flex snap-x snap-mandatory gap-4 overflow-x-auto pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {Array.from({ length: 3 }).map((_, index) => (
            <div key={index} className="min-w-full snap-center rounded-2xl border border-line bg-paper p-5">
              <div className="skeleton h-5 w-2/3 rounded" />
              <div className="skeleton mt-3 h-3.5 w-1/2 rounded" />
              <div className="skeleton mt-5 h-20 w-full rounded-xl" />
            </div>
          ))}
        </div>
      );
    }

    return (
      <div className={compact ? "mx-auto grid w-full max-w-6xl grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3" : "grid grid-cols-1 gap-4 lg:grid-cols-2"}>
        {Array.from({ length: compact ? 3 : 6 }).map((_, index) => (
          <div key={index} className="rounded-2xl border border-line bg-paper p-5">
            <div className="skeleton h-5 w-2/3 rounded" />
            <div className="skeleton mt-3 h-3.5 w-1/2 rounded" />
            <div className="skeleton mt-5 h-20 w-full rounded-xl" />
          </div>
        ))}
      </div>
    );
  }

  if (compact) {
    return (
      <div>
        {actionError && (
          <p className="mb-4 rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-700">{actionError}</p>
        )}

        {visible.length === 0 ? (
          <div className="rounded-2xl border border-line bg-paper p-6 text-sm text-ink-soft">
            No active campaigns are available right now.
          </div>
        ) : (
          <div className="relative">
            <div
              ref={compactCarouselRef}
              onTouchStart={handleCompactCarouselTouchStart}
              onTouchEnd={handleCompactCarouselTouchEnd}
              onScroll={handleCompactCarouselScroll}
              className="flex snap-x snap-mandatory overflow-x-auto pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {visible.map((campaign) => {
              const rankedChoices = rankCampaignChoices(campaign.choices);
              const displayTitle = campaignTitleWithoutTheater(campaign);
              const totalVotes = rankedChoices.reduce((sum, choice) => sum + Math.max(0, Number(choice.voteCount || 0)), 0);
              const reservationCount = Math.max(0, Number(campaign.counts.backing || 0));
              const reservationThreshold = Math.max(1, Number(campaign.thresholds.backing || 1));
              const votingThreshold = Math.max(reservationThreshold, Number(campaign.thresholds.interested || calculateInterestThreshold(reservationThreshold)));
              const votedCampaignMovieId = campaign.viewerMovieVoteCampaignMovieId;
              const votePending = Boolean(pendingVoteById[campaign.id]);
              const supportPending = Boolean(pendingById[campaign.id]);
              const isHistoricalVoteCampaign = campaign.origin === "historical-vote";
              const isHistoricalMode = mode === "historical-votes";
              const canVoteAtAll = !isHistoricalVoteCampaign && !readOnly;
              const canVote = canVoteAtAll;
              const sectionLabel = readOnly
                ? (isHistoricalMode ? "Previous screening" : "Future screening")
                : (isHistoricalMode ? "Previous campaign" : "Active campaign");

              return (
                <article key={campaign.id} className="min-w-full snap-start snap-always rounded-2xl border border-line bg-paper p-5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold uppercase tracking-wide text-marquee">{sectionLabel}</p>
                      <h3 className="mt-2 font-display text-2xl font-semibold text-ink">{displayTitle}</h3>
                      <p className="mt-1 text-sm text-ink-soft">{campaign.dateWindowLabel} • {campaign.market}</p>
                    </div>
                    <div className="ml-2 flex shrink-0 items-center gap-2">
                      <a
                        href={`/campaigns#${campaign.id}`}
                        className="inline-flex items-center rounded-full border border-line px-3 py-1.5 text-[11px] font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                      >
                        {readOnly ? "Open screening" : "Open campaign"}
                      </a>
                      <InfoHoverIcon
                        label="Campaign rights info"
                        message={rightsInfoMessage(campaign.status)}
                      />
                    </div>
                  </div>

                  <div className="mt-4 rounded-2xl border border-line bg-cream p-3">
                    <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:grid sm:grid-cols-3 sm:overflow-visible sm:pb-0">
                      {rankedChoices.map((choice, idx) => {
                        const isVoted = votedCampaignMovieId === choice.campaignMovieId;
                        return (
                          <div key={`${campaign.id}-compact-${choice.campaignMovieId}`} className="min-w-[82%] snap-center sm:min-w-0">
                            <p className="mb-2 line-clamp-1 text-center text-xs font-semibold text-ink">{choice.title}</p>
                            <div className="overflow-hidden rounded-xl border border-line bg-paper">
                              <div className="relative aspect-[2/3] bg-gradient-to-br from-cream to-cream-soft">
                                {choice.posterUrl ? (
                                  <img src={choice.posterUrl} alt={`${choice.title} poster`} className="h-full w-full object-cover" loading="lazy" />
                                ) : (
                                  <div className="flex h-full w-full items-center justify-center px-3 text-center text-sm font-semibold leading-snug text-ink-soft">
                                    {choice.title}
                                  </div>
                                )}
                                <span className={`absolute left-2 top-2 rounded-full px-2 py-0.5 text-[10px] font-semibold ${rankBadgeClass(idx + 1)}`}>
                                  #{idx + 1}
                                </span>
                                <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/65 to-transparent px-2 pb-2 pt-8 text-xs font-medium text-white/95">
                                  {choice.voteCount} votes
                                </span>
                              </div>
                            </div>

                            <div className="mt-2 flex items-center gap-1.5">
                              {canVote ? (
                                <button
                                  type="button"
                                  disabled={votePending || !canVote}
                                  onClick={() => handleVote(campaign, choice.campaignMovieId)}
                                  className={`flex-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                                    isVoted
                                      ? "border-emerald/60 bg-emerald/10 text-emerald"
                                      : "border-line bg-paper text-ink-soft hover:border-marquee hover:text-marquee"
                                  }`}
                                >
                                  {isVoted ? "Voted ✓" : votePending ? "Saving…" : "Vote"}
                                </button>
                              ) : (
                                <span className="flex-1 rounded-full border border-line px-2.5 py-1 text-center text-[11px] font-semibold text-ink-faint">Voting closed</span>
                              )}

                              <button
                                type="button"
                                onClick={() => openTrailerSearch(choice.title)}
                                aria-label={`Watch trailer for ${choice.title}`}
                                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line px-2 py-1 text-[11px] font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                              >
                                <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8">
                                  <rect x="3" y="5" width="18" height="14" rx="3" />
                                  <path d="M10 9v6l5-3-5-3z" fill="currentColor" stroke="none" />
                                </svg>
                                <span>Trailer</span>
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={supportPending || isHistoricalVoteCampaign || readOnly}
                          onClick={() => handleSupport(campaign, campaign.viewerSupport === "backing" ? "none" : "backing")}
                          className={`rounded-full border px-2.5 py-1.5 text-[10px] font-semibold whitespace-nowrap transition-colors ${campaign.viewerSupport === "backing" ? "border-rose bg-rose/10 text-rose" : "border-line text-ink-soft hover:border-rose hover:text-rose"}`}
                        >
                          {supportPending
                            ? "Saving…"
                            : campaign.viewerSupport === "backing"
                              ? `🎟️ Unreserve ${reservationCount}/${reservationThreshold}`
                              : `🎟️ Reserve ${reservationCount}/${reservationThreshold}`}
                        </button>
                        <InfoHoverIcon
                          label="What is Reserve?"
                          message={RESERVE_INFO_MESSAGE}
                        />
                      </div>
                      <span className="inline-flex items-center gap-1 rounded-full border border-marquee/35 bg-marquee/10 px-2.5 py-1.5 text-[10px] font-semibold whitespace-nowrap text-marquee">
                        🗳️ Votes {totalVotes.toLocaleString()}/{votingThreshold}
                      </span>
                    </div>
                  </div>

                </article>
              );
            })}
            </div>

            {visible.length > 1 && (
              <>
                <button
                  type="button"
                  onClick={() => scrollCompactCarouselByDirection(-1)}
                  className="absolute left-0 top-1/2 -translate-y-1/2 hidden sm:inline-flex items-center justify-center h-10 w-10 rounded-full bg-white/80 hover:bg-white shadow-md z-10 text-ink"
                  aria-label="Previous campaign"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                  </svg>
                </button>

                <button
                  type="button"
                  onClick={() => scrollCompactCarouselByDirection(1)}
                  className="absolute right-0 top-1/2 -translate-y-1/2 hidden sm:inline-flex items-center justify-center h-10 w-10 rounded-full bg-white/80 hover:bg-white shadow-md z-10 text-ink"
                  aria-label="Next campaign"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                </button>
              </>
            )}
          </div>
        )}

        {visible.length > 1 && (
          <div className="mt-3 flex items-center justify-center gap-1.5" aria-label="Active campaign carousel pagination">
            {visible.map((campaign, index) => {
              const isActive = index === activeCompactCampaignIndex;
              return (
                <button
                  key={`${campaign.id}-compact-dot`}
                  type="button"
                  onClick={() => {
                    const container = compactCarouselRef.current;
                    const target = container?.children.item(index) as HTMLElement | null;
                    if (!container || !target) return;
                    container.scrollTo({ left: target.offsetLeft, behavior: "smooth" });
                  }}
                  aria-label={`Go to campaign ${index + 1}`}
                  className={`inline-flex h-2.5 w-2.5 rounded-full transition-colors ${isActive ? "bg-marquee" : "bg-line hover:bg-ink-faint"}`}
                />
              );
            })}
          </div>
        )}

        {visible.length > 1 && (
          <p className="mt-3 text-center text-xs text-ink-faint">Swipe or scroll horizontally to browse campaigns.</p>
        )}
        {availabilityModal}
        {voteSuccessModal}
      </div>
    );
  }

  return (
    <div>
      {reserveModal
        ? createPortal(
            <ReservePaymentModal
              clientSecret={reserveModal.clientSecret}
              publishableKey={reserveModal.publishableKey}
              minAmountCents={reserveModal.minPledgeCents}
              licensingFeeCents={reserveModal.licensingFeeCents}
              totalPledgedCents={reserveModal.totalPledgedCents}
              campaignTitle={reserveModal.campaign.title}
              onSuccess={handleReserveCardSaved}
              onCancel={() => setReserveModal(null)}
            />,
            document.body,
          )
        : null}
      {!compact && actionError && (
        <p className="mb-4 rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-700">{actionError}</p>
      )}

      <div ref={floatingCreateTriggerRef} className="h-px" aria-hidden="true" />

      {!compact && showSearch && (
        <div className={isFeedLayout ? "mx-auto mb-5 w-full max-w-6xl" : "mb-5"}>
          <div className="flex items-center gap-2">
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={isMobileViewport ? "Search campaigns" : "Search campaigns by movies or campaign title"}
              className="w-full min-w-0 flex-1 rounded-xl border border-line bg-paper px-4 py-3 text-base text-ink outline-none transition-colors focus:border-marquee sm:text-sm"
            />
            {allowDateSortControls && (
              <div className="relative shrink-0">
                <svg
                  viewBox="0 0 24 24"
                  className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  aria-hidden="true"
                >
                  <path d="M4 7h16" />
                  <path d="M7 12h10" />
                  <path d="M10 17h4" />
                </svg>
                <select
                  value={dateSortOrder}
                  onChange={(event) => setDateSortOrder(event.target.value === "date-asc" ? "date-asc" : "date-desc")}
                  className="h-10 rounded-xl border border-line bg-paper pl-7 pr-7 text-xs font-medium text-ink-soft outline-none transition-colors hover:border-marquee hover:text-marquee"
                  aria-label="Sort screenings by date"
                >
                  <option value="date-desc">Newest</option>
                  <option value="date-asc">Oldest</option>
                </select>
              </div>
            )}
            <div className="relative shrink-0" ref={datePickerRef}>
              <button
                type="button"
                onClick={() => setShowDateFilter((prev) => !prev)}
                className={`inline-flex items-center justify-center gap-2 rounded-xl border px-3 py-3 text-sm font-medium transition-colors ${selectedRange?.from ? "border-marquee text-marquee" : "border-line text-ink-soft hover:border-marquee hover:text-marquee"}`}
                aria-label="Filter campaigns by date range"
              >
                <span aria-hidden="true">📅</span>
                <span>{formatRangeLabel(selectedRange)}</span>
              </button>

              {showDateFilter && (
                <>
                  <button
                    type="button"
                    className="fixed inset-0 z-20 bg-black/20 sm:hidden"
                    onClick={() => setShowDateFilter(false)}
                    aria-label="Close date range picker"
                  />
                  <div className="fixed inset-x-3 top-28 z-30 rounded-2xl border border-line bg-paper p-3 shadow-[0_20px_40px_-16px_rgba(0,0,0,0.55)] sm:absolute sm:right-0 sm:top-[calc(100%+8px)] sm:inset-x-auto sm:w-[21rem] sm:rounded-xl">
                    <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Choose date range</p>
                    <DayPicker
                      mode="range"
                      selected={selectedRange}
                      onSelect={setSelectedRange}
                      numberOfMonths={datePickerMonths}
                      pagedNavigation
                      showOutsideDays
                      className="rv-date-picker text-sm"
                    />
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedRange(undefined)}
                        className="rounded-lg border border-line px-3 py-1.5 text-xs font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                      >
                        Clear
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowDateFilter(false)}
                        className="rounded-lg bg-marquee px-3 py-1.5 text-xs font-semibold text-white"
                      >
                        Done
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {isAdminUser && mode === "all" && (
        <label className="mb-4 flex w-fit cursor-pointer items-center gap-2 text-xs font-semibold text-ink-soft">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(event) => setShowArchived(event.target.checked)}
            className="h-3.5 w-3.5 accent-marquee"
          />
          Show archived campaigns
        </label>
      )}

      <AdminPostVoteExperimentMetrics
        adminEmail={signedInEmail}
        visible={Boolean(isAdminUser && mode === "all")}
      />

      <div ref={feedContainerRef} className={gridContainerClass}>
        {isFeedLayout ? (
          visible.length === 0 ? (
            <div className="rounded-2xl border border-line bg-paper p-6 text-sm text-ink-soft">
              {mode === "historical-votes"
                ? "No previous vote campaigns are available yet for this theater."
                : "No campaigns match your filters right now."}
            </div>
          ) : (
          <div className="snap-y snap-mandatory space-y-4">
            {visible.map((campaign) => {
              const rankedChoices = rankCampaignChoices(campaign.choices);
              const displayTitle = campaignTitleWithoutTheater(campaign);
              const chosenMovie = rankedChoices[0]?.title || campaign.selectedMovieTitle || "Movie TBD";
              const supportPending = Boolean(pendingById[campaign.id]);
              const votePending = Boolean(pendingVoteById[campaign.id]);
              const adminPending = Boolean(adminPendingById[campaign.id]);
              const adminDraftStatus = adminStatusById[campaign.id] || campaign.status;
              const adminDraftMovie = adminMovieById[campaign.id] ?? (campaign.selectedMovieTitle || "");
              const adminDraftTicket = adminTicketById[campaign.id] ?? (campaign.ticketUrl || "");
              const adminDraftPrice = adminPriceById[campaign.id] ?? (campaign.ticketPriceCents ? (campaign.ticketPriceCents / 100).toFixed(2) : "");
              const adminDraftFee = adminFeeById[campaign.id] ?? (campaign.licensingFeeCents ? (campaign.licensingFeeCents / 100).toFixed(2) : "");
              const adminDraftDateStart = adminDateStartById[campaign.id] ?? (campaign.campaignWindow?.startDate || "");
              const adminDraftDateEnd = adminDateEndById[campaign.id] ?? (campaign.campaignWindow?.endDate || "");
              const adminDraftNote = adminNoteById[campaign.id] || "";
              const reservationCount = Math.max(0, Number(campaign.counts.backing || 0));
              const reservationThreshold = Math.max(1, Number(campaign.thresholds.backing || 1));
              const votingCount = Math.max(0, Number(campaign.counts.interested || 0));
              const votingThreshold = Math.max(reservationThreshold, Number(campaign.thresholds.interested || calculateInterestThreshold(reservationThreshold)));
              const votedCampaignMovieId = campaign.viewerMovieVoteCampaignMovieId;
              const isHistoricalVoteCampaign = campaign.origin === "historical-vote";
              const isHistoricalMode = mode === "historical-votes";
              const canVoteAtAll = !isHistoricalVoteCampaign && !readOnly;
              const canVote = canVoteAtAll;
              const leadLabel = readOnly ? "Winner" : "Leading";
              const sectionLabel = readOnly
                ? (isHistoricalMode ? "Previous screening" : "Future screening")
                : (isHistoricalMode ? "Previous campaign" : "Active campaign");
              const displayTheater = getDisplayTheaterName(campaign);
              const totalVotes = rankedChoices.reduce((sum, choice) => sum + Math.max(0, Number(choice.voteCount || 0)), 0);
              const showReserveChip = readOnly ? reservationCount > 0 : true;
              const showVotesChip = totalVotes > 0;
              const prefersSelectedMovie =
                isHistoricalVoteCampaign || ["completed", "confirmed", "screening"].includes(String(campaign.status || ""));
              const highlightedComparable = comparableTitle(
                prefersSelectedMovie && campaign.selectedMovieTitle
                  ? campaign.selectedMovieTitle
                  : (rankedChoices[0]?.title || campaign.selectedMovieTitle || ""),
              );
              return (
                <article id={campaign.id} key={campaign.id} className="snap-start snap-always flex scroll-mt-24 flex-col rounded-2xl border border-line bg-paper p-5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold uppercase tracking-wide text-marquee">{sectionLabel}</p>
                      <h3 className="mt-2 font-display text-2xl font-semibold text-ink">{readOnly ? campaignTitleWithoutTheater(campaign) : displayTitle}</h3>
                      <p className="mt-1 text-sm text-ink-soft">{campaign.dateWindowLabel} • {campaign.market}</p>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-2">
                      <InfoHoverIcon
                        label="Campaign rights info"
                        message={rightsInfoMessage(campaign.status)}
                      />
                      {campaign.ticketUrl && (
                        <a
                          href={campaign.ticketUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-full border border-emerald/35 bg-emerald/10 px-3 py-1.5 text-[11px] font-semibold text-emerald transition-colors hover:bg-emerald/20"
                        >
                          <span aria-hidden="true">🎟️</span>
                          <span>Get Tickets</span>
                        </a>
                      )}
                    </div>
                  </div>

                  <div className="mt-2.5 overflow-hidden rounded-2xl border border-line bg-cream p-3">
                    <div className="mb-2 flex items-center justify-start gap-2 px-1">
                      <p className="text-[11px] text-ink-soft">
                        {leadLabel}
                        {readOnly && displayTheater ? ` @ ${displayTheater}` : ""}: <span className="font-semibold text-ink">{chosenMovie}</span>
                      </p>
                    </div>

                    <div
                      onScroll={(event) => handleCarouselScroll(campaign.id, event)}
                      className="flex snap-x snap-mandatory overflow-x-auto [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:hidden"
                    >
                      {rankedChoices.map((choice, idx) => {
                        const currentRank = idx + 1;
                        const statusText = availabilityTagText(choice.availabilityStatus);
                        const statusClass = availabilityClass(choice.availabilityStatus);
                        const isVoted = votedCampaignMovieId === choice.campaignMovieId;
                        const isHighlighted = comparableTitle(choice.title) === highlightedComparable;

                        return (
                          <div key={`${campaign.id}-feed-mobile-${choice.campaignMovieId}`} className="w-full shrink-0 snap-center px-1 py-0.5">
                            <div className="mx-auto max-w-[210px]">
                              <div
                                className={`group relative overflow-hidden rounded-xl border text-left ${
                                  isHighlighted ? "border-emerald/60 ring-2 ring-emerald/30" : "border-line"
                                }`}
                              >
                                <div className="relative aspect-[2/3] w-full bg-gradient-to-br from-cream to-cream-soft">
                                  {choice.posterUrl ? (
                                    <img src={choice.posterUrl} alt={`${choice.title} poster`} className="h-full w-full object-cover" loading="lazy" />
                                  ) : (
                                    <div className="flex h-full w-full items-center justify-center px-2 text-center text-[11px] font-semibold leading-snug text-ink-soft">
                                      {choice.title}
                                    </div>
                                  )}
                                  <span className={`absolute left-2 top-2 rounded-full px-2 py-0.5 text-[10px] font-semibold ${rankBadgeClass(currentRank)}`}>
                                    #{currentRank}
                                  </span>
                                  <span className={`absolute right-2 top-2 rounded-full px-2 py-0.5 text-[10px] font-medium ${statusClass}`}>
                                    {statusText}
                                  </span>
                                  <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent px-2 pb-2 pt-8 text-xs font-medium text-white/95">
                                    {choice.voteCount} votes
                                  </span>
                                </div>
                              </div>

                              <div className="mt-2.5 flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={votePending || !canVote}
                                  onClick={() => handleVote(campaign, choice.campaignMovieId)}
                                  className={`flex-1 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${
                                    isVoted
                                      ? "border-emerald/60 bg-emerald/10 text-emerald"
                                      : "border-line bg-paper text-ink-soft hover:border-marquee hover:text-marquee"
                                  }`}
                                >
                                  {!canVote ? "Voting closed" : isVoted ? "Voted ✓" : votePending ? "Saving…" : "Vote"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openTrailerSearch(choice.title)}
                                  aria-label={`Watch trailer for ${choice.title}`}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line px-2 py-1.5 text-[11px] font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                                >
                                  <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8">
                                    <rect x="3" y="5" width="18" height="14" rx="3" />
                                    <path d="M10 9v6l5-3-5-3z" fill="currentColor" stroke="none" />
                                  </svg>
                                  <span>Trailer</span>
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {rankedChoices.length > 1 && (
                      <div className="mt-2 flex items-center justify-center gap-1.5 sm:hidden" aria-label="Movie carousel pagination">
                        {rankedChoices.map((choice, idx) => {
                          const activeIndex = Math.max(0, Math.min(rankedChoices.length - 1, activeChoiceByCampaignId[campaign.id] ?? 0));
                          const isActive = idx === activeIndex;
                          return (
                            <span
                              key={`${campaign.id}-dot-${choice.campaignMovieId}`}
                              className={`inline-flex h-1.5 w-1.5 rounded-full ${isActive ? "bg-ink" : "bg-line"}`}
                            />
                          );
                        })}
                      </div>
                    )}

                    <div className="hidden grid-cols-3 gap-2 sm:grid">
                      {rankedChoices.map((choice, idx) => {
                        const currentRank = idx + 1;
                        const statusText = availabilityTagText(choice.availabilityStatus);
                        const statusClass = availabilityClass(choice.availabilityStatus);
                        const isVoted = votedCampaignMovieId === choice.campaignMovieId;
                        const isHighlighted = comparableTitle(choice.title) === highlightedComparable;

                        return (
                          <div
                            key={`${campaign.id}-feed-desktop-${choice.campaignMovieId}`}
                            className={`group relative overflow-hidden rounded-xl border bg-paper text-left ${
                              isHighlighted ? "border-emerald/60 ring-2 ring-emerald/30" : "border-line"
                            }`}
                          >
                            <div className="relative aspect-[2/3] w-full bg-gradient-to-br from-cream to-cream-soft">
                              {choice.posterUrl ? (
                                <img src={choice.posterUrl} alt={`${choice.title} poster`} className="h-full w-full object-cover" loading="lazy" />
                              ) : (
                                <div className="flex h-full w-full items-center justify-center px-2 text-center text-[11px] font-semibold leading-snug text-ink-soft">
                                  {choice.title}
                                </div>
                              )}
                              <span className={`absolute left-1.5 top-1.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${rankBadgeClass(currentRank)}`}>
                                #{currentRank}
                              </span>
                              <span className={`absolute right-1.5 top-1.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${statusClass}`}>
                                {statusText}
                              </span>
                              <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/65 to-transparent px-1.5 pb-1.5 pt-6 text-[10px] font-medium text-white/95">
                                {choice.voteCount} votes
                              </span>
                            </div>

                            <div className="border-t border-line bg-paper p-2">
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={votePending || !canVote}
                                  onClick={() => handleVote(campaign, choice.campaignMovieId)}
                                  className={`flex-1 rounded-full border px-2.5 py-1 text-[10px] font-semibold transition-colors ${
                                    isVoted
                                      ? "border-emerald/60 bg-emerald/10 text-emerald"
                                      : "border-line bg-paper text-ink-soft hover:border-marquee hover:text-marquee"
                                  }`}
                                >
                                  {!canVote ? "Voting closed" : isVoted ? "Voted ✓" : votePending ? "Saving…" : "Vote"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openTrailerSearch(choice.title)}
                                  aria-label={`Watch trailer for ${choice.title}`}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line px-2 py-1 text-[10px] font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                                >
                                  <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.8">
                                    <rect x="3" y="5" width="18" height="14" rx="3" />
                                    <path d="M10 9v6l5-3-5-3z" fill="currentColor" stroke="none" />
                                  </svg>
                                  <span>Trailer</span>
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        {showReserveChip && (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={supportPending || isHistoricalVoteCampaign || readOnly}
                              onClick={() => handleSupport(campaign, campaign.viewerSupport === "backing" ? "none" : "backing")}
                              className={`rounded-full border px-2.5 py-1.5 text-[10px] font-semibold whitespace-nowrap transition-colors ${campaign.viewerSupport === "backing" ? "border-rose bg-rose/10 text-rose" : "border-line text-ink-soft hover:border-rose hover:text-rose"}`}
                            >
                              {supportPending
                                ? "Saving…"
                                : campaign.viewerSupport === "backing"
                                  ? `🎟️ Unreserve ${reservationCount}/${reservationThreshold}`
                                  : `🎟️ Reserve ${reservationCount}/${reservationThreshold}`}
                            </button>
                            <InfoHoverIcon
                              label="What is Reserve?"
                              message={RESERVE_INFO_MESSAGE}
                            />
                          </div>
                        )}
                        {showVotesChip && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-marquee/35 bg-marquee/10 px-2.5 py-1.5 text-[10px] font-semibold whitespace-nowrap text-marquee">
                            🗳️ Votes {totalVotes.toLocaleString()}{isHistoricalMode ? "" : `/${votingThreshold}`}
                          </span>
                        )}
                      </div>

                      <div className="ml-auto flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleShare(campaign)}
                          aria-label="Share campaign"
                          className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-line text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                        >
                          <svg viewBox="0 0 24 24" className="h-4.5 w-4.5" fill="none" stroke="currentColor" strokeWidth="1.8">
                            <path d="M22 2 11 13" />
                            <path d="m22 2-7 20-4-9-9-4 20-7z" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(pendingBookmarkById[campaign.id])}
                          onClick={() => handleBookmark(campaign)}
                          aria-label={bookmarkedById[campaign.id] ? "Remove bookmark" : "Bookmark campaign"}
                          className={`inline-flex h-8 w-8 items-center justify-center rounded-full border transition-colors ${
                            bookmarkedById[campaign.id]
                              ? "border-rose/60 bg-rose/10 text-rose"
                              : "border-line text-ink-soft hover:border-rose hover:text-rose"
                          }`}
                        >
                          <svg viewBox="0 0 24 24" className="h-4.5 w-4.5" fill={bookmarkedById[campaign.id] ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8">
                            <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z" />
                          </svg>
                        </button>
                      </div>
                    </div>

                    {isAdminUser && allowHistoricalAdminControls && isHistoricalMode && readOnly && (
                      <div className="mt-3 rounded-xl border border-line bg-paper/80 p-2.5">
                        <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Admin screening outcome</p>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={adminPending}
                            onClick={() => handleAdminSetHistoricalOutcome(campaign, "scheduled")}
                            className={`rounded-full border px-3 py-1.5 text-[11px] font-semibold transition-colors ${campaign.status === "scheduled" ? "border-emerald/40 bg-emerald/10 text-emerald" : "border-line text-ink-soft hover:text-ink"}`}
                          >
                            Scheduled
                          </button>
                          <button
                            type="button"
                            disabled={adminPending}
                            onClick={() => handleAdminSetHistoricalOutcome(campaign, "cancelled")}
                            className={`rounded-full border px-3 py-1.5 text-[11px] font-semibold transition-colors ${campaign.status === "cancelled" ? "border-red-300 bg-red-50 text-red-700" : "border-line text-ink-soft hover:text-ink"}`}
                          >
                            Cancelled
                          </button>
                        </div>
                      </div>
                    )}

                    {!readOnly &&
                      !isHistoricalVoteCampaign &&
                      ["active", "licensing-pending"].includes(String(campaign.status || "")) &&
                      Boolean(signedInEmail) &&
                      (signedInEmail === String(campaign.createdByEmail || "").toLowerCase() || isAdminUser) && (
                      <button
                        type="button"
                        onClick={() => openEditMovies(campaign)}
                        className="mt-3 w-fit rounded-full border border-line px-3 py-1.5 text-[11px] font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                      >
                        ✏️ Edit movies
                      </button>
                    )}

                    {isAdminUser && !isHistoricalVoteCampaign && !readOnly && (
                      <div className="mt-3 rounded-xl border border-line bg-paper/80 p-2.5">
                        <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Admin controls</p>
                        <div className="mt-2 grid gap-2 sm:grid-cols-2">
                          <select
                            value={adminDraftStatus}
                            onChange={(event) =>
                              setAdminStatusById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                            }
                            className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                          >
                            {adminStatusOptions.map((option) => (
                              <option key={option} value={option}>
                                {option}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            value={adminDraftMovie}
                            onChange={(event) =>
                              setAdminMovieById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                            }
                            placeholder="Selected movie title"
                            className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                          />
                        </div>
                        <input
                          type="url"
                          value={adminDraftTicket}
                          onChange={(event) =>
                            setAdminTicketById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                          }
                          placeholder="Ticket URL (https://...)"
                          className="mt-2 w-full rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                        />
                        <input
                          type="number"
                          min="0.5"
                          step="0.01"
                          inputMode="decimal"
                          value={adminDraftPrice}
                          onChange={(event) =>
                            setAdminPriceById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                          }
                          placeholder="Ticket price $ (charged when scheduled)"
                          className="mt-2 w-full rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                        />
                        <input
                          type="number"
                          min="1"
                          step="0.01"
                          inputMode="decimal"
                          value={adminDraftFee}
                          onChange={(event) =>
                            setAdminFeeById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                          }
                          placeholder="Licensing fee $ (pledge target)"
                          className="mt-2 w-full rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                        />
                        <div className="mt-2 grid gap-2 sm:grid-cols-2">
                          <label className="grid gap-1">
                            <span className="text-[10px] font-semibold text-ink-faint">Campaign start date</span>
                            <input
                              type="date"
                              value={adminDraftDateStart}
                              onChange={(event) =>
                                setAdminDateStartById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                              }
                              className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                            />
                          </label>
                          <label className="grid gap-1">
                            <span className="text-[10px] font-semibold text-ink-faint">Campaign end date</span>
                            <input
                              type="date"
                              value={adminDraftDateEnd}
                              onChange={(event) =>
                                setAdminDateEndById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                              }
                              className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                            />
                          </label>
                        </div>
                        <div className="mt-2 grid gap-2 sm:grid-cols-3">
                          {campaign.choices.map((choice) => {
                            const draftAvailability =
                              adminAvailabilityByCampaignId[campaign.id]?.[choice.campaignMovieId] || choice.availabilityStatus;
                            return (
                              <label key={`${campaign.id}-feed-admin-${choice.campaignMovieId}`} className="grid gap-1">
                                <span className="line-clamp-1 text-[10px] text-ink-faint">{choice.title}</span>
                                <select
                                  value={draftAvailability}
                                  onChange={(event) =>
                                    setAdminAvailabilityByCampaignId((prev) => ({
                                      ...prev,
                                      [campaign.id]: {
                                        ...(prev[campaign.id] || {}),
                                        [choice.campaignMovieId]: event.target.value,
                                      },
                                    }))
                                  }
                                  className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                                >
                                  <option value="not-checked">not-checked</option>
                                  <option value="awaiting-theater-check">awaiting-theater-check</option>
                                  <option value="available">available</option>
                                  <option value="unavailable">unavailable</option>
                                </select>
                              </label>
                            );
                          })}
                        </div>
                        <AdminAvailabilitySummary campaignId={campaign.id} />
                        <textarea
                          rows={2}
                          value={adminDraftNote}
                          onChange={(event) =>
                            setAdminNoteById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                          }
                          placeholder="Internal note (optional)"
                          className="mt-2 w-full rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                        />
                        <button
                          type="button"
                          disabled={adminPending}
                          onClick={() => handleAdminUpdate(campaign)}
                          className="mx-auto mt-3 block rounded-full bg-marquee px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-marquee-dark disabled:opacity-60"
                        >
                          {adminPending ? "Updating…" : "Update campaign"}
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
          )
        ) : (
          visible.length === 0 ? (
            <div className="rounded-2xl border border-line bg-paper p-6 text-sm text-ink-soft lg:col-span-2">
              {mode === "historical-votes"
                ? "No previous vote campaigns are available yet for this theater."
                : "No campaigns match your filters right now."}
            </div>
          ) : (
          visible.map((campaign) => {
            const rankedChoices = rankCampaignChoices(campaign.choices);
            const totalVotes = rankedChoices.reduce((sum, choice) => sum + Math.max(0, Number(choice.voteCount || 0)), 0);
            const votePct = meter(totalVotes, campaign.thresholds.interested);
            const backingPct = meter(campaign.counts.backing, campaign.thresholds.backing);
            const reservationCount = Math.max(0, Number(campaign.counts.backing || 0));
            const reservationThreshold = Math.max(1, Number(campaign.thresholds.backing || 1));
            const votingThreshold = Math.max(reservationThreshold, Number(campaign.thresholds.interested || calculateInterestThreshold(reservationThreshold)));
            const displayTitle = campaignTitleWithTheater(campaign);
            const chosenMovie = rankedChoices[0]?.title || campaign.selectedMovieTitle || "Movie TBD";
            const supportPending = Boolean(pendingById[campaign.id]);
            const votePending = Boolean(pendingVoteById[campaign.id]);
            const adminPending = Boolean(adminPendingById[campaign.id]);
            const adminDraftStatus = adminStatusById[campaign.id] || campaign.status;
            const adminDraftMovie = adminMovieById[campaign.id] ?? (campaign.selectedMovieTitle || "");
            const adminDraftTicket = adminTicketById[campaign.id] ?? (campaign.ticketUrl || "");
            const adminDraftPrice = adminPriceById[campaign.id] ?? (campaign.ticketPriceCents ? (campaign.ticketPriceCents / 100).toFixed(2) : "");
            const adminDraftFee = adminFeeById[campaign.id] ?? (campaign.licensingFeeCents ? (campaign.licensingFeeCents / 100).toFixed(2) : "");
            const adminDraftDateStart = adminDateStartById[campaign.id] ?? (campaign.campaignWindow?.startDate || "");
            const adminDraftDateEnd = adminDateEndById[campaign.id] ?? (campaign.campaignWindow?.endDate || "");
            const adminDraftNote = adminNoteById[campaign.id] || "";
            const rankedTitles = rankedChoices.map((choice) => choice.title).filter(Boolean).join(" • ");
            const selectedComparable = comparableTitle(chosenMovie);
            const votedCampaignMovieId = campaign.viewerMovieVoteCampaignMovieId;
            const isHistoricalVoteCampaign = campaign.origin === "historical-vote";
            const isHistoricalMode = mode === "historical-votes";
            const canVoteAtAll = !isHistoricalVoteCampaign && !readOnly;
            const canVoteNow = canVoteAtAll;
            const leadLabel = readOnly ? "Winner" : "Leading";
            const displayTheater = getDisplayTheaterName(campaign);
            const prefersSelectedMovie =
              isHistoricalVoteCampaign || ["completed", "confirmed", "screening"].includes(String(campaign.status || ""));
            const highlightedComparable = comparableTitle(
              prefersSelectedMovie && campaign.selectedMovieTitle
                ? campaign.selectedMovieTitle
                : (rankedChoices[0]?.title || campaign.selectedMovieTitle || ""),
            );

            return (
              <article id={campaign.id} key={campaign.id} className="rounded-2xl border border-line bg-paper p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`rounded-full border px-2.5 py-1 text-[11px] font-semibold ${statusTone[campaign.status] || statusTone.active}`}>
                      {statusLabel[campaign.status] || campaign.status}
                    </span>
                    <span className={`rounded-full border px-2.5 py-1 text-[10px] font-semibold ${rightsTagClass(campaign.status)}`}>
                      {rightsTagText(campaign.status)}
                    </span>
                    <span className="text-xs text-ink-faint">{campaign.market}</span>
                  </div>
                  <InfoHoverIcon
                    label="Campaign rights info"
                    message={rightsInfoMessage(campaign.status)}
                  />
                </div>

                <div className="mt-3 flex items-start justify-between gap-3">
                  <h3 className="font-display text-2xl font-semibold text-ink">{readOnly ? campaignTitleWithoutTheater(campaign) : displayTitle}</h3>
                  {campaign.ticketUrl && (
                    <a
                      href={campaign.ticketUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald/35 bg-emerald/10 px-3 py-1.5 text-xs font-semibold text-emerald transition-colors hover:bg-emerald/20"
                    >
                      <span aria-hidden="true">🎟️</span>
                      <span>Get Tickets</span>
                    </a>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <p className="text-sm text-ink-soft">Date: {campaign.dateWindowLabel}</p>
                  <span className={`rounded-full border px-2.5 py-1 text-[10px] font-semibold ${statusTone[campaign.status] || statusTone.active}`}>
                    {statusLabel[campaign.status] || campaign.status}
                  </span>
                  <span className={`rounded-full border px-2.5 py-1 text-[10px] font-semibold ${rightsTagClass(campaign.status)}`}>
                    {rightsTagText(campaign.status)}
                  </span>
                </div>
                {campaign.createdByEmail && (
                  <p className="mt-1 text-xs text-ink-faint">Created by {campaign.createdByEmail}</p>
                )}

                <div className="mt-4 rounded-2xl border border-line bg-cream p-3">
                  <div className="mb-3 flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold uppercase tracking-wide text-ink-faint">Community Vote</p>
                    <p className="text-xs text-ink-soft">{leadLabel}{readOnly && displayTheater ? ` @ ${displayTheater}` : ""}: <span className="font-semibold text-ink">{chosenMovie}</span></p>
                  </div>

                  <div className="grid grid-cols-3 gap-2.5">
                    {rankedChoices.map((choice, idx) => {
                      const currentRank = idx + 1;
                      const statusText = availabilityTagText(choice.availabilityStatus);
                      const statusClass = availabilityClass(choice.availabilityStatus);
                      const isLeader = comparableTitle(choice.title) === selectedComparable;
                      const isHighlighted = comparableTitle(choice.title) === highlightedComparable;
                      const isVoted = votedCampaignMovieId === choice.campaignMovieId;

                      return (
                        <div
                          key={`${campaign.id}-feed-${choice.campaignMovieId}`}
                          className={`overflow-hidden rounded-xl border bg-paper ${
                            isHighlighted || isLeader
                              ? "border-emerald/60 ring-2 ring-emerald/35"
                              : "border-line"
                          }`}
                        >
                          <div className="relative aspect-[2/3] bg-gradient-to-br from-cream to-cream-soft">
                            {choice.posterUrl ? (
                              <img
                                src={choice.posterUrl}
                                alt={`${choice.title} poster`}
                                className="h-full w-full object-cover"
                                loading="lazy"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center px-2 text-center text-[11px] font-semibold leading-snug text-ink-soft">
                                {choice.title}
                              </div>
                            )}
                            <span className={`absolute left-1.5 top-1.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${rankBadgeClass(currentRank)}`}>
                              #{currentRank}
                            </span>
                            <span className={`absolute right-1.5 top-1.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${statusClass}`}>
                              {statusText}
                            </span>
                            {isVoted && (
                              <span className="absolute right-1.5 top-7 rounded-full bg-emerald px-1.5 py-0.5 text-[10px] font-semibold text-white">
                                Voted ✓
                              </span>
                            )}
                          </div>
                          <div className="space-y-1 p-2.5">
                            <p className="line-clamp-2 text-[11px] font-semibold leading-tight text-ink">{choice.title}</p>
                            <p className="text-[11px] text-ink-soft">{choice.voteCount} votes</p>
                            {canVoteAtAll && (
                              <div className="mt-1 grid grid-cols-[1fr_auto] gap-1.5">
                                <button
                                  type="button"
                                  disabled={votePending || !canVoteNow}
                                  onClick={() => handleVote(campaign, choice.campaignMovieId)}
                                  className={`w-full rounded-full border px-2 py-1 text-[10px] font-semibold transition-colors ${
                                    isVoted
                                      ? "border-emerald/50 bg-emerald/10 text-emerald"
                                      : "border-line text-ink-soft hover:border-marquee hover:text-marquee"
                                  }`}
                                >
                                  {isVoted ? "Voted ✓" : votePending ? "Saving…" : "Vote"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openTrailerSearch(choice.title)}
                                  aria-label={`Watch trailer for ${choice.title}`}
                                  className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-line text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                                >
                                  <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.8">
                                    <rect x="3" y="5" width="18" height="14" rx="3" />
                                    <path d="M10 9v6l5-3-5-3z" fill="currentColor" stroke="none" />
                                  </svg>
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <p className="mt-3 text-xs leading-relaxed text-ink-soft">
                    {rankedTitles || "No ranked picks yet."}
                  </p>
                </div>

                <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="rounded-xl border border-marquee/30 bg-gradient-to-br from-marquee/10 to-paper px-3 py-3">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-marquee">🗳️ Votes</p>
                    <div className="mt-1 flex items-end justify-between gap-2">
                      <p className="text-sm font-semibold text-ink">{totalVotes.toLocaleString()}</p>
                      {canVoteAtAll && !isHistoricalMode && <p className="text-[11px] font-semibold text-marquee">{votePct}%</p>}
                    </div>
                    {canVoteAtAll && !isHistoricalMode && (
                      <div className="mt-2 h-2 overflow-hidden rounded-full bg-cream-soft">
                        <div className="h-full rounded-full bg-marquee" style={{ width: `${votePct}%` }} />
                      </div>
                    )}
                  </div>
                  <div className="rounded-xl border border-rose/30 bg-gradient-to-br from-rose/10 to-paper px-3 py-3">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-rose">🎟️ Reservations</p>
                      {!isHistoricalVoteCampaign && !readOnly && (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={supportPending}
                            onClick={() => handleSupport(campaign, campaign.viewerSupport === "backing" ? "none" : "backing")}
                            className={`rounded-full border px-2.5 py-1 text-[10px] font-semibold whitespace-nowrap transition-colors ${campaign.viewerSupport === "backing" ? "border-rose bg-rose/10 text-rose" : "border-line text-ink-soft hover:border-rose hover:text-rose"}`}
                          >
                            {supportPending
                              ? "Saving…"
                              : campaign.viewerSupport === "backing"
                                ? "Unreserve"
                                : "Reserve"}
                          </button>
                          <InfoHoverIcon
                            label="What is Reserve?"
                            message={RESERVE_INFO_MESSAGE}
                          />
                        </div>
                      )}
                    </div>
                    <div className="mt-1 flex items-end justify-between gap-2">
                      <p className="text-sm font-semibold text-ink">{campaign.counts.backing} / {campaign.thresholds.backing}</p>
                      <p className="text-[11px] font-semibold text-rose">{backingPct}%</p>
                    </div>
                    <div className="mt-2 h-2 overflow-hidden rounded-full bg-cream-soft">
                      <div className="h-full rounded-full bg-rose" style={{ width: `${backingPct}%` }} />
                    </div>
                  </div>
                </div>

                {!compact &&
                  !readOnly &&
                  !isHistoricalVoteCampaign &&
                  ["active", "licensing-pending"].includes(String(campaign.status || "")) &&
                  Boolean(signedInEmail) &&
                  (signedInEmail === String(campaign.createdByEmail || "").toLowerCase() || isAdminUser) && (
                  <button
                    type="button"
                    onClick={() => openEditMovies(campaign)}
                    className="mt-3 w-fit rounded-full border border-line px-3 py-1.5 text-[11px] font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                  >
                    ✏️ Edit movies
                  </button>
                )}

                {!compact && isAdminUser && !isHistoricalVoteCampaign && !readOnly && (
                  <div className="mt-4 rounded-xl border border-line bg-cream p-3">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Admin controls</p>
                    {campaign.replacement.replacedCampaignId && (
                      <div className="mt-2 rounded-lg border border-line bg-paper p-2.5 text-[11px] text-ink-soft">
                        <p>
                          <strong className="text-ink">Replacement of:</strong> {campaign.replacement.replacedCampaignId}
                        </p>
                        <p className="mt-1">
                          Carried interested supporters: <strong className="text-ink">{campaign.replacement.carriedInterestedCount}</strong>
                        </p>
                        <p className="mt-1">
                          Notification queue count: <strong className="text-ink">{campaign.replacement.notifiedPreviousSupporterCount}</strong>
                        </p>
                        {campaign.replacement.notifiedPreviousSupportersAt ? (
                          <p className="mt-1">Last notified: {campaign.replacement.notifiedPreviousSupportersAt}</p>
                        ) : (
                          <p className="mt-1">Last notified: not yet</p>
                        )}
                      </div>
                    )}
                    <div className="mt-2 grid gap-2 sm:grid-cols-2">
                      <select
                        value={adminDraftStatus}
                        onChange={(event) =>
                          setAdminStatusById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                        }
                        className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                      >
                        {adminStatusOptions.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        value={adminDraftMovie}
                        onChange={(event) =>
                          setAdminMovieById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                        }
                        placeholder="Selected movie title"
                        className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                      />
                    </div>
                    <input
                      type="url"
                      value={adminDraftTicket}
                      onChange={(event) =>
                        setAdminTicketById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                      }
                      placeholder="Ticket URL (https://...)"
                      className="mt-2 w-full rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                    />
                    <input
                      type="number"
                      min="0.5"
                      step="0.01"
                      inputMode="decimal"
                      value={adminDraftPrice}
                      onChange={(event) =>
                        setAdminPriceById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                      }
                      placeholder="Ticket price $ (charged when scheduled)"
                      className="mt-2 w-full rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                    />
                    <input
                      type="number"
                      min="1"
                      step="0.01"
                      inputMode="decimal"
                      value={adminDraftFee}
                      onChange={(event) =>
                        setAdminFeeById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                      }
                      placeholder="Licensing fee $ (pledge target)"
                      className="mt-2 w-full rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                    />
                    <div className="mt-2 grid gap-2 sm:grid-cols-2">
                      <label className="grid gap-1">
                        <span className="text-[10px] font-semibold text-ink-faint">Campaign start date</span>
                        <input
                          type="date"
                          value={adminDraftDateStart}
                          onChange={(event) =>
                            setAdminDateStartById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                          }
                          className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                        />
                      </label>
                      <label className="grid gap-1">
                        <span className="text-[10px] font-semibold text-ink-faint">Campaign end date</span>
                        <input
                          type="date"
                          value={adminDraftDateEnd}
                          onChange={(event) =>
                            setAdminDateEndById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                          }
                          className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                        />
                      </label>
                    </div>
                    <div className="mt-2 grid gap-2 sm:grid-cols-3">
                      {campaign.choices.map((choice) => {
                        const draftAvailability =
                          adminAvailabilityByCampaignId[campaign.id]?.[choice.campaignMovieId] || choice.availabilityStatus;
                        return (
                          <label key={`${campaign.id}-${choice.campaignMovieId}`} className="grid gap-1">
                            <span className="line-clamp-1 text-[10px] text-ink-faint">{choice.title}</span>
                            <select
                              value={draftAvailability}
                              onChange={(event) =>
                                setAdminAvailabilityByCampaignId((prev) => ({
                                  ...prev,
                                  [campaign.id]: {
                                    ...(prev[campaign.id] || {}),
                                    [choice.campaignMovieId]: event.target.value,
                                  },
                                }))
                              }
                              className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                            >
                              <option value="not-checked">not-checked</option>
                              <option value="awaiting-theater-check">awaiting-theater-check</option>
                              <option value="available">available</option>
                              <option value="unavailable">unavailable</option>
                            </select>
                          </label>
                        );
                      })}
                    </div>
                    <AdminAvailabilitySummary campaignId={campaign.id} />
                    <textarea
                      rows={2}
                      value={adminDraftNote}
                      onChange={(event) =>
                        setAdminNoteById((prev) => ({ ...prev, [campaign.id]: event.target.value }))
                      }
                      placeholder="Internal note (optional)"
                      className="mt-2 w-full rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none transition-colors focus:border-marquee"
                    />
                    <button
                      type="button"
                      disabled={adminPending}
                      onClick={() => handleAdminUpdate(campaign)}
                      className="mx-auto mt-3 block rounded-full bg-marquee px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-marquee-dark disabled:opacity-60"
                    >
                      {adminPending ? "Updating…" : "Update campaign"}
                    </button>
                  </div>
                )}

                {!compact && isAdminUser && allowHistoricalAdminControls && isHistoricalMode && readOnly && (
                  <div className="mt-4 rounded-xl border border-line bg-cream p-3">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Admin screening outcome</p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={adminPending}
                        onClick={() => handleAdminSetHistoricalOutcome(campaign, "scheduled")}
                        className={`rounded-full border px-3 py-1.5 text-[11px] font-semibold transition-colors ${campaign.status === "scheduled" ? "border-emerald/40 bg-emerald/10 text-emerald" : "border-line text-ink-soft hover:text-ink"}`}
                      >
                        Scheduled
                      </button>
                      <button
                        type="button"
                        disabled={adminPending}
                        onClick={() => handleAdminSetHistoricalOutcome(campaign, "cancelled")}
                        className={`rounded-full border px-3 py-1.5 text-[11px] font-semibold transition-colors ${campaign.status === "cancelled" ? "border-red-300/50 bg-red-900/20 text-red-200" : "border-line text-ink-soft hover:text-ink"}`}
                      >
                        Cancelled
                      </button>
                    </div>
                  </div>
                )}

              </article>
            );
          })
          )
        )}
      </div>

      {canRenderFloatingCreate &&
        isFeedLayout &&
        showCreateButton &&
        showFloatingCreate &&
        createPortal(
          <div
            className="pointer-events-none fixed z-50"
            style={{
              right: `${floatingCreateRight}px`,
              bottom: "calc(16px + env(safe-area-inset-bottom, 0px))",
            }}
          >
            <a
              href="/create"
              aria-label="Create campaign"
              className="pointer-events-auto inline-flex items-center gap-2 rounded-full bg-marquee px-4 py-3 text-sm font-semibold text-white shadow-lg shadow-marquee/35 transition-transform hover:-translate-y-0.5"
            >
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-white/20 text-lg leading-none">+</span>
              <span className="hidden sm:inline">Create campaign</span>
            </a>
          </div>,
          document.body,
        )}

      {availabilityModal}

      {editMoviesModal}

      {voteSuccessModal}

    </div>
  );
}
