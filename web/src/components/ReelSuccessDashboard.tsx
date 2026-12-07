import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import type { User } from "firebase/auth";
import { collection, onSnapshot, orderBy, query as fsQuery } from "firebase/firestore";
import { ref as storageRef, uploadBytesResumable, getDownloadURL } from "firebase/storage";
import {
  db,
  reelSuccessSyncAccess,
  reelSuccessListTheaters,
  reelSuccessGetMyTheater,
  reelSuccessGetTheaterInsights,
  submitTheaterRegistration,
  getVenueRecommendations,
  reelSuccessGetCityAffinityEnrichment,
  reelSuccessUpsertCanonicalTheater,
  reelSuccessCreateGrossUploadSession,
  reelSuccessFinalizeGrossUpload,
  reelSuccessDeleteGrossUpload,
} from "../lib/firebase";
import { auth, signInWithGoogle, onAuthStateChanged, signOut } from "../lib/firebase-auth";
import { storage } from "../lib/firebase-storage";
import { getMovieMetadataByTitle, searchMoviesByQuery, type MovieMetadata } from "../lib/tmdb";
import { withTimeout } from "../lib/withTimeout";
import ReelSuccessSalesWorkspace, { type SalesView } from "./ReelSuccessSalesWorkspace";
import TheaterCampaignsPath from "./TheaterCampaignsPath";
import { getCampaignSummaries, type CampaignSummary } from "../lib/campaigns";
import { getSalesAnalytics, type SalesAnalytics } from "../lib/reelsuccess-sales";

// --- Types -----------------------------------------------------------------

type Role = "theater_user" | "super_admin";

interface Claims {
  role: Role | null;
  admin: boolean;
  theaterId: string | null;
  theaterKey: string | null;
}

interface TheaterSummary {
  theater_key: string;
  place_id?: string;
  placeId?: string;
  theater_code?: string;
  theater_name: string;
  theater_city_state?: string;
  zip_code?: string;
  postal_code?: string;
  demographics_status?: string;
  city?: string;
  state_abbr?: string;
  population?: number;
  median_household_income?: number;
  median_age?: number;
  total_screens?: number;
  unique_movies?: number;
  non_friday_rate?: number;
}

const THEATER_DISPLAY_NAME_OVERRIDES: Record<string, string> = {
  "ESP|Orinda 3|Orinda, CA": "Orinda Theatre",
  "TSU|Chabot|Castro Valley, CA": "Chabot Theater",
  "ESP|Vine Twin|Livermore, CA": "Vine Cinema",
};

function getTheaterDisplayName(theater: TheaterSummary | null | undefined): string {
  if (!theater) return "";
  return THEATER_DISPLAY_NAME_OVERRIDES[theater.theater_key] || theater.theater_name || "";
}

interface SimilarTheater {
  theater_key: string;
  theater_name: string;
  theater_city_state?: string;
  score: number;
  confidence?: string | number;
  historical_overlap_score?: number;
  movie_similarity?: number;
  demographic_similarity?: number;
  operational_similarity?: number;
}

interface RecommendationSimilarTheater {
  theater_key: string;
  theater_name: string;
  theater_city_state?: string;
  similarity_score: number;
}

interface Recommendation {
  movie_title: string;
  recommendation_score: number;
  support_theater_count: number;
  weighted_movie_signal?: number;
  similar_theaters: RecommendationSimilarTheater[];
}

interface InsightsResponse {
  ok: boolean;
  dataVersion?: string;
  profile: TheaterSummary | null;
  similar_theaters: SimilarTheater[];
  recommendations: Recommendation[];
  based_on_similar_theaters?: number;
}

interface VenueRecommendationFilm {
  tmdb_id: string;
  title: string;
  score: number;
  match_reasons: string[];
}

interface VenueRecommendationsPayload {
  theater_id: string;
  theater_name: string;
  mode: string | null;
  first_run_picks: VenueRecommendationFilm[];
  repertory_picks: VenueRecommendationFilm[];
}

interface GrossUploadRow {
  id: string;
  businessDate?: string;
  fileName?: string;
  uploadedAt?: { toDate?: () => Date } | null;
  uploadedByEmail?: string;
  status?: string;
  storagePath?: string;
}

type FileUploadStatus = "pending" | "uploading" | "finalizing" | "done" | "error";

interface FileUploadState {
  key: string;
  name: string;
  status: FileUploadStatus;
  progress: number;
  error?: string;
}

type AuthPhase = "checking" | "signed-out" | "syncing" | "no-access" | "ready";
type Tab = SalesView | "find" | "grosses";

// --- Helpers -----------------------------------------------------------------

function formatNumber(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return n.toLocaleString();
}

function formatCurrency(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return `$${n.toLocaleString()}`;
}

function formatPercent(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  // Values may already be 0-1 fractions or 0-100 — normalize.
  const pct = n <= 1 ? n * 100 : n;
  return `${Math.round(pct)}%`;
}

function movieKey(title: string): string {
  return String(title || "").trim().toLowerCase();
}

function getAccessErrorMessage(error: any): string {
  const message = String(error?.message || "");
  return message || "You don't have ReelSuccess access. Contact an admin to be granted access.";
}

// --- Component ---------------------------------------------------------------

export default function ReelSuccessDashboard() {
  const [authPhase, setAuthPhase] = useState<AuthPhase>("checking");
  const [user, setUser] = useState<User | null>(null);
  const [claims, setClaims] = useState<Claims | null>(null);
  const [accessError, setAccessError] = useState("");
  const [signInError, setSignInError] = useState("");
  const [tab, setTab] = useState<Tab>("overview");

  const isSuperAdmin = claims?.admin === true || claims?.role === "super_admin";
  const selection = useTheaterSelection(Boolean(isSuperAdmin), authPhase === "ready");
  const selectedTheaterName = getTheaterDisplayName(selection.selected);

  // --- Auth lifecycle --------------------------------------------------------
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (nextUser) => {
      setSignInError("");
      if (!nextUser) {
        setUser(null);
        setClaims(null);
        setAuthPhase("signed-out");
        return;
      }

      setUser(nextUser);
      setAuthPhase("syncing");
      setAccessError("");

      try {
        await reelSuccessSyncAccess();
        const tokenResult = await nextUser.getIdTokenResult(true);
        const rawClaims = tokenResult?.claims || {};
        const role = String(rawClaims.role || "").trim();
        setClaims({
          role: role === "super_admin" || role === "theater_user" ? (role as Role) : null,
          admin: rawClaims.admin === true,
          theaterId: (rawClaims.theaterId as string) || null,
          theaterKey: (rawClaims.theaterKey as string) || null,
        });
        setAuthPhase("ready");
      } catch (error) {
        console.error("ReelSuccess access sync failed:", error);
        setAccessError(getAccessErrorMessage(error));
        setAuthPhase("no-access");
      }
    });
    return () => unsubscribe();
  }, []);

  async function handleSignIn() {
    setSignInError("");
    try {
      await signInWithGoogle();
    } catch (error: any) {
      console.error("Sign-in failed:", error);
      setSignInError(error?.message || "Sign in failed. Please try again.");
    }
  }

  async function handleSignOut() {
    await signOut(auth);
  }

  async function handleQuickRegistration(payload: {
    fullName: string;
    workEmail: string;
    theaterName: string;
    consentToContact: boolean;
  }) {
    await submitTheaterRegistration({
      contactName: payload.fullName,
      contactEmail: payload.workEmail,
      theaterName: payload.theaterName,
      consentToContact: payload.consentToContact,
      contactRole: "",
      contactPhone: "",
      website: "",
      ticketingEmail: "",
      addressLine1: "",
      addressLine2: "",
      city: "",
      state: "",
      postalCode: "",
      country: "USA",
      numberOfScreens: "",
      seatingCapacity: "",
      averageTicketPrice: "",
      typicalLicensingFee: "",
      programmingNotes: "",
      communityScreeningSlots: [],
      licensingByStudio: [],
    });

    await reelSuccessSyncAccess();
    const activeUser = auth.currentUser;
    if (!activeUser) {
      throw new Error("You were signed out before access could be refreshed.");
    }
    const tokenResult = await activeUser.getIdTokenResult(true);
    const rawClaims = tokenResult?.claims || {};
    const role = String(rawClaims.role || "").trim();
    setClaims({
      role: role === "super_admin" || role === "theater_user" ? (role as Role) : null,
      admin: rawClaims.admin === true,
      theaterId: (rawClaims.theaterId as string) || null,
      theaterKey: (rawClaims.theaterKey as string) || null,
    });
    setAccessError("");
    setAuthPhase("ready");
  }

  // --- Render: gates ----------------------------------------------------------

  if (authPhase === "checking") {
    return <StatusCard>Loading ReelSuccess…</StatusCard>;
  }

  if (authPhase === "signed-out") {
    return (
      <StatusCard>
        <h2 className="font-display text-xl font-semibold text-ink">Sign in to ReelSuccess</h2>
        <p className="mt-2 text-sm text-ink-soft">
          ReelSuccess is an internal analytics tool for theater partners. Sign in with your Google account to
          continue.
        </p>
        <button
          type="button"
          onClick={handleSignIn}
          className="mt-5 inline-flex items-center gap-2 rounded-full bg-violet-400 px-6 py-3 text-sm font-semibold text-slate-950 shadow-md shadow-violet-300/40 transition-transform hover:-translate-y-0.5 hover:bg-violet-300"
        >
          Sign in with Google
        </button>
        {signInError && <p className="mt-3 text-xs text-red-600">{signInError}</p>}
      </StatusCard>
    );
  }

  if (authPhase === "syncing") {
    return <StatusCard>Checking your access…</StatusCard>;
  }

  if (authPhase === "no-access") {
    const registrationHref = `/theater-registration${user?.email ? `?email=${encodeURIComponent(user.email)}` : ""}`;
    return (
      <StatusCard>
        <h2 className="font-display text-xl font-semibold text-ink">Finish ReelVotes access setup</h2>
        <p className="mt-2 text-sm text-ink-soft">{accessError}</p>
        <p className="mt-3 text-xs text-ink-faint">Signed in as {user?.email}</p>
        <div className="mt-4 text-left">
          <QuickReelVotesAccessForm
            defaultEmail={user?.email || ""}
            onSubmit={handleQuickRegistration}
          />
        </div>
        <a
          href={registrationHref}
          className="mt-4 inline-flex rounded-full border border-line px-5 py-2.5 text-sm font-semibold text-ink transition-colors hover:border-ink/30"
        >
          Open full registration form
        </a>
        <button
          type="button"
          onClick={handleSignOut}
          className="mt-4 rounded-full border border-line px-5 py-2.5 text-sm font-semibold text-ink transition-colors hover:border-ink/30"
        >
          Sign out
        </button>
      </StatusCard>
    );
  }

  // authPhase === "ready"
  return (
    <div>
      <DashboardHeader user={user} claims={claims} onSignOut={handleSignOut} selectedTheaterName={selectedTheaterName} />

      <div className="mx-auto mt-6 w-full max-w-5xl">
        <nav aria-label="ReelSuccess workspace" className="mt-6 flex flex-wrap justify-center gap-2 rounded-2xl border border-line bg-cream-soft p-2 text-sm font-semibold">
          {([
            ["overview", "My audience"],
            ["performance", "My past movies"],
            ["find", "Movie Search"],
            ["grosses", "ReelVotes Campaigns"],
            ["imports", "Uploads"],
          ] as const).map(([value, label]) => (
            <button
              type="button"
              key={value}
              aria-current={tab === value ? "page" : undefined}
              onClick={() => setTab(value)}
              className={`rounded-xl px-4 py-3 transition-colors ${
                tab === value
                  ? "bg-violet-400 text-slate-950 shadow-sm"
                  : "text-ink-soft hover:bg-paper hover:text-ink"
              }`}
            >
              {label}
            </button>
          ))}
        </nav>

        {isSuperAdmin ? (
          <section className="mt-6 rounded-2xl border border-line bg-paper p-5">
            <h2 className="mb-3 text-center text-sm font-semibold text-ink">Authorized theater / location</h2>
            <TheaterPicker isSuperAdmin={Boolean(isSuperAdmin)} {...selection} />
            {selection.selected ? (
              <p className="mt-3 text-center text-xs text-ink-faint">
                Now programming with {selectedTheaterName} · {selection.selected.theater_city_state || "Unknown market"}
              </p>
            ) : null}
          </section>
        ) : null}

        <div className="mt-6">
        {tab === "find" ? (
          <FindMovieTab isSuperAdmin={Boolean(isSuperAdmin)} selectedTheater={selection.selected} />
        ) : tab === "grosses" ? (
          <TheaterCampaignsPath />
        ) : tab === "imports" ? (
          <GrossesTab
            claims={claims!}
            isSuperAdmin={Boolean(isSuperAdmin)}
            userEmail={user?.email || ""}
            selection={selection}
          />
        ) : (
          <SalesTabShell
            view={tab}
            selection={selection}
            onNavigateToImports={() => setTab("imports")}
          />
        )}
        </div>
      </div>
    </div>
  );
}

function QuickReelVotesAccessForm({
  defaultEmail,
  onSubmit,
}: {
  defaultEmail: string;
  onSubmit: (payload: {
    fullName: string;
    workEmail: string;
    theaterName: string;
    consentToContact: boolean;
  }) => Promise<void>;
}) {
  const [fullName, setFullName] = useState("");
  const [workEmail, setWorkEmail] = useState(defaultEmail);
  const [theaterName, setTheaterName] = useState("");
  const [consentToContact, setConsentToContact] = useState(false);
  const [status, setStatus] = useState<"idle" | "submitting" | "error">("idle");
  const [errorMessage, setErrorMessage] = useState("");

  useEffect(() => {
    setWorkEmail(defaultEmail);
  }, [defaultEmail]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus("submitting");
    setErrorMessage("");
    try {
      await onSubmit({
        fullName: fullName.trim(),
        workEmail: workEmail.trim(),
        theaterName: theaterName.trim(),
        consentToContact,
      });
    } catch (error: any) {
      setStatus("error");
      setErrorMessage(error?.message || "Could not complete access setup.");
      return;
    }
    setStatus("idle");
  }

  return (
    <form onSubmit={handleSubmit} className="rounded-xl border border-line bg-cream-soft p-4">
      <p className="mb-3 text-sm text-ink-soft">Submit these details to activate your ReelVotes theater workspace.</p>
      <div className="grid gap-3">
        <input
          value={fullName}
          onChange={(event) => setFullName(event.target.value)}
          required
          placeholder="Full name"
          className="w-full rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink outline-none focus:border-marquee"
        />
        <input
          value={workEmail}
          onChange={(event) => setWorkEmail(event.target.value)}
          required
          type="email"
          placeholder="Work email"
          className="w-full rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink outline-none focus:border-marquee"
        />
        <input
          value={theaterName}
          onChange={(event) => setTheaterName(event.target.value)}
          required
          placeholder="Theater name"
          className="w-full rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink outline-none focus:border-marquee"
        />
        <label className="flex items-start gap-2 text-xs text-ink-soft">
          <input
            type="checkbox"
            checked={consentToContact}
            onChange={(event) => setConsentToContact(event.target.checked)}
            required
            className="mt-0.5"
          />
          I confirm I represent this theater and consent to being contacted by ReelVotes about partnership setup.
        </label>
      </div>
      {status === "error" && <p className="mt-3 text-xs text-red-600">{errorMessage}</p>}
      <button
        type="submit"
        disabled={status === "submitting"}
        className="mt-4 inline-flex rounded-full bg-violet-400 px-4 py-2 text-sm font-semibold text-slate-950 transition-colors hover:bg-violet-300 disabled:opacity-70"
      >
        {status === "submitting" ? "Submitting..." : "Submit your theater"}
      </button>
    </form>
  );
}

function DashboardHeader({
  user,
  claims,
  onSignOut,
  selectedTheaterName,
}: {
  user: User | null;
  claims: Claims | null;
  onSignOut: () => void;
  selectedTheaterName: string;
}) {
  const title = selectedTheaterName ? `${selectedTheaterName}'s ReelSuccess` : "ReelSuccess";
  return (
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-5">
      <div>
        <h1 className="font-display text-2xl font-semibold text-ink sm:text-3xl">{title}</h1>
        <p className="mt-1 text-sm text-ink-soft">
          {claims?.admin || claims?.role === "super_admin" ? "Super admin" : "Theater partner"} · {user?.email}
        </p>
        <p className="mt-2 text-xs text-orange-200">Programming intelligence / Evidence first. Your team makes the decisions.</p>
      </div>
      <button
        type="button"
        onClick={onSignOut}
        className="shrink-0 rounded-full border border-line px-4 py-2 text-xs font-semibold text-ink transition-colors hover:border-ink/30"
      >
        Sign out
      </button>
    </header>
  );
}

function StatusCard({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto max-w-md rounded-2xl border border-line bg-paper p-8 text-center">
      {typeof children === "string" ? <p className="text-sm text-ink-soft">{children}</p> : children}
    </div>
  );
}

// --- Shared theater selection -------------------------------------------------
// Both tabs need "which theater is selected" but each has its own search UI
// instance (mirrors the old site's two independent search boxes). We keep the
// selection itself lifted to a small shared hook so switching tabs doesn't
// lose context.

function useTheaterSelection(isSuperAdmin: boolean, enabled: boolean) {
  const [selected, setSelected] = useState<TheaterSummary | null>(null);
  const [loadingMine, setLoadingMine] = useState(false);
  const [myTheaterError, setMyTheaterError] = useState("");

  const loadMyTheater = useCallback(async () => {
    setLoadingMine(true);
    setMyTheaterError("");
    try {
      const response: any = await reelSuccessGetMyTheater();
      const theater = response?.data?.theater || response?.data;
      if (theater && theater.theater_key) {
        setSelected(theater as TheaterSummary);
      } else {
        setMyTheaterError("No theater is linked to this account yet.");
      }
    } catch (error: any) {
      console.error("reelSuccessGetMyTheater failed:", error);
      setMyTheaterError(error?.message || "Could not load your theater.");
    } finally {
      setLoadingMine(false);
    }
  }, []);

  // Non-admins are locked to their own theater — auto-resolve on mount,
  // never show a picker.
  useEffect(() => {
    if (enabled && !isSuperAdmin) {
      void loadMyTheater();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, isSuperAdmin]);

  return { selected, setSelected, loadingMine, myTheaterError, loadMyTheater };
}

function TheaterPicker({
  isSuperAdmin,
  selected,
  setSelected,
  loadingMine,
  myTheaterError,
  loadMyTheater,
}: {
  isSuperAdmin: boolean;
  selected: TheaterSummary | null;
  setSelected: (t: TheaterSummary | null) => void;
  loadingMine: boolean;
  myTheaterError: string;
  loadMyTheater: () => void;
}) {
  const [searchQuery, setSearchQuery] = useState("");
  const [results, setResults] = useState<TheaterSummary[]>([]);
  const [searching, setSearching] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  async function handleSelectTheater(theater: TheaterSummary) {
    setSelected(theater);
    try {
      await reelSuccessUpsertCanonicalTheater({
        theaterName: theater.theater_name,
        theaterCityState: theater.theater_city_state || "",
        placeId: theater.place_id || theater.placeId || "",
        theaterKey: theater.theater_key,
      });
    } catch (error) {
      console.warn("Could not upsert canonical theater record", error);
    }
  }

  function runSearch(q: string) {
    setSearchQuery(q);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      setSearching(true);
      try {
        const response: any = await withTimeout(
          reelSuccessListTheaters({ query: q, limit: 10000 }),
          6000,
          null,
          "theater search",
        );
        const rows: TheaterSummary[] = Array.isArray(response?.data?.theaters) ? response.data.theaters : [];
        setResults(rows);
      } catch (error) {
        console.error("reelSuccessListTheaters failed:", error);
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 200);
  }

  useEffect(() => {
    if (isSuperAdmin) runSearch("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSuperAdmin]);

  // Non-admin: no picker at all, just theater context + loading/error states.
  if (!isSuperAdmin) {
    if (loadingMine) {
      return <p className="text-sm text-ink-soft">Loading your theater…</p>;
    }
    if (myTheaterError) {
      return (
        <div className="rounded-xl border border-line bg-cream-soft p-4">
          <p className="text-sm text-ink-soft">{myTheaterError}</p>
          <button
            type="button"
            onClick={loadMyTheater}
            className="mt-3 rounded-full border border-line px-4 py-1.5 text-xs font-semibold text-ink transition-colors hover:border-ink/30"
          >
            Retry
          </button>
        </div>
      );
    }
    if (!selected) {
      return <p className="text-sm text-ink-soft">Resolving your theater…</p>;
    }
    return <TheaterContextCard theater={selected} />;
  }

  // Super admin: full search + select experience.
  return (
    <div>
      {selected ? (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-cream p-4">
          <TheaterContextCard theater={selected} bare />
          <button
            type="button"
            onClick={() => setSelected(null)}
            className="shrink-0 whitespace-nowrap rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-ink transition-colors hover:border-ink/30"
          >
            Change
          </button>
        </div>
      ) : (
        <>
          <div className="relative">
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => runSearch(event.target.value)}
              placeholder="Search theaters, chains, or city"
              className="w-full rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none transition-colors focus:border-marquee"
            />
          </div>
          <div className="mt-3 rounded-xl border border-line bg-paper p-2">
            {searching && <p className="p-2 text-xs text-ink-faint">Searching…</p>}
            {!searching && results.length === 0 && (
              <p className="rounded-xl bg-cream-soft p-4 text-center text-sm text-ink-soft">No theaters found.</p>
            )}

            {!searching && results.length > 0 && (
              <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
                {results.map((theater) => (
                  <button
                    key={theater.theater_key}
                    type="button"
                    onClick={() => {
                      void handleSelectTheater(theater);
                    }}
                    className="flex w-full items-center justify-between gap-3 rounded-lg border border-line bg-cream px-3 py-2.5 text-left transition-colors hover:border-marquee/40"
                  >
                    <div className="min-w-0">
                      <h3 className="truncate text-sm font-semibold text-ink">{getTheaterDisplayName(theater)}</h3>
                      <p className="mt-0.5 truncate text-xs text-ink-soft">{theater.theater_city_state}</p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function TheaterContextCard({ theater, bare = false }: { theater: TheaterSummary; bare?: boolean }) {
  const content = (
    <div className="min-w-0">
      <h3 className="truncate text-sm font-semibold text-ink">{getTheaterDisplayName(theater)}</h3>
      <p className="mt-0.5 truncate text-xs text-ink-soft">{theater.theater_city_state}</p>
    </div>
  );
  if (bare) return content;
  return <div className="rounded-xl border border-line bg-cream p-4">{content}</div>;
}

function SalesTabShell({
  view,
  selection,
  onNavigateToImports,
}: {
  view: SalesView;
  selection: {
    selected: TheaterSummary | null;
    setSelected: (t: TheaterSummary | null) => void;
    loadingMine: boolean;
    myTheaterError: string;
    loadMyTheater: () => void;
  };
  onNavigateToImports: () => void;
}) {
  return (
    <div className="min-w-0 space-y-6">
      {selection.selected ? (
        <ReelSuccessSalesWorkspace
          key={selection.selected.theater_key}
          theaterKey={selection.selected.theater_key}
          theaterName={getTheaterDisplayName(selection.selected) || selection.selected.theater_name}
          theaterCityState={selection.selected.theater_city_state}
          theaterZipCode={selection.selected.zip_code || selection.selected.postal_code}
          view={view}
          onNavigateToImports={onNavigateToImports}
        />
      ) : (
        <p className="rounded-2xl border border-line bg-paper p-6 text-sm text-ink-soft">Select an authorized theater to work with its private sales data.</p>
      )}
    </div>
  );
}

// --- Tab 1: Cineview ----------------------------------------------------------

type CineviewSourceKey = "trending" | "popular" | "now_playing" | "top_rated" | "upcoming";
type CineviewWindow = "last_30" | "last_12m" | "all_time";
type CineviewCategory = "all" | "first_run" | "repertory";
type CineviewSortKey = "global_pulse" | "audience" | "votes" | "newest";

interface CineviewMovieRow {
  tmdbId: number;
  imdbId: string | null;
  title: string;
  releaseDate: string;
  popularity: number;
  voteAverage: number;
  voteCount: number;
  originalLanguage: string;
  overview: string;
  posterPath: string;
  sources: CineviewSourceKey[];
  trendPoints: number;
  globalPulse: number;
  category: CineviewCategory;
  trajectory: string;
}

interface ProviderMovieMetrics {
  provider: "tmdb" | "imdb" | "blended";
  tmdbId: number;
  imdbId: string | null;
  title: string;
  releaseDate: string;
  voteAverage: number;
  voteCount: number;
  popularity: number;
  runtimeMinutes: number;
  originalLanguage: string;
  spokenLanguages: string[];
  productionCountries: string[];
  genres: string[];
  castNames: string[];
  directorNames: string[];
  keywordTags: string[];
}

interface MovieSearchFactorBreakdown {
  receptionScore: number;
  popularityScore: number;
  theaterFitScore: number;
  timelinessScore: number;
  movieFactorsScore: number;
  reelVotesShare: number;
  genreScore: number;
  decadeScore: number;
  culturalAffinityScore: number;
  rawSimilarity: number;
  dampenedSimilarity: number;
  cityReelVotesSignal: number;
  movieSearchScore: number;
  hometownAffinity: number;
  castRepresentationAffinity: number;
  thematicAffinity: number;
  llmEnrichmentUsed: boolean;
  llmEnrichmentSource: "cached-llm" | "deterministic-fallback";
  llmRationale: string;
  theaterFitAvailable: boolean;
  reelVotesShareAvailable: boolean;
  dampenedSimilarityAvailable: boolean;
  cityReelVotesSignalAvailable: boolean;
}

interface MultiSignalAffinity {
  hometownOriginMatch: number;
  castCreativeRepresentationMatch: number;
  thematicSubcultureMatch: number;
  highValueSignalCount: number;
  rawComposite: number;
}

interface LlCityAffinityEnrichment {
  hometownMatch: number;
  castRepresentationMatch: number;
  thematicMatch: number;
  cityAffinityScore: number;
  reason: string;
  source: "cached-llm" | "deterministic-fallback";
}

interface ScoredMovieRow extends CineviewMovieRow {
  scoring: MovieSearchFactorBreakdown;
}

interface EnrichedMovieDetail {
  tmdbId: number;
  imdbId: string | null;
  releaseDate: string;
  voteAverage: number;
  voteCount: number;
  popularity: number;
  runtimeMinutes: number;
  originalLanguage: string;
  spokenLanguages: string[];
  productionCountries: string[];
  genres: string[];
  castNames: string[];
  directorNames: string[];
  keywordTags: string[];
}

interface CityReelVotesContext {
  totalCityReelVotes: number;
  directVotesByTitle: Map<string, number>;
  genreWeights: Map<string, number>;
  decadeWeights: Map<number, number>;
  languageWeights: Map<string, number>;
  countryWeights: Map<string, number>;
  castNameWeights: Map<string, number>;
  directorNameWeights: Map<string, number>;
  tagWeights: Map<string, number>;
  nonEnglishWeight: number;
}

interface TheaterHistoryProfile {
  available: boolean;
  genreWeights: Map<string, number>;
  castWeights: Map<string, number>;
  directorWeights: Map<string, number>;
  franchiseWeights: Map<string, number>;
  releaseTypeWeights: Map<"first_run" | "repertory", number>;
  seasonalMonthWeights: Map<number, number>;
}

const CINEVIEW_TMDB_API_KEY = "05e2d906f097b769ba4d7e8c7305accf";
const CINEVIEW_TMDB_BASE_URL = "https://api.themoviedb.org/3";
const CINEVIEW_SOURCE_WEIGHTS: Record<CineviewSourceKey, number> = {
  trending: 32,
  now_playing: 24,
  popular: 20,
  upcoming: 14,
  top_rated: 10,
};

const CINEVIEW_SOURCES: Array<{ key: CineviewSourceKey; endpoint: string }> = [
  { key: "trending", endpoint: "/trending/movie/week" },
  { key: "now_playing", endpoint: "/movie/now_playing" },
  { key: "popular", endpoint: "/movie/popular" },
  { key: "upcoming", endpoint: "/movie/upcoming" },
  { key: "top_rated", endpoint: "/movie/top_rated" },
];

const CITY_SIGNAL_WEIGHTS = {
  genre: 0.25,
  decade: 0.1,
  culturalAffinity: 0.25,
  hometownOrigin: 0.2,
  castCreativeRepresentation: 0.1,
  thematicSubculture: 0.1,
} as const;

const CULTURAL_AFFINITY_WEIGHTS = {
  language: 0.35,
  country: 0.15,
  people: 0.3,
  tags: 0.2,
  castWithinPeople: 0.65,
  directorWithinPeople: 0.35,
  nonEnglishBoostMax: 0.2,
} as const;

const MOVIE_SEARCH_SCORE_BLEND = {
  movieFactors: 0.65,
  citySignal: 0.35,
} as const;

const CITY_AFFINITY_CACHE_SCHEMA_VERSION = "v1";
const CITY_AFFINITY_CACHE_PREFIX = "reelsuccess:city-affinity:";

const LOCAL_THEMATIC_TAG_GROUPS: Record<"antiCapitalism" | "laborClass" | "activism" | "cultRepertory" | "communityIdentity", string[]> = {
  antiCapitalism: ["anti capitalist", "anticapitalist", "capitalism", "corporate", "wealth gap", "inequality", "class conflict"],
  laborClass: ["labor", "workers", "working class", "union", "strike", "collective", "tenant"],
  activism: ["activism", "organizing", "social justice", "protest", "civil rights", "movement", "resistance"],
  cultRepertory: ["cult", "midnight", "arthouse", "art house", "retro", "restoration", "repertory", "revival"],
  communityIdentity: ["community", "identity", "diaspora", "black", "latino", "asian", "indigenous", "queer", "immigrant"],
};

const VENUE_PROFILE_BOOSTS = {
  multiplex: 1,
  independent: 1.08,
  community: 1.15,
} as const;

function parseReleaseDateToMs(raw: string): number {
  const normalized = String(raw || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) return 0;
  const timestamp = Date.parse(`${normalized}T00:00:00Z`);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function formatReleaseDate(raw: string): string {
  const timestamp = parseReleaseDateToMs(raw);
  if (!timestamp) return "Unknown";
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatCompactNumber(value: unknown): string {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return "0";
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(numeric);
}

function buildCineviewCategory(releaseDate: string): CineviewCategory {
  const releaseMs = parseReleaseDateToMs(releaseDate);
  if (!releaseMs) return "first_run";
  const now = Date.now();
  const fifteenYearsMs = 15 * 365 * 24 * 60 * 60 * 1000;
  return now - releaseMs >= fifteenYearsMs ? "repertory" : "first_run";
}

function buildTrajectory(releaseDate: string, trendPoints: number, popularity: number): string {
  const releaseMs = parseReleaseDateToMs(releaseDate);
  if (!releaseMs) return "Limited data";

  const now = Date.now();
  const ageDays = Math.floor((now - releaseMs) / (24 * 60 * 60 * 1000));
  if (ageDays < 0) return "Pre-release momentum";
  if (ageDays <= 45 && trendPoints >= 40) return "Surging theatrical run";
  if (ageDays <= 365 && popularity >= 25) return "Sustained audience traction";
  return "Catalog longevity";
}

async function fetchCineviewSource(source: { key: CineviewSourceKey; endpoint: string }): Promise<any[]> {
  const url = new URL(`${CINEVIEW_TMDB_BASE_URL}${source.endpoint}`);
  url.searchParams.set("api_key", CINEVIEW_TMDB_API_KEY);
  url.searchParams.set("page", "1");
  const response = await fetch(url.toString());
  if (!response.ok) {
    throw new Error(`TMDB ${source.key} request failed (${response.status})`);
  }
  const payload = await response.json();
  return Array.isArray(payload?.results) ? payload.results : [];
}

async function fetchTmdbMovieDetail(movieId: number): Promise<EnrichedMovieDetail | null> {
  if (!movieId) return null;
  try {
    const url = new URL(`${CINEVIEW_TMDB_BASE_URL}/movie/${movieId}`);
    url.searchParams.set("api_key", CINEVIEW_TMDB_API_KEY);
    url.searchParams.set("append_to_response", "credits,keywords");
    const response = await fetch(url.toString());
    if (!response.ok) return null;
    const payload = await response.json();
    const genres = Array.isArray(payload?.genres)
      ? payload.genres.map((genre: any) => normalizeTextToken(genre?.name)).filter(Boolean)
      : [];
    const spokenLanguages = Array.isArray(payload?.spoken_languages)
      ? payload.spoken_languages
          .map((lang: any) => normalizeTextToken(lang?.iso_639_1 || lang?.english_name || lang?.name))
          .filter(Boolean)
      : [];
    const productionCountries = Array.isArray(payload?.production_countries)
      ? payload.production_countries
          .map((country: any) => normalizeTextToken(country?.iso_3166_1 || country?.name))
          .filter(Boolean)
      : [];
    const castNames = Array.isArray(payload?.credits?.cast)
      ? payload.credits.cast.slice(0, 8).map((person: any) => normalizeTextToken(person?.name)).filter(Boolean)
      : [];
    const directorNames = Array.isArray(payload?.credits?.crew)
      ? payload.credits.crew
          .filter((person: any) => normalizeTextToken(person?.job) === "director")
          .slice(0, 3)
          .map((person: any) => normalizeTextToken(person?.name))
          .filter(Boolean)
      : [];
    const keywordsRaw = Array.isArray(payload?.keywords?.keywords)
      ? payload.keywords.keywords
      : Array.isArray(payload?.keywords?.results)
        ? payload.keywords.results
        : [];
    const keywordTags = keywordsRaw
      .map((keyword: any) => normalizeTextToken(keyword?.name || keyword?.keyword || ""))
      .filter(Boolean)
      .slice(0, 30);

    return {
      tmdbId: Number(payload?.id || movieId),
      imdbId: String(payload?.imdb_id || "").trim() || null,
      releaseDate: String(payload?.release_date || "").trim(),
      voteAverage: Number(payload?.vote_average || 0),
      voteCount: Number(payload?.vote_count || 0),
      popularity: Number(payload?.popularity || 0),
      runtimeMinutes: Number(payload?.runtime || 0),
      originalLanguage: normalizeTextToken(payload?.original_language),
      spokenLanguages,
      productionCountries,
      genres,
      castNames,
      directorNames,
      keywordTags,
    };
  } catch {
    return null;
  }
}

function blendProviderMetrics(base: CineviewMovieRow, detail: EnrichedMovieDetail | null): ProviderMovieMetrics {
  const releaseDate = String(detail?.releaseDate || base.releaseDate || "").trim();
  const voteAverage = Number.isFinite(Number(detail?.voteAverage)) ? Number(detail?.voteAverage) : Number(base.voteAverage || 0);
  const voteCount = Number.isFinite(Number(detail?.voteCount)) ? Number(detail?.voteCount) : Number(base.voteCount || 0);
  const popularity = Number.isFinite(Number(detail?.popularity)) ? Number(detail?.popularity) : Number(base.popularity || 0);
  return {
    provider: "tmdb",
    tmdbId: base.tmdbId,
    imdbId: detail?.imdbId || base.imdbId || null,
    title: base.title,
    releaseDate,
    voteAverage,
    voteCount,
    popularity,
    runtimeMinutes: Math.max(0, Number(detail?.runtimeMinutes || 0)),
    originalLanguage: normalizeTextToken(detail?.originalLanguage || base.originalLanguage),
    spokenLanguages: detail?.spokenLanguages || [],
    productionCountries: detail?.productionCountries || [],
    genres: detail?.genres || [],
    castNames: detail?.castNames || [],
    directorNames: detail?.directorNames || [],
    keywordTags: detail?.keywordTags || [],
  };
}

function weightedOverlapRatio(values: string[], weights: Map<string, number>, totalWeight: number): number {
  if (!values.length || totalWeight <= 0) return 0;
  const unique = Array.from(new Set(values.map((value) => normalizeTextToken(value)).filter(Boolean)));
  const matched = unique.reduce((sum, value) => sum + (weights.get(value) || 0), 0);
  return clamp01(matched / totalWeight);
}

function computeReceptionScore(metrics: ProviderMovieMetrics): number {
  const C = 6.3;
  const m = 2500;
  const R = clamp01(metrics.voteAverage / 10) * 10;
  const v = Math.max(0, metrics.voteCount);
  const bayesian = ((v / (v + m)) * R) + ((m / (v + m)) * C);
  const ratingSignal = clamp01(bayesian / 10);
  const confidenceSignal = clamp01(Math.log10(v + 1) / 4.5);
  return clamp01((ratingSignal * 0.72) + (confidenceSignal * 0.28));
}

function computePopularityScore(metrics: ProviderMovieMetrics): number {
  const popSignal = clamp01(Math.log10(Math.max(0, metrics.popularity) + 1) / 2.4);
  const countSignal = clamp01(Math.log10(Math.max(0, metrics.voteCount) + 1) / 5.2);
  return clamp01((popSignal * 0.65) + (countSignal * 0.35));
}

function parseTmdbIdFromMovieId(movieId: string): number | null {
  const raw = String(movieId || "").trim();
  const match = raw.match(/^tmdb:(\d+)$/i);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function inferFranchiseKey(title: string): string {
  const cleaned = normalizeTitleKey(title)
    .replace(/\b(part|chapter|episode|vol|volume)\b.*$/g, "")
    .replace(/\b(i|ii|iii|iv|v|vi|vii|viii|ix|x|\d+)\b$/g, "")
    .trim();
  const noArticle = cleaned.replace(/^the\s+/, "").trim();
  const base = noArticle || cleaned;
  if (!base) return "";
  const byColon = base.split(":")[0].trim();
  return byColon || base;
}

function inferReleaseType(row: CineviewMovieRow, metrics: ProviderMovieMetrics): "first_run" | "repertory" {
  if (row.category === "repertory") return "repertory";
  const releaseMs = parseReleaseDateToMs(metrics.releaseDate || row.releaseDate);
  if (!releaseMs) return "first_run";
  const ageYears = (Date.now() - releaseMs) / (365 * 24 * 60 * 60 * 1000);
  return ageYears >= 15 ? "repertory" : "first_run";
}

function buildTheaterHistoryProfile(
  analytics: SalesAnalytics | null,
  detailByTmdbId: Record<number, EnrichedMovieDetail>,
): TheaterHistoryProfile {
  const empty: TheaterHistoryProfile = {
    available: false,
    genreWeights: new Map<string, number>(),
    castWeights: new Map<string, number>(),
    directorWeights: new Map<string, number>(),
    franchiseWeights: new Map<string, number>(),
    releaseTypeWeights: new Map<"first_run" | "repertory", number>(),
    seasonalMonthWeights: new Map<number, number>(),
  };

  if (!analytics || !Array.isArray(analytics.movies) || analytics.movies.length === 0) {
    return empty;
  }

  const candidates = analytics.movies
    .map((movie) => {
      const tmdbId = parseTmdbIdFromMovieId(movie.movieId);
      const perf = Number(movie.performanceIndex);
      const paid = Number(movie.paidAdmissions);
      const gross = Number(movie.grossRevenueCents);
      const qualitySignal = Number.isFinite(perf) && perf > 0
        ? clamp01(Math.log10(perf + 1) / 0.7)
        : 0;
      const paidSignal = Number.isFinite(paid) && paid > 0 ? Math.log1p(paid) : 0;
      const grossSignal = Number.isFinite(gross) && gross > 0 ? Math.log1p(gross) : 0;
      const strength = (qualitySignal * 0.45) + (paidSignal * 0.3) + (grossSignal * 0.25);
      return {
        movie,
        tmdbId,
        strength,
        hasAnySignal: qualitySignal > 0 || paidSignal > 0 || grossSignal > 0,
      };
    })
    .filter((entry) => entry.hasAnySignal)
    .sort((a, b) => b.strength - a.strength);

  if (candidates.length === 0) {
    return empty;
  }

  const top = candidates.slice(0, Math.min(20, candidates.length));
  const topIds = new Set(top.map((entry) => entry.movie.movieId));
  const addWeight = <K extends string | number>(map: Map<K, number>, key: K, amount: number) => {
    if (!key || !Number.isFinite(amount) || amount <= 0) return;
    map.set(key, (map.get(key) || 0) + amount);
  };

  top.forEach((entry) => {
    const weight = Math.max(0.1, entry.strength);
    const detail = entry.tmdbId ? detailByTmdbId[entry.tmdbId] : null;
    const movieTitle = String(entry.movie.title || "").trim();
    const franchiseKey = inferFranchiseKey(movieTitle);
    if (franchiseKey) addWeight(empty.franchiseWeights, franchiseKey, weight);

    if (detail) {
      detail.genres.forEach((genre) => addWeight(empty.genreWeights, genre, weight));
      detail.castNames.forEach((cast) => addWeight(empty.castWeights, cast, weight));
      detail.directorNames.forEach((director) => addWeight(empty.directorWeights, director, weight));
    }
  });

  analytics.screenings.forEach((row) => {
    if (!topIds.has(row.movieId)) return;
    const movieRow = top.find((entry) => entry.movie.movieId === row.movieId);
    const weight = Math.max(0.1, movieRow?.strength || 0.1);
    const releaseYear = Number(row.releaseYear);
    const screeningYear = Number(String(row.screeningDate || "").slice(0, 4));
    const isRepertory = Number.isFinite(releaseYear) && Number.isFinite(screeningYear)
      ? screeningYear - releaseYear >= 15
      : String(row.screeningType || "").toLowerCase().includes("repertory");
    addWeight(empty.releaseTypeWeights, isRepertory ? "repertory" : "first_run", weight);

    const month = Number(String(row.screeningDate || "").slice(5, 7));
    if (Number.isFinite(month) && month >= 1 && month <= 12) {
      addWeight(empty.seasonalMonthWeights, month, weight);
    }
  });

  empty.available = true;
  return empty;
}

function computeTheaterFitScore(
  row: CineviewMovieRow,
  metrics: ProviderMovieMetrics,
  theaterHistoryProfile: TheaterHistoryProfile,
): { score: number; available: boolean } {
  if (!theaterHistoryProfile.available) {
    return { score: 0, available: false };
  }

  const totalGenreWeight = Array.from(theaterHistoryProfile.genreWeights.values()).reduce((sum, value) => sum + value, 0);
  const genreScore = weightedOverlapRatio(metrics.genres, theaterHistoryProfile.genreWeights, totalGenreWeight);

  const totalCastWeight = Array.from(theaterHistoryProfile.castWeights.values()).reduce((sum, value) => sum + value, 0);
  const totalDirectorWeight = Array.from(theaterHistoryProfile.directorWeights.values()).reduce((sum, value) => sum + value, 0);
  const totalFranchiseWeight = Array.from(theaterHistoryProfile.franchiseWeights.values()).reduce((sum, value) => sum + value, 0);

  const castScore = weightedOverlapRatio(metrics.castNames, theaterHistoryProfile.castWeights, totalCastWeight);
  const directorScore = weightedOverlapRatio(metrics.directorNames, theaterHistoryProfile.directorWeights, totalDirectorWeight);
  const candidateFranchise = inferFranchiseKey(metrics.title || row.title);
  const franchiseScore = candidateFranchise && totalFranchiseWeight > 0
    ? clamp01((theaterHistoryProfile.franchiseWeights.get(candidateFranchise) || 0) / totalFranchiseWeight)
    : 0;
  const peopleFranchiseScore = clamp01((castScore * 0.35) + (directorScore * 0.35) + (franchiseScore * 0.3));

  const releaseType = inferReleaseType(row, metrics);
  const totalReleaseTypeWeight = Array.from(theaterHistoryProfile.releaseTypeWeights.values()).reduce((sum, value) => sum + value, 0);
  const releaseTypeScore = totalReleaseTypeWeight > 0
    ? clamp01((theaterHistoryProfile.releaseTypeWeights.get(releaseType) || 0) / totalReleaseTypeWeight)
    : 0.5;

  const month = Number(String(metrics.releaseDate || row.releaseDate || "").slice(5, 7));
  const totalSeasonalWeight = Array.from(theaterHistoryProfile.seasonalMonthWeights.values()).reduce((sum, value) => sum + value, 0);
  const seasonalScore = totalSeasonalWeight > 0 && Number.isFinite(month) && month >= 1 && month <= 12
    ? clamp01((theaterHistoryProfile.seasonalMonthWeights.get(month) || 0) / totalSeasonalWeight)
    : 0.5;

  const score = clamp01(
    (genreScore * 0.35) +
    (peopleFranchiseScore * 0.3) +
    (releaseTypeScore * 0.2) +
    (seasonalScore * 0.15),
  );

  return { score, available: true };
}

function computeTimelinessScore(
  metrics: ProviderMovieMetrics,
  row: CineviewMovieRow,
  receptionScore: number,
  popularityScore: number,
): number {
  const releaseMs = parseReleaseDateToMs(metrics.releaseDate || row.releaseDate);
  if (!releaseMs) return 0.5;
  const ageYears = Math.max(0, (Date.now() - releaseMs) / (365 * 24 * 60 * 60 * 1000));

  let base = 0.5;
  if (ageYears <= 1) base = 1;
  else if (ageYears <= 3) base = 0.9;
  else if (ageYears <= 8) base = 0.75;
  else if (ageYears <= 20) base = 0.62;
  else base = row.category === "repertory" ? 0.6 : 0.48;

  const classicSupportBoost = ageYears >= 20 && (receptionScore >= 0.72 || popularityScore >= 0.68) ? 0.14 : 0;
  return clamp01(base + classicSupportBoost);
}

function computeDecadeSimilarity(candidateDecade: number | null, decadeWeights: Map<number, number>): number {
  if (!candidateDecade || decadeWeights.size === 0) return 0;
  const total = Array.from(decadeWeights.values()).reduce((sum, value) => sum + value, 0);
  if (total <= 0) return 0;
  let weighted = 0;
  decadeWeights.forEach((weight, decade) => {
    const gap = Math.abs(decade - candidateDecade);
    const score = gap === 0 ? 1 : gap === 10 ? 0.5 : 0;
    weighted += score * weight;
  });
  return clamp01(weighted / total);
}

function inferVenueProfile(theater: TheaterSummary | null): "multiplex" | "independent" | "community" {
  const key = normalizeTextToken(theater?.theater_key || "");
  const name = normalizeTextToken(theater?.theater_name || "");
  const haystack = `${key} ${name}`.trim();
  if (!haystack) return "multiplex";

  // Community/repertory houses should react more to local cultural resonance.
  if (
    /community|repertory|arthouse|art house|film center|film society|new parkway|independent/.test(haystack)
  ) {
    return "community";
  }
  if (/cinema|theatre|theater|picturehouse/.test(haystack)) {
    return "independent";
  }
  return "multiplex";
}

function computeThematicSubcultureMatch(
  metrics: ProviderMovieMetrics,
  row: CineviewMovieRow,
  cityContext: CityReelVotesContext,
): number {
  const tagValues = [
    ...metrics.keywordTags,
    ...metrics.genres,
    normalizeTextToken(row.overview || ""),
  ]
    .map((value) => normalizeTextToken(value))
    .filter(Boolean);

  if (!tagValues.length) return 0;

  const hasGroupHit = (phrases: string[]) => phrases.some((phrase) => {
    const token = normalizeTextToken(phrase);
    return tagValues.some((value) => value.includes(token));
  });

  const thematicHits = Object.values(LOCAL_THEMATIC_TAG_GROUPS).reduce((sum, phrases) => {
    return sum + (hasGroupHit(phrases) ? 1 : 0);
  }, 0);
  const thematicDensity = clamp01(thematicHits / Object.keys(LOCAL_THEMATIC_TAG_GROUPS).length);

  const tagTotal = Array.from(cityContext.tagWeights.values()).reduce((sum, value) => sum + value, 0);
  const cityTagOverlap = weightedOverlapRatio(metrics.keywordTags, cityContext.tagWeights, tagTotal);
  return clamp01((thematicDensity * 0.55) + (cityTagOverlap * 0.45));
}

function computeMultiSignalAffinity(
  row: CineviewMovieRow,
  metrics: ProviderMovieMetrics,
  cityContext: CityReelVotesContext,
  selectedTheater: TheaterSummary | null,
): MultiSignalAffinity {
  const cityLabel = normalizeCityKey(selectedTheater?.theater_city_state || "");
  const stateLabel = normalizeStateKey(selectedTheater?.theater_city_state || "");
  const theaterName = normalizeTextToken(selectedTheater?.theater_name || "");

  const textSignals = [
    ...metrics.keywordTags,
    ...metrics.genres,
    normalizeTextToken(row.overview || ""),
  ].map((value) => normalizeTextToken(value));

  const locationMentions = [cityLabel, stateLabel, theaterName]
    .filter(Boolean)
    .reduce((sum, token) => sum + (textSignals.some((value) => value.includes(token)) ? 1 : 0), 0);
  const hometownOriginMatch = clamp01(locationMentions / 3);

  const castTotal = Array.from(cityContext.castNameWeights.values()).reduce((sum, value) => sum + value, 0);
  const directorTotal = Array.from(cityContext.directorNameWeights.values()).reduce((sum, value) => sum + value, 0);
  const castMatch = weightedOverlapRatio(metrics.castNames, cityContext.castNameWeights, castTotal);
  const directorMatch = weightedOverlapRatio(metrics.directorNames, cityContext.directorNameWeights, directorTotal);
  const castCreativeRepresentationMatch = clamp01((castMatch * 0.6) + (directorMatch * 0.4));

  const thematicSubcultureMatch = computeThematicSubcultureMatch(metrics, row, cityContext);

  const highValueSignalCount = [
    hometownOriginMatch,
    castCreativeRepresentationMatch,
    thematicSubcultureMatch,
  ].filter((value) => value >= 0.6).length;

  const rawComposite = clamp01(
    (hometownOriginMatch * 0.42) +
    (castCreativeRepresentationMatch * 0.33) +
    (thematicSubcultureMatch * 0.25),
  );

  return {
    hometownOriginMatch,
    castCreativeRepresentationMatch,
    thematicSubcultureMatch,
    highValueSignalCount,
    rawComposite,
  };
}

function computeAdaptiveSimilarity(
  rawSimilarity: number,
  multiSignalAffinity: MultiSignalAffinity,
  venueProfile: "multiplex" | "independent" | "community",
): number {
  const venueBoost = VENUE_PROFILE_BOOSTS[venueProfile];

  let multiplier = 0.62;
  if (multiSignalAffinity.highValueSignalCount === 1) {
    multiplier = 0.76;
  }
  if (multiSignalAffinity.highValueSignalCount >= 2) {
    const affinityAmplifier = clamp01((multiSignalAffinity.rawComposite - 0.55) / 0.45);
    multiplier = 0.95 + (0.18 * affinityAmplifier);
  }

  const boosted = clamp01(rawSimilarity * multiplier * venueBoost);
  return boosted;
}

function parseCityStateLabel(value: string | null | undefined): { city: string; state: string } {
  const raw = String(value || "").trim();
  if (!raw) return { city: "", state: "" };
  const parts = raw.split(",").map((part) => normalizeTextToken(part)).filter(Boolean);
  if (parts.length === 0) return { city: "", state: "" };
  if (parts.length === 1) return { city: parts[0], state: "" };
  return { city: parts[0], state: parts[parts.length - 1] };
}

function buildCityAffinityLocalCacheKey(
  canonicalMovieId: string,
  city: string,
  state: string,
  schemaVersion = CITY_AFFINITY_CACHE_SCHEMA_VERSION,
): string {
  const normalizedMovie = normalizeTextToken(canonicalMovieId);
  const normalizedCityState = [normalizeTextToken(city), normalizeTextToken(state)].filter(Boolean).join(", ");
  return `${CITY_AFFINITY_CACHE_PREFIX}${normalizedMovie}|${normalizedCityState}|${schemaVersion}`;
}

function readCachedLlCityAffinityEnrichment(
  tmdbId: number,
  theaterCityState: string | undefined,
): LlCityAffinityEnrichment | null {
  if (typeof window === "undefined") return null;
  if (!tmdbId) return null;

  const { city, state } = parseCityStateLabel(theaterCityState || "");
  if (!city) return null;
  const cacheKey = buildCityAffinityLocalCacheKey(`tmdb:${tmdbId}`, city, state);

  try {
    const raw = window.localStorage.getItem(cacheKey);
    if (!raw) return null;
    const parsed: any = JSON.parse(raw);
    const hometownMatch = clamp01(Number(parsed?.hometownMatch ?? parsed?.hometownAffinity));
    const castRepresentationMatch = clamp01(Number(parsed?.castRepresentationMatch ?? parsed?.castRepresentationAffinity));
    const thematicMatch = clamp01(Number(parsed?.thematicMatch ?? parsed?.thematicAffinity));
    const cityAffinityScore = clamp01(Number(parsed?.cityAffinityScore ?? parsed?.overallCityAffinity));
    const reason = String(parsed?.reason || parsed?.rationale || "").trim();
    const source = String(parsed?.source || "").trim() === "cached-llm"
      ? "cached-llm"
      : "deterministic-fallback";

    const hasValidShape = [hometownMatch, castRepresentationMatch, thematicMatch, cityAffinityScore].every((n) => Number.isFinite(n));
    if (!hasValidShape) return null;
    return {
      hometownMatch,
      castRepresentationMatch,
      thematicMatch,
      cityAffinityScore,
      reason,
      source,
    };
  } catch {
    return null;
  }
}

function mergeDeterministicAndLlAffinity(
  deterministic: MultiSignalAffinity,
  llEnrichment: LlCityAffinityEnrichment | null,
): MultiSignalAffinity {
  if (!llEnrichment) return deterministic;

  const hometownOriginMatch = Math.max(deterministic.hometownOriginMatch, llEnrichment.hometownMatch);
  const castCreativeRepresentationMatch = Math.max(deterministic.castCreativeRepresentationMatch, llEnrichment.castRepresentationMatch);
  const thematicSubcultureMatch = Math.max(deterministic.thematicSubcultureMatch, llEnrichment.thematicMatch);
  const rawComposite = Math.max(
    deterministic.rawComposite,
    clamp01(
      (hometownOriginMatch * 0.42) +
      (castCreativeRepresentationMatch * 0.33) +
      (thematicSubcultureMatch * 0.25),
    ),
    llEnrichment.cityAffinityScore,
  );
  const highValueSignalCount = [
    hometownOriginMatch,
    castCreativeRepresentationMatch,
    thematicSubcultureMatch,
  ].filter((value) => value >= 0.6).length;

  return {
    hometownOriginMatch,
    castCreativeRepresentationMatch,
    thematicSubcultureMatch,
    highValueSignalCount,
    rawComposite,
  };
}

function computeCulturalAffinity(metrics: ProviderMovieMetrics, cityContext: CityReelVotesContext): number {
  const languageTotal = Array.from(cityContext.languageWeights.values()).reduce((sum, value) => sum + value, 0);
  const countryTotal = Array.from(cityContext.countryWeights.values()).reduce((sum, value) => sum + value, 0);
  const castTotal = Array.from(cityContext.castNameWeights.values()).reduce((sum, value) => sum + value, 0);
  const directorTotal = Array.from(cityContext.directorNameWeights.values()).reduce((sum, value) => sum + value, 0);
  const tagTotal = Array.from(cityContext.tagWeights.values()).reduce((sum, value) => sum + value, 0);

  const languageSignals = [metrics.originalLanguage, ...metrics.spokenLanguages].filter(Boolean);
  const languageOverlap = weightedOverlapRatio(languageSignals, cityContext.languageWeights, languageTotal);
  const countryOverlap = weightedOverlapRatio(metrics.productionCountries, cityContext.countryWeights, countryTotal);
  const castOverlap = weightedOverlapRatio(metrics.castNames, cityContext.castNameWeights, castTotal);
  const directorOverlap = weightedOverlapRatio(metrics.directorNames, cityContext.directorNameWeights, directorTotal);
  const peopleOverlap = clamp01(
    (castOverlap * CULTURAL_AFFINITY_WEIGHTS.castWithinPeople) +
    (directorOverlap * CULTURAL_AFFINITY_WEIGHTS.directorWithinPeople),
  );
  const tagOverlap = weightedOverlapRatio(metrics.keywordTags, cityContext.tagWeights, tagTotal);

  const isNonEnglish = Boolean(metrics.originalLanguage) && metrics.originalLanguage !== "en";
  const languageWeight = cityContext.languageWeights.get(metrics.originalLanguage) || 0;
  const nonEnglishAffinity = languageTotal > 0 ? languageWeight / languageTotal : 0;
  const nonEnglishBoost = isNonEnglish ? clamp01(nonEnglishAffinity * CULTURAL_AFFINITY_WEIGHTS.nonEnglishBoostMax) : 0;

  return clamp01(
    (languageOverlap * CULTURAL_AFFINITY_WEIGHTS.language) +
    (countryOverlap * CULTURAL_AFFINITY_WEIGHTS.country) +
    (peopleOverlap * CULTURAL_AFFINITY_WEIGHTS.people) +
    (tagOverlap * CULTURAL_AFFINITY_WEIGHTS.tags) +
    nonEnglishBoost,
  );
}

function scoreMovieForSearch(
  row: CineviewMovieRow,
  metrics: ProviderMovieMetrics,
  theaterHistoryProfile: TheaterHistoryProfile,
  cityContext: CityReelVotesContext,
  regionalFallbackContext: CityReelVotesContext | null,
  selectedTheater: TheaterSummary | null,
): MovieSearchFactorBreakdown {
  const receptionScore = computeReceptionScore(metrics);
  const popularityScore = computePopularityScore(metrics);
  const theaterFit = computeTheaterFitScore(row, metrics, theaterHistoryProfile);
  const theaterFitScore = theaterFit.score;
  const timelinessScore = computeTimelinessScore(metrics, row, receptionScore, popularityScore);

  const movieFactorsScore = theaterFit.available
    ? clamp01(
      (0.35 * receptionScore) +
      (0.25 * popularityScore) +
      (0.25 * theaterFitScore) +
      (0.15 * timelinessScore),
    )
    : clamp01(
      (0.45 * receptionScore) +
      (0.35 * popularityScore) +
      (0.2 * timelinessScore),
    );

  const directVotes = cityContext.directVotesByTitle.get(normalizeTitleKey(metrics.title || row.title)) || 0;
  const rawReelVotesShare = cityContext.totalCityReelVotes > 0 ? clamp01(directVotes / cityContext.totalCityReelVotes) : 0;

  const hasCityCampaignRows = cityContext.directVotesByTitle.size > 0;
  const hasCityComparableTitles =
    cityContext.genreWeights.size > 0 ||
    cityContext.decadeWeights.size > 0 ||
    cityContext.languageWeights.size > 0 ||
    cityContext.countryWeights.size > 0 ||
    cityContext.castNameWeights.size > 0 ||
    cityContext.directorNameWeights.size > 0 ||
    cityContext.tagWeights.size > 0;
  const canUseCitySignal = hasCityCampaignRows && hasCityComparableTitles;

  const genreTotalWeight = Array.from(cityContext.genreWeights.values()).reduce((sum, value) => sum + value, 0);
  const genreScore = canUseCitySignal
    ? weightedOverlapRatio(metrics.genres, cityContext.genreWeights, genreTotalWeight)
    : 0;
  const candidateDecade = decadeStartForDate(metrics.releaseDate || row.releaseDate);
  const decadeScore = canUseCitySignal ? computeDecadeSimilarity(candidateDecade, cityContext.decadeWeights) : 0;
  const culturalAffinityScore = canUseCitySignal ? computeCulturalAffinity(metrics, cityContext) : 0;
  const deterministicMultiSignalAffinity = canUseCitySignal
    ? computeMultiSignalAffinity(row, metrics, cityContext, selectedTheater)
    : {
      hometownOriginMatch: 0,
      castCreativeRepresentationMatch: 0,
      thematicSubcultureMatch: 0,
      highValueSignalCount: 0,
      rawComposite: 0,
    };
  const llAffinityEnrichment = canUseCitySignal
    ? readCachedLlCityAffinityEnrichment(row.tmdbId, selectedTheater?.theater_city_state)
    : null;
  const multiSignalAffinity = mergeDeterministicAndLlAffinity(deterministicMultiSignalAffinity, llAffinityEnrichment);
  const venueProfile = inferVenueProfile(selectedTheater);

  const rawSimilarity = canUseCitySignal ? clamp01(
    (CITY_SIGNAL_WEIGHTS.genre * genreScore) +
    (CITY_SIGNAL_WEIGHTS.decade * decadeScore) +
    (CITY_SIGNAL_WEIGHTS.culturalAffinity * culturalAffinityScore) +
    (CITY_SIGNAL_WEIGHTS.hometownOrigin * multiSignalAffinity.hometownOriginMatch) +
    (CITY_SIGNAL_WEIGHTS.castCreativeRepresentation * multiSignalAffinity.castCreativeRepresentationMatch) +
    (CITY_SIGNAL_WEIGHTS.thematicSubculture * multiSignalAffinity.thematicSubcultureMatch),
  ) : 0;
  const dampenedSimilarity = canUseCitySignal
    ? computeAdaptiveSimilarity(rawSimilarity, multiSignalAffinity, venueProfile)
    : 0;

  const reelVotesShare = canUseCitySignal ? rawReelVotesShare : 0;

  let fallbackSimilarity = 0;
  if (canUseCitySignal && regionalFallbackContext) {
    const hasRegionalComparables =
      regionalFallbackContext.totalCityReelVotes > 0 ||
      regionalFallbackContext.genreWeights.size > 0 ||
      regionalFallbackContext.decadeWeights.size > 0 ||
      regionalFallbackContext.languageWeights.size > 0 ||
      regionalFallbackContext.countryWeights.size > 0 ||
      regionalFallbackContext.castNameWeights.size > 0 ||
      regionalFallbackContext.directorNameWeights.size > 0 ||
      regionalFallbackContext.tagWeights.size > 0;
    if (!hasRegionalComparables) {
      fallbackSimilarity = 0;
    } else {
    const fallbackGenreTotalWeight = Array.from(regionalFallbackContext.genreWeights.values()).reduce((sum, value) => sum + value, 0);
    const fallbackGenreScore = weightedOverlapRatio(metrics.genres, regionalFallbackContext.genreWeights, fallbackGenreTotalWeight);
    const fallbackDecadeScore = computeDecadeSimilarity(candidateDecade, regionalFallbackContext.decadeWeights);
    const fallbackCulturalAffinityScore = computeCulturalAffinity(metrics, regionalFallbackContext);
    const fallbackMultiSignalAffinity = computeMultiSignalAffinity(row, metrics, regionalFallbackContext, selectedTheater);
    const fallbackRawSimilarity = clamp01(
      (CITY_SIGNAL_WEIGHTS.genre * fallbackGenreScore) +
      (CITY_SIGNAL_WEIGHTS.decade * fallbackDecadeScore) +
      (CITY_SIGNAL_WEIGHTS.culturalAffinity * fallbackCulturalAffinityScore) +
      (CITY_SIGNAL_WEIGHTS.hometownOrigin * fallbackMultiSignalAffinity.hometownOriginMatch) +
      (CITY_SIGNAL_WEIGHTS.castCreativeRepresentation * fallbackMultiSignalAffinity.castCreativeRepresentationMatch) +
      (CITY_SIGNAL_WEIGHTS.thematicSubculture * fallbackMultiSignalAffinity.thematicSubcultureMatch),
    );
    fallbackSimilarity = computeAdaptiveSimilarity(fallbackRawSimilarity, fallbackMultiSignalAffinity, venueProfile);
    }
  }

  const bestSimilarity = Math.max(dampenedSimilarity, fallbackSimilarity);
  const cityReelVotesSignal = canUseCitySignal
    ? (reelVotesShare > 0 ? Math.max(reelVotesShare, bestSimilarity) : bestSimilarity)
    : 0;
  const reelVotesShareAvailable = canUseCitySignal;
  const dampenedSimilarityAvailable = canUseCitySignal;
  const cityReelVotesSignalAvailable = canUseCitySignal;

  const blendedScore = clamp01(
    (MOVIE_SEARCH_SCORE_BLEND.movieFactors * movieFactorsScore) +
    (MOVIE_SEARCH_SCORE_BLEND.citySignal * cityReelVotesSignal),
  );
  const movieSearchScore = cityReelVotesSignalAvailable
    ? Math.max(movieFactorsScore, blendedScore)
    : movieFactorsScore;

  return {
    receptionScore: roundTo4(receptionScore),
    popularityScore: roundTo4(popularityScore),
    theaterFitScore: roundTo4(theaterFitScore),
    timelinessScore: roundTo4(timelinessScore),
    movieFactorsScore: roundTo4(movieFactorsScore),
    reelVotesShare: roundTo4(reelVotesShare),
    genreScore: roundTo4(genreScore),
    decadeScore: roundTo4(decadeScore),
    culturalAffinityScore: roundTo4(culturalAffinityScore),
    rawSimilarity: roundTo4(rawSimilarity),
    dampenedSimilarity: roundTo4(dampenedSimilarity),
    cityReelVotesSignal: roundTo4(cityReelVotesSignal),
    movieSearchScore: roundTo4(movieSearchScore),
    hometownAffinity: roundTo4(multiSignalAffinity.hometownOriginMatch),
    castRepresentationAffinity: roundTo4(multiSignalAffinity.castCreativeRepresentationMatch),
    thematicAffinity: roundTo4(multiSignalAffinity.thematicSubcultureMatch),
    llmEnrichmentUsed: Boolean(llAffinityEnrichment),
    llmEnrichmentSource: llAffinityEnrichment?.source || "deterministic-fallback",
    llmRationale: llAffinityEnrichment?.reason || "Deterministic fallback scoring is active until cached LLM enrichment is available.",
    theaterFitAvailable: theaterFit.available,
    reelVotesShareAvailable,
    dampenedSimilarityAvailable,
    cityReelVotesSignalAvailable,
  };
}

function buildReelVotesContextFromCampaigns(
  campaigns: CampaignSummary[],
  detailByTitleKey: Record<string, EnrichedMovieDetail>,
): CityReelVotesContext {
  const context: CityReelVotesContext = {
    totalCityReelVotes: 0,
    directVotesByTitle: new Map<string, number>(),
    genreWeights: new Map<string, number>(),
    decadeWeights: new Map<number, number>(),
    languageWeights: new Map<string, number>(),
    countryWeights: new Map<string, number>(),
    castNameWeights: new Map<string, number>(),
    directorNameWeights: new Map<string, number>(),
    tagWeights: new Map<string, number>(),
    nonEnglishWeight: 0,
  };

  const addWeight = <K extends string | number>(map: Map<K, number>, key: K, amount: number) => {
    if (!amount || !Number.isFinite(amount)) return;
    map.set(key, (map.get(key) || 0) + amount);
  };

  campaigns.forEach((campaign) => {
    (campaign.choices || []).forEach((choice) => {
      const voteCount = Math.max(0, Number(choice?.voteCount || 0));
      const titleKey = normalizeTitleKey(choice?.title || "");
      if (!titleKey) return;

      context.totalCityReelVotes += voteCount;
      context.directVotesByTitle.set(titleKey, (context.directVotesByTitle.get(titleKey) || 0) + voteCount);

      const detail = detailByTitleKey[titleKey];
      if (!detail) return;

      const weight = Math.max(1, voteCount);
      detail.genres.forEach((genre) => addWeight(context.genreWeights, genre, weight));
      const decade = decadeStartForDate(detail.releaseDate);
      if (decade !== null) addWeight(context.decadeWeights, decade, weight);

      const languageValues = [detail.originalLanguage, ...detail.spokenLanguages].filter(Boolean);
      languageValues.forEach((lang) => addWeight(context.languageWeights, lang, weight));
      if (detail.originalLanguage && detail.originalLanguage !== "en") {
        context.nonEnglishWeight += weight;
      }

      detail.productionCountries.forEach((country) => addWeight(context.countryWeights, country, weight));
      detail.castNames.forEach((name) => addWeight(context.castNameWeights, name, weight));
      detail.directorNames.forEach((name) => addWeight(context.directorNameWeights, name, weight));
      detail.keywordTags.forEach((tag) => addWeight(context.tagWeights, tag, weight));
    });
  });

  return context;
}

function buildCineviewRows(rowsBySource: Array<{ key: CineviewSourceKey; items: any[] }>): CineviewMovieRow[] {
  const aggregate = new Map<number, CineviewMovieRow>();

  for (const source of rowsBySource) {
    for (const item of source.items) {
      const tmdbId = Number(item?.id || 0);
      const title = String(item?.title || "").trim();
      if (!tmdbId || !title) continue;

      const releaseDate = String(item?.release_date || "").trim();
      const popularity = Number(item?.popularity || 0);
      const voteAverage = Number(item?.vote_average || 0);
      const voteCount = Number(item?.vote_count || 0);
      const originalLanguage = String(item?.original_language || "").toUpperCase() || "—";
      const overview = String(item?.overview || "").trim();
      const posterPath = String(item?.poster_path || "").trim();

      const existing = aggregate.get(tmdbId);
      if (!existing) {
        const trendPoints = CINEVIEW_SOURCE_WEIGHTS[source.key];
        const category = buildCineviewCategory(releaseDate);
        const globalPulse = Number((
          popularity * 0.55 +
          voteAverage * 8 +
          Math.log10(voteCount + 1) * 14 +
          trendPoints
        ).toFixed(1));

        aggregate.set(tmdbId, {
          tmdbId,
          imdbId: null,
          title,
          releaseDate,
          popularity,
          voteAverage,
          voteCount,
          originalLanguage,
          overview,
          posterPath,
          sources: [source.key],
          trendPoints,
          globalPulse,
          category,
          trajectory: buildTrajectory(releaseDate, trendPoints, popularity),
        });
        continue;
      }

      if (!existing.sources.includes(source.key)) {
        existing.sources = [...existing.sources, source.key];
        existing.trendPoints += CINEVIEW_SOURCE_WEIGHTS[source.key];
      }
      existing.popularity = Math.max(existing.popularity, popularity);
      existing.voteAverage = Math.max(existing.voteAverage, voteAverage);
      existing.voteCount = Math.max(existing.voteCount, voteCount);
      if (!existing.overview && overview) existing.overview = overview;
      if (!existing.posterPath && posterPath) existing.posterPath = posterPath;
      existing.globalPulse = Number((
        existing.popularity * 0.55 +
        existing.voteAverage * 8 +
        Math.log10(existing.voteCount + 1) * 14 +
        existing.trendPoints
      ).toFixed(1));
      existing.trajectory = buildTrajectory(existing.releaseDate, existing.trendPoints, existing.popularity);
    }
  }

  return Array.from(aggregate.values())
    .sort((a, b) => b.globalPulse - a.globalPulse)
    .slice(0, 120);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function anniversaryBonus(releaseDate: string): number {
  const releaseMs = parseReleaseDateToMs(releaseDate);
  if (!releaseMs) return 0;
  const releaseYear = new Date(releaseMs).getUTCFullYear();
  const nowYear = new Date().getUTCFullYear();
  const age = Math.max(0, nowYear - releaseYear);
  const milestones = new Set([10, 20, 25, 30, 40, 50, 60, 75]);
  if (!milestones.has(age)) return 0;
  if (age >= 50) return 10;
  if (age >= 25) return 8;
  return 5;
}

interface TheaterFitBreakdown {
  score: number;
  confidence: "High" | "Medium" | "Cold-Start";
  parts: {
    historicalAlignment: number;
    genreRatingDaypartAffinity: number;
    audienceAndLocalAlignment: number;
    anniversaryBonus: number;
  };
}

interface LineupMovie {
  tmdbId: number;
  imdbId: string | null;
  title: string;
  releaseDate: string;
  category: CineviewCategory;
}

function normalizeTextToken(value: unknown): string {
  return String(value || "").trim().toLowerCase();
}

function normalizeTitleKey(value: unknown): string {
  return normalizeTextToken(value)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeCityKey(value: unknown): string {
  return normalizeTextToken(value).split(",")[0].trim();
}

function normalizeStateKey(value: unknown): string {
  const raw = normalizeTextToken(value);
  if (!raw) return "";
  const parts = raw.split(",").map((part) => part.trim()).filter(Boolean);
  return parts[parts.length - 1] || "";
}

function buildMoviePosterUrl(posterPath: string): string | null {
  const raw = String(posterPath || "").trim();
  if (!raw) return null;
  if (raw.startsWith("http://") || raw.startsWith("https://")) return raw;
  if (raw.startsWith("/")) return `https://image.tmdb.org/t/p/w342${raw}`;
  return null;
}

function parseReleaseYear(value: string): number | null {
  const parsed = Number(String(value || "").slice(0, 4));
  return Number.isFinite(parsed) && parsed >= 1888 ? parsed : null;
}

function decadeStartForDate(value: string): number | null {
  const year = parseReleaseYear(value);
  if (!year) return null;
  return Math.floor(year / 10) * 10;
}

function roundTo4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10000) / 10000;
}

function compareScoredRows(a: ScoredMovieRow, b: ScoredMovieRow): number {
  if (b.scoring.movieSearchScore !== a.scoring.movieSearchScore) {
    return b.scoring.movieSearchScore - a.scoring.movieSearchScore;
  }
  if (b.scoring.cityReelVotesSignal !== a.scoring.cityReelVotesSignal) {
    return b.scoring.cityReelVotesSignal - a.scoring.cityReelVotesSignal;
  }
  if (b.scoring.reelVotesShare !== a.scoring.reelVotesShare) {
    return b.scoring.reelVotesShare - a.scoring.reelVotesShare;
  }
  if (b.scoring.movieFactorsScore !== a.scoring.movieFactorsScore) {
    return b.scoring.movieFactorsScore - a.scoring.movieFactorsScore;
  }
  return b.scoring.receptionScore - a.scoring.receptionScore;
}

function normalizeRecommendationScore(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  if (n <= 1) return clamp01(n);
  if (n <= 100) return clamp01(n / 100);
  return clamp01(Math.log10(n + 1) / 3);
}

function slugifyTheaterId(value: string): string {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildRecommendationTheaterIds(theater: TheaterSummary): string[] {
  const set = new Set<string>();
  const rawName = String(theater.theater_name || "").trim();
  const keyName = String(theater.theater_key || "").split("|")[1] || "";

  const push = (value: string) => {
    const normalized = String(value || "").trim();
    if (!normalized) return;
    set.add(normalized);
  };

  push(String(theater.theater_code || ""));
  push(String(theater.theater_key || ""));

  const nameCandidates = [rawName, keyName].map((name) => slugifyTheaterId(name)).filter(Boolean);
  nameCandidates.forEach((slug) => {
    push(slug);
    push(slug.replace(/^the-/, ""));
    push(slug.replace(/-(theater|theatre|cinema|cinemas)$/, ""));
  });

  return Array.from(set);
}

function isRecommendationNotFoundError(error: any): boolean {
  const code = String(error?.code || "").toLowerCase();
  const message = String(error?.message || "").toLowerCase();
  return (
    code.includes("not-found") ||
    message.includes("[404]") ||
    message.includes("theater not found")
  );
}

function parseLineupMovies(raw: string | null): LineupMovie[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((row: any) => ({
        tmdbId: Number(row?.tmdbId || 0),
        imdbId: String(row?.imdbId || "").trim() || null,
        title: String(row?.title || "").trim(),
        releaseDate: String(row?.releaseDate || "").trim(),
        category: row?.category === "repertory" ? "repertory" : "first_run",
      }))
      .filter((row: LineupMovie) => row.tmdbId > 0 && Boolean(row.title))
      .slice(0, 3);
  } catch {
    return [];
  }
}

function moveLineupItem(list: LineupMovie[], index: number, direction: -1 | 1): LineupMovie[] {
  const nextIndex = index + direction;
  if (nextIndex < 0 || nextIndex >= list.length) return list;
  const next = [...list];
  const [picked] = next.splice(index, 1);
  next.splice(nextIndex, 0, picked);
  return next;
}

function localProfileSignal(theater: TheaterSummary | null): number {
  if (!theater) return 0.5;
  const population = Number(theater.population || 0);
  const medianIncome = Number(theater.median_household_income || 0);
  const medianAge = Number(theater.median_age || 0);
  const screens = Number(theater.total_screens || 0);
  const historicalCatalog = Number(theater.unique_movies || 0);

  const ageSignal = medianAge > 0 ? clamp01(1 - Math.abs(medianAge - 36) / 24) : 0.5;
  const populationSignal = population > 0 ? clamp01(Math.log10(population + 10) / 6) : 0.5;
  const incomeSignal = medianIncome > 0 ? clamp01((medianIncome - 30000) / 120000) : 0.5;
  const scaleSignal = clamp01(((screens * 0.35) + (historicalCatalog * 0.03)) / 10);

  return clamp01((ageSignal * 0.25) + (populationSignal * 0.3) + (incomeSignal * 0.2) + (scaleSignal * 0.25));
}

function calculateTheaterFit(
  row: CineviewMovieRow,
  theater: TheaterSummary | null,
  mode: CineviewCategory,
  localRecommendationScore: number,
): TheaterFitBreakdown {
  const releaseMs = parseReleaseDateToMs(row.releaseDate);
  const ageDays = releaseMs ? Math.floor((Date.now() - releaseMs) / (24 * 60 * 60 * 1000)) : 365;
  const momentum = clamp01(row.trendPoints / 100);
  const audienceStrength = clamp01(row.voteAverage / 10);
  const demandStrength = clamp01(Math.log10(row.voteCount + 1) / 6);
  const freshness = clamp01(ageDays <= 0 ? 1 : ageDays <= 60 ? 1 - (ageDays / 120) : 0.35);
  const modeAlignment =
    mode === "all"
      ? (row.category === "first_run" ? 0.8 : 0.78)
      : mode === row.category
        ? 0.92
        : 0.52;
  const profileStrength = localProfileSignal(theater);
  const recommendationStrength = clamp01(localRecommendationScore);
  const scheduleSignal = clamp01(Number(theater?.non_friday_rate ?? 0));

  // 50% historical demographic alignment: historical profile + comparable history signal
  const historicalAlignment = clamp01(
    (recommendationStrength * 0.46) +
    (audienceStrength * 0.24) +
    (demandStrength * 0.12) +
    (profileStrength * 0.18),
  );

  // 30% genre/rating/daypart affinity proxy: mode alignment + freshness + theater schedule habits
  const genreRatingDaypartAffinity = clamp01(
    (modeAlignment * 0.55) +
    (freshness * 0.27) +
    (scheduleSignal * 0.18),
  );

  // 20% audience + local alignment
  const audienceAndLocalAlignment = clamp01(
    (audienceStrength * 0.4) +
    (demandStrength * 0.2) +
    (profileStrength * 0.25) +
    (recommendationStrength * 0.15),
  );

  const weighted = {
    historicalAlignment: historicalAlignment * 50,
    genreRatingDaypartAffinity: genreRatingDaypartAffinity * 30,
    audienceAndLocalAlignment: audienceAndLocalAlignment * 20,
  };

  const bonus = anniversaryBonus(row.releaseDate);
  const baseScore = weighted.historicalAlignment + weighted.genreRatingDaypartAffinity + weighted.audienceAndLocalAlignment;
  const score = Math.min(100, Math.round(baseScore + bonus));

  let confidence: "High" | "Medium" | "Cold-Start" = "Cold-Start";
  if (recommendationStrength > 0.65 || (row.voteCount >= 10000 && row.sources.length >= 3)) confidence = "High";
  else if (recommendationStrength > 0.3 || row.voteCount >= 2500 || row.sources.length >= 2) confidence = "Medium";

  return {
    score,
    confidence,
    parts: {
      historicalAlignment: Math.round(weighted.historicalAlignment),
      genreRatingDaypartAffinity: Math.round(weighted.genreRatingDaypartAffinity),
      audienceAndLocalAlignment: Math.round(weighted.audienceAndLocalAlignment),
      anniversaryBonus: bonus,
    },
  };
}

function FindMovieTab({
  isSuperAdmin: _isSuperAdmin,
  selectedTheater,
}: {
  isSuperAdmin: boolean;
  selectedTheater: TheaterSummary | null;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [rows, setRows] = useState<CineviewMovieRow[]>([]);
  const [windowFilter, setWindowFilter] = useState<CineviewWindow>("last_30");
  const [categoryFilter, setCategoryFilter] = useState<CineviewCategory>("all");
  const [sortKey, setSortKey] = useState<CineviewSortKey>("global_pulse");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchingCatalog, setSearchingCatalog] = useState(false);
  const [searchResults, setSearchResults] = useState<MovieSearchResult[]>([]);
  const [searchError, setSearchError] = useState("");
  const [focusedMovieId, setFocusedMovieId] = useState<number | null>(null);
  const [recommendationLookup, setRecommendationLookup] = useState<Record<number, number>>({});
  const [recommendationCount, setRecommendationCount] = useState(0);
  const [lineup, setLineup] = useState<LineupMovie[]>([]);
  const [lineupModalOpen, setLineupModalOpen] = useState(false);
  const [pendingReplaceMovie, setPendingReplaceMovie] = useState<LineupMovie | null>(null);
  const [lineupNotice, setLineupNotice] = useState("");
  const [campaignSignalRows, setCampaignSignalRows] = useState<CampaignSummary[]>([]);
  const [salesAnalyticsHistory, setSalesAnalyticsHistory] = useState<SalesAnalytics | null>(null);
  const [detailByTmdbId, setDetailByTmdbId] = useState<Record<number, EnrichedMovieDetail>>({});
  const [cityChoiceDetailByTitle, setCityChoiceDetailByTitle] = useState<Record<string, EnrichedMovieDetail>>({});
  const [cityAffinityRevision, setCityAffinityRevision] = useState(0);
  const fitCacheRef = useRef<Map<string, TheaterFitBreakdown>>(new Map());
  const detailRequestRef = useRef<Set<number>>(new Set());
  const cityChoiceRequestRef = useRef<Set<string>>(new Set());
  const cityAffinityRequestRef = useRef<Set<string>>(new Set());

  const lineupScopeKey = useMemo(() => selectedTheater?.theater_key || "global", [selectedTheater?.theater_key]);
  const selectedCityKey = useMemo(() => normalizeCityKey(selectedTheater?.theater_city_state || ""), [selectedTheater?.theater_city_state]);
  const selectedStateKey = useMemo(() => normalizeStateKey(selectedTheater?.theater_city_state || ""), [selectedTheater?.theater_city_state]);

  const cityCampaignRows = useMemo(() => {
    if (!selectedCityKey) return [];
    return campaignSignalRows.filter((campaign) => (
      normalizeCityKey(campaign.market) === selectedCityKey &&
      String(campaign.status || "").toLowerCase() === "active"
    ));
  }, [campaignSignalRows, selectedCityKey]);

  const stateFallbackCampaignRows = useMemo(() => {
    if (!selectedStateKey) return [];
    return campaignSignalRows.filter((campaign) => (
      normalizeStateKey(campaign.market) === selectedStateKey &&
      String(campaign.status || "").toLowerCase() === "active"
    ));
  }, [campaignSignalRows, selectedStateKey]);

  const signalCampaignRowsForDetails = useMemo(() => {
    const merged = [...cityCampaignRows, ...stateFallbackCampaignRows];
    const byId = new Map<string, CampaignSummary>();
    merged.forEach((campaign) => {
      byId.set(campaign.id, campaign);
    });
    return Array.from(byId.values());
  }, [cityCampaignRows, stateFallbackCampaignRows]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const storageKey = `reelsuccess:campaign-lineup:${lineupScopeKey}`;
    const saved = window.localStorage.getItem(storageKey);
    setLineup(parseLineupMovies(saved));
    setPendingReplaceMovie(null);
    setLineupNotice("");
  }, [lineupScopeKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const storageKey = `reelsuccess:campaign-lineup:${lineupScopeKey}`;
    window.localStorage.setItem(storageKey, JSON.stringify(lineup.slice(0, 3)));
  }, [lineup, lineupScopeKey]);

  useEffect(() => {
    if (lineup.length === 0 && lineupModalOpen) {
      setLineupModalOpen(false);
      setPendingReplaceMovie(null);
    }
  }, [lineup.length, lineupModalOpen]);

  useEffect(() => {
    if (!selectedTheater?.theater_key) {
      setSalesAnalyticsHistory(null);
      return;
    }

    let cancelled = false;
    const now = new Date();
    const endDate = now.toISOString().slice(0, 10);
    const startDate = `${Math.max(2000, now.getUTCFullYear() - 10)}-01-01`;

    getSalesAnalytics({ theaterKey: selectedTheater.theater_key, startDate, endDate })
      .then((response: any) => {
        if (cancelled) return;
        setSalesAnalyticsHistory((response?.data || null) as SalesAnalytics | null);
      })
      .catch(() => {
        if (cancelled) return;
        setSalesAnalyticsHistory(null);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedTheater?.theater_key]);

  useEffect(() => {
    let cancelled = false;

    setLoading(true);
    setError("");

    Promise.all(
      CINEVIEW_SOURCES.map(async (source) => ({ key: source.key, items: await fetchCineviewSource(source) })),
    )
      .then((results) => {
        if (cancelled) return;
        setRows(buildCineviewRows(results));
      })
      .catch((err: any) => {
        console.error("Cineview TMDB load failed:", err);
        if (!cancelled) {
          setError(err?.message || "Could not load Movie Search results.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const term = searchQuery.trim();
    if (term.length < 2) {
      setSearchResults([]);
      setSearchError("");
      setSearchingCatalog(false);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      setSearchingCatalog(true);
      setSearchError("");
      searchMoviesByQuery(term, 20)
        .then((results) => {
          if (cancelled) return;
          setSearchResults(results);
        })
        .catch((err: any) => {
          if (cancelled) return;
          console.error("Movie catalog search failed:", err);
          setSearchError(err?.message || "Could not search movie catalog.");
          setSearchResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearchingCatalog(false);
        });
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery]);

  useEffect(() => {
    if (!selectedCityKey && !selectedStateKey) {
      setCampaignSignalRows([]);
      return;
    }

    let cancelled = false;
    getCampaignSummaries({ includeArchived: false })
      .then((rows) => {
        if (cancelled) return;
        setCampaignSignalRows(rows);
      })
      .catch(() => {
        if (cancelled) return;
        setCampaignSignalRows([]);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedCityKey, selectedStateKey]);

  useEffect(() => {
    if (!selectedTheater?.theater_key) {
      setRecommendationLookup({});
      setRecommendationCount(0);
      return;
    }

    let cancelled = false;
    setRecommendationLookup({});
    setRecommendationCount(0);

    (async () => {
      const mode = categoryFilter === "all" ? null : categoryFilter;
      const ids = buildRecommendationTheaterIds(selectedTheater);
      let payload: any = null;
      let lastError: any = null;

      for (const theaterId of ids) {
        try {
          const response: any = await getVenueRecommendations({ theater_id: theaterId, mode });
          payload = response?.data || {};
          break;
        } catch (error: any) {
          lastError = error;
          if (isRecommendationNotFoundError(error)) {
            continue;
          }
          throw error;
        }
      }

      if (cancelled) return;

      if (!payload) {
        if (lastError && !isRecommendationNotFoundError(lastError)) {
          console.error("Local recommendation lookup failed:", lastError);
        }
        setRecommendationLookup({});
        setRecommendationCount(0);
        return;
      }

      const firstRun = Array.isArray(payload?.first_run_picks) ? payload.first_run_picks : [];
      const repertory = Array.isArray(payload?.repertory_picks) ? payload.repertory_picks : [];
      const picks = [...firstRun, ...repertory];
      const lookup: Record<number, number> = {};
      picks.forEach((film: any) => {
        const tmdbId = Number(film?.tmdb_id || 0);
        if (!tmdbId) return;
        const normalized = normalizeRecommendationScore(film?.score);
        lookup[tmdbId] = Math.max(lookup[tmdbId] || 0, normalized);
      });
      setRecommendationLookup(lookup);
      setRecommendationCount(Object.keys(lookup).length);
    })().catch((err: any) => {
      if (cancelled) return;
      console.error("Local recommendation lookup failed:", err);
      setRecommendationLookup({});
      setRecommendationCount(0);
    });

    return () => {
      cancelled = true;
    };
  }, [selectedTheater?.theater_key, categoryFilter]);

  const scopedRows = useMemo(() => {
    const now = Date.now();
    const windowMs =
      windowFilter === "last_30"
        ? 30 * 24 * 60 * 60 * 1000
        : windowFilter === "last_12m"
          ? 365 * 24 * 60 * 60 * 1000
          : Number.POSITIVE_INFINITY;

    const next = rows.filter((row) => {
      const releaseMs = parseReleaseDateToMs(row.releaseDate);
      const inWindow = windowMs === Number.POSITIVE_INFINITY
        ? true
        : (releaseMs ? now - releaseMs <= windowMs : false);
      if (!inWindow) return false;

      if (categoryFilter !== "all" && row.category !== categoryFilter) return false;
      return true;
    });

    next.sort((a, b) => {
      if (sortKey === "audience") return b.voteAverage - a.voteAverage;
      if (sortKey === "votes") return b.voteCount - a.voteCount;
      if (sortKey === "newest") return parseReleaseDateToMs(b.releaseDate) - parseReleaseDateToMs(a.releaseDate);
      return b.globalPulse - a.globalPulse;
    });

    return next;
  }, [rows, windowFilter, categoryFilter, sortKey]);

  const searchTerm = searchQuery.trim().toLowerCase();
  const indexedRowsById = useMemo(() => {
    const next = new Map<number, CineviewMovieRow>();
    scopedRows.forEach((row) => next.set(row.tmdbId, row));
    return next;
  }, [scopedRows]);

  const searchedRows = useMemo(() => {
    if (!searchTerm) return [];

    const fromCatalog = searchResults
      .map((result) => {
        const existing = indexedRowsById.get(result.tmdbId);
        if (existing) return existing;

        const releaseDate = String(result.releaseDate || "").trim();
        const scoreRaw = Number(String(result.starRating || "").replace(/[^\d.]/g, ""));
        const voteAverage = Number.isFinite(scoreRaw) ? scoreRaw : 0;
        const category = buildCineviewCategory(releaseDate);

        return {
          tmdbId: result.tmdbId,
          imdbId: null,
          title: result.title,
          releaseDate,
          popularity: 0,
          voteAverage,
          voteCount: 0,
          originalLanguage: "—",
          overview: "",
          posterPath: result.poster || "",
          sources: ["trending"] as CineviewSourceKey[],
          trendPoints: 12,
          globalPulse: voteAverage * 8,
          category,
          trajectory: category === "repertory" ? "Catalog longevity" : "Search result",
        } as CineviewMovieRow;
      })
      .filter((row) => categoryFilter === "all" || row.category === categoryFilter);

    if (fromCatalog.length) return fromCatalog;

    return scopedRows.filter((row) => (
      row.title.toLowerCase().includes(searchTerm) ||
      row.originalLanguage.toLowerCase().includes(searchTerm) ||
      row.trajectory.toLowerCase().includes(searchTerm)
    ));
  }, [searchResults, indexedRowsById, categoryFilter, scopedRows, searchTerm]);

  const bestCalculatedRows = useMemo(() => {
    return [...scopedRows]
      .sort((a, b) => b.globalPulse - a.globalPulse)
      .slice(0, 20);
  }, [scopedRows]);

  const activeRows = searchTerm ? searchedRows : bestCalculatedRows;

  const historicalMovieTmdbIds = useMemo(() => {
    if (!salesAnalyticsHistory?.movies?.length) return [] as number[];
    return salesAnalyticsHistory.movies
      .map((movie) => parseTmdbIdFromMovieId(movie.movieId))
      .filter((tmdbId): tmdbId is number => Boolean(tmdbId))
      .slice(0, 80);
  }, [salesAnalyticsHistory]);

  useEffect(() => {
    const targets = Array.from(new Set([
      ...activeRows.map((row) => row.tmdbId).filter((tmdbId) => tmdbId > 0),
      ...historicalMovieTmdbIds,
    ]));
    if (!targets.length) return;
    let cancelled = false;

    targets.forEach((tmdbId) => {
      if (detailByTmdbId[tmdbId]) return;
      if (detailRequestRef.current.has(tmdbId)) return;
      detailRequestRef.current.add(tmdbId);
      fetchTmdbMovieDetail(tmdbId)
        .then((detail) => {
          if (cancelled || !detail) return;
          setDetailByTmdbId((prev) => (prev[tmdbId] ? prev : { ...prev, [tmdbId]: detail }));
        })
        .finally(() => {
          detailRequestRef.current.delete(tmdbId);
        });
    });

    return () => {
      cancelled = true;
    };
  }, [activeRows, historicalMovieTmdbIds, detailByTmdbId]);

  const theaterHistoryProfile = useMemo(() => {
    return buildTheaterHistoryProfile(salesAnalyticsHistory, detailByTmdbId);
  }, [salesAnalyticsHistory, detailByTmdbId]);

  useEffect(() => {
    if (!signalCampaignRowsForDetails.length) {
      setCityChoiceDetailByTitle({});
      return;
    }

    let cancelled = false;
    const titles = Array.from(
      new Set(
        signalCampaignRowsForDetails
          .flatMap((campaign) => campaign.choices || [])
          .map((choice) => String(choice?.title || "").trim())
          .filter(Boolean),
      ),
    ).slice(0, 60);

    titles.forEach((title) => {
      const key = normalizeTitleKey(title);
      if (!key || cityChoiceDetailByTitle[key]) return;
      if (cityChoiceRequestRef.current.has(key)) return;
      cityChoiceRequestRef.current.add(key);
      getMovieMetadataByTitle(title)
        .then((meta) => {
          const tmdbId = Number(meta?.tmdbId || 0);
          if (!tmdbId) return null;
          return fetchTmdbMovieDetail(tmdbId);
        })
        .then((detail) => {
          if (cancelled || !detail) return;
          setCityChoiceDetailByTitle((prev) => (prev[key] ? prev : { ...prev, [key]: detail }));
        })
        .finally(() => {
          cityChoiceRequestRef.current.delete(key);
        });
    });

    return () => {
      cancelled = true;
    };
  }, [signalCampaignRowsForDetails, cityChoiceDetailByTitle]);

  const cityReelVotesContext = useMemo<CityReelVotesContext>(() => {
    return buildReelVotesContextFromCampaigns(cityCampaignRows, cityChoiceDetailByTitle);
  }, [cityCampaignRows, cityChoiceDetailByTitle]);

  const regionalFallbackContext = useMemo<CityReelVotesContext | null>(() => {
    if (!stateFallbackCampaignRows.length) return null;
    const context = buildReelVotesContextFromCampaigns(stateFallbackCampaignRows, cityChoiceDetailByTitle);
    const hasComparables =
      context.totalCityReelVotes > 0 ||
      context.genreWeights.size > 0 ||
      context.decadeWeights.size > 0 ||
      context.languageWeights.size > 0 ||
      context.countryWeights.size > 0 ||
      context.castNameWeights.size > 0 ||
      context.directorNameWeights.size > 0 ||
      context.tagWeights.size > 0;
    return hasComparables ? context : null;
  }, [stateFallbackCampaignRows, cityChoiceDetailByTitle]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const cityState = selectedTheater?.theater_city_state || "";
    const { city, state } = parseCityStateLabel(cityState);
    if (!city || !state) return;
    if (!activeRows.length) return;

    let cancelled = false;
    const candidates = activeRows.slice(0, 40);
    const venueType = inferVenueProfile(selectedTheater);

    candidates.forEach((row) => {
      const canonicalMovieId = `tmdb:${row.tmdbId}`;
      const localCacheKey = buildCityAffinityLocalCacheKey(canonicalMovieId, city, state);
      if (window.localStorage.getItem(localCacheKey)) return;
      if (cityAffinityRequestRef.current.has(localCacheKey)) return;
      cityAffinityRequestRef.current.add(localCacheKey);

      const detail = detailByTmdbId[row.tmdbId] || null;
      const metrics = blendProviderMetrics(row, detail);
      const releaseYear = String((metrics.releaseDate || row.releaseDate || "").slice(0, 4)).trim();

      reelSuccessGetCityAffinityEnrichment({
        canonicalMovieId,
        city,
        state,
        theaterName: selectedTheater?.theater_name || "",
        venueType,
        schemaVersion: CITY_AFFINITY_CACHE_SCHEMA_VERSION,
        movie: {
          canonicalMovieId,
          title: metrics.title || row.title,
          releaseYear,
          overview: row.overview || "",
          genres: metrics.genres || [],
          keywords: metrics.keywordTags || [],
          directors: metrics.directorNames || [],
          cast: metrics.castNames || [],
          originalLanguage: metrics.originalLanguage || "",
          productionCountries: metrics.productionCountries || [],
        },
      })
        .then((response: any) => {
          if (cancelled) return;
          const payload = response?.data || {};
          const enrichment = payload?.enrichment || {};
          const normalized = {
            hometownMatch: clamp01(Number(enrichment?.hometownAffinity)),
            castRepresentationMatch: clamp01(Number(enrichment?.castRepresentationAffinity)),
            thematicMatch: clamp01(Number(enrichment?.thematicAffinity)),
            cityAffinityScore: clamp01(Number(enrichment?.overallCityAffinity)),
            reason: String(enrichment?.rationale || "").trim(),
            source: String(payload?.status || "").toLowerCase() === "cached" || String(payload?.status || "").toLowerCase() === "generated"
              ? "cached-llm"
              : "deterministic-fallback",
          } as LlCityAffinityEnrichment;

          window.localStorage.setItem(localCacheKey, JSON.stringify(normalized));
          setCityAffinityRevision((prev) => prev + 1);
        })
        .catch((err) => {
          if (cancelled) return;
          console.warn("City-affinity enrichment request failed; deterministic fallback will remain active.", err);
        })
        .finally(() => {
          cityAffinityRequestRef.current.delete(localCacheKey);
        });
    });

    return () => {
      cancelled = true;
    };
  }, [activeRows, detailByTmdbId, selectedTheater]);

  const scoredActiveRows = useMemo<ScoredMovieRow[]>(() => {
    const scored = activeRows.map((row) => {
      const detail = detailByTmdbId[row.tmdbId] || null;
      const metrics = blendProviderMetrics(row, detail);
      const scoring = scoreMovieForSearch(
        row,
        metrics,
        theaterHistoryProfile,
        cityReelVotesContext,
        regionalFallbackContext,
        selectedTheater,
      );
      return {
        ...row,
        imdbId: metrics.imdbId,
        scoring,
      };
    });
    scored.sort(compareScoredRows);
    return scored;
  }, [activeRows, detailByTmdbId, theaterHistoryProfile, cityReelVotesContext, regionalFallbackContext, selectedTheater, cityAffinityRevision]);

  useEffect(() => {
    if (!scoredActiveRows.length) {
      setFocusedMovieId(null);
      return;
    }
    if (!focusedMovieId || !scoredActiveRows.some((row) => row.tmdbId === focusedMovieId)) {
      setFocusedMovieId(scoredActiveRows[0].tmdbId);
    }
  }, [scoredActiveRows, focusedMovieId]);

  const focusedRow = useMemo(
    () => scoredActiveRows.find((row) => row.tmdbId === focusedMovieId) || scoredActiveRows[0] || null,
    [scoredActiveRows, focusedMovieId],
  );

  function getCachedScore(row: CineviewMovieRow): number | null {
    const scored = scoredActiveRows.find((candidate) => candidate.tmdbId === row.tmdbId);
    return scored ? Math.round(scored.scoring.movieSearchScore * 100) : null;
  }

  function rowToLineupMovie(row: CineviewMovieRow | ScoredMovieRow): LineupMovie {
    const imdbId = "imdbId" in row ? (row.imdbId || null) : null;
    return {
      tmdbId: row.tmdbId,
      imdbId,
      title: row.title,
      releaseDate: row.releaseDate,
      category: row.category,
    };
  }

  function getFitScoreForLineupMovie(movie: LineupMovie): number {
    const theaterScope = selectedTheater?.theater_key || "no_theater";
    const key = `${theaterScope}|${categoryFilter}|${movie.tmdbId}`;
    const cached = fitCacheRef.current.get(key);
    if (cached) return cached.score;

    const row =
      rows.find((candidate) => candidate.tmdbId === movie.tmdbId) ||
      ({
        tmdbId: movie.tmdbId,
        imdbId: movie.imdbId || null,
        title: movie.title,
        releaseDate: movie.releaseDate,
        popularity: 0,
        voteAverage: 0,
        voteCount: 0,
        originalLanguage: "—",
        overview: "",
        posterPath: "",
        sources: ["trending"] as CineviewSourceKey[],
        trendPoints: 12,
        globalPulse: 0,
        category: movie.category,
        trajectory: movie.category === "repertory" ? "Catalog longevity" : "Search result",
      } as CineviewMovieRow);

    const recStrength = recommendationLookup[movie.tmdbId] || 0;
    const calculated = calculateTheaterFit(row, selectedTheater, categoryFilter, recStrength);
    fitCacheRef.current.set(key, calculated);
    return calculated.score;
  }

  const projectedCampaignScore = useMemo(() => {
    if (!lineup.length) {
      return { score: 0, fit: 0, historical: 0, variety: 0 };
    }

    const fitScores = lineup.map((movie) => getFitScoreForLineupMovie(movie));
    const avgFit = fitScores.reduce((sum, score) => sum + score, 0) / fitScores.length;

    const historicalSignals = lineup.map((movie) => (recommendationLookup[movie.tmdbId] || 0) * 100);
    const avgHistorical = historicalSignals.reduce((sum, value) => sum + value, 0) / historicalSignals.length;

    const releaseYears = lineup
      .map((movie) => {
        const parsed = parseReleaseDateToMs(movie.releaseDate);
        return parsed ? new Date(parsed).getUTCFullYear() : null;
      })
      .filter((value): value is number => value !== null);
    const uniqueYears = new Set(releaseYears).size;
    const uniqueCategories = new Set(lineup.map((movie) => movie.category)).size;
    const yearSpread = releaseYears.length > 1 ? Math.max(...releaseYears) - Math.min(...releaseYears) : 0;
    const variety = clamp01(
      (uniqueYears / Math.max(1, lineup.length)) * 0.45 +
      (uniqueCategories / 2) * 0.35 +
      clamp01(yearSpread / 30) * 0.2,
    ) * 100;

    const completionMultiplier = lineup.length / 3;
    const blended = ((avgFit * 0.6) + (avgHistorical * 0.25) + (variety * 0.15)) * (0.65 + (completionMultiplier * 0.35));

    return {
      score: Math.round(blended),
      fit: Math.round(avgFit),
      historical: Math.round(avgHistorical),
      variety: Math.round(variety),
    };
  }, [lineup, recommendationLookup, rows, selectedTheater, categoryFilter]);

  const lineupCount = lineup.length;
  const primaryActionLabel = lineupCount === 0
    ? "Create campaign"
    : lineupCount < 3
      ? "Add to campaign"
      : "Replace current lineup movie";

  const lineupPreviewText = useMemo(() => {
    if (lineup.length === 0) return "";
    const titles = lineup.map((movie) => movie.title);
    if (titles.length === 1) return titles[0];
    if (titles.length === 2) return `${titles[0]} + ${titles[1]}`;
    return `${titles[0]} + ${titles[1]} +1`;
  }, [lineup]);

  function addOrQueueMovieForLineup(row: CineviewMovieRow) {
    const lineupMovie = rowToLineupMovie(row);
    if (lineup.some((movie) => movie.tmdbId === lineupMovie.tmdbId)) {
      setLineupNotice(`\"${lineupMovie.title}\" is already in your lineup.`);
      return;
    }

    if (lineup.length < 3) {
      setLineup((prev) => [...prev, lineupMovie]);
      setLineupNotice(`Added \"${lineupMovie.title}\" to Slot #${lineup.length + 1}.`);
      return;
    }

    setPendingReplaceMovie(lineupMovie);
    setLineupModalOpen(true);
    setLineupNotice(`Choose a slot to replace with \"${lineupMovie.title}\".`);
  }

  function replaceLineupSlot(slotIndex: number) {
    if (!pendingReplaceMovie) return;
    setLineup((prev) => {
      const deduped = prev.filter((movie, index) => index === slotIndex || movie.tmdbId !== pendingReplaceMovie.tmdbId);
      const next = [...deduped];
      next[slotIndex] = pendingReplaceMovie;
      return next.slice(0, 3);
    });
    setLineupNotice(`Replaced Slot #${slotIndex + 1} with \"${pendingReplaceMovie.title}\".`);
    setPendingReplaceMovie(null);
  }

  function buildCreateCampaignHref(): string {
    const params = new URLSearchParams();
    lineup.forEach((movie, index) => {
      params.set(`movie${index + 1}`, movie.title);
    });
    if (selectedTheater?.theater_city_state) {
      params.set("market", selectedTheater.theater_city_state);
    }
    const query = params.toString();
    return query ? `/create?${query}` : "/create";
  }

  const summary = useMemo(() => {
    const total = activeRows.length;
    const firstRun = activeRows.filter((row) => row.category === "first_run").length;
    const repertory = activeRows.filter((row) => row.category === "repertory").length;
    const surging = activeRows.filter((row) => row.trajectory.includes("Surging")).length;
    const avgAudience = total
      ? activeRows.reduce((sum, row) => sum + row.voteAverage, 0) / total
      : 0;
    return { total, firstRun, repertory, surging, avgAudience };
  }, [activeRows]);

  const localContextLine = useMemo(() => {
    if (!selectedTheater) {
      return "Local context: No active theater selected yet, so fit uses global signals only.";
    }
    const place = selectedTheater.theater_city_state || "Unknown market";
    const hasHistory = Number(selectedTheater.unique_movies || 0) > 0;
    return `Local context: ${getTheaterDisplayName(selectedTheater)} (${place}) using trade-area profile${hasHistory ? " + uploaded / historical screening history" : " with limited historical uploads so far"}; ${recommendationCount} comparable titles loaded.`;
  }, [selectedTheater, recommendationCount]);

  return (
    <section className="rounded-3xl border border-line bg-paper p-4 text-ink shadow-sm sm:p-6 lg:p-7">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-5">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-ink-faint">Movie Search</p>
          <h2 className="mt-1 text-2xl font-semibold tracking-tight text-ink">Movie Search</h2>
          <p className="mt-2 max-w-3xl text-sm text-ink-soft">
            Search across the full movie catalog, then run Theater Fit scoring for the active theater on demand.
            Supports first-run, repertory, and anniversary exploration without clutter.
          </p>
        </div>
        <div className="rounded-xl border border-line bg-cream px-3 py-2 text-xs text-ink-soft">
          Live TMDB catalog search + theater-scoped fit scoring
        </div>
      </div>

      <div className="mt-5 flex flex-wrap gap-2">
        {([
          ["last_30", "Last 30 days"],
          ["last_12m", "Last 12 months"],
          ["all_time", "All time"],
        ] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            onClick={() => setWindowFilter(value)}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
              windowFilter === value
                ? "bg-violet-400 text-slate-950"
                : "border border-line bg-cream text-ink-soft hover:text-ink"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="mt-4 grid grid-cols-1 gap-6 lg:grid-cols-[260px_1fr]">
        <aside className="rounded-2xl border border-line bg-cream p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-ink-faint">Overview</p>
          <dl className="mt-3 space-y-2.5 text-sm">
            <div className="flex items-center justify-between">
              <dt className="text-ink-soft">Titles tracked</dt>
              <dd className="font-semibold text-ink">{formatCompactNumber(summary.total)}</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-ink-soft">First-run specialty</dt>
              <dd className="font-semibold text-ink">{formatCompactNumber(summary.firstRun)}</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-ink-soft">Repertory/anniversary</dt>
              <dd className="font-semibold text-ink">{formatCompactNumber(summary.repertory)}</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-ink-soft">Surging runs</dt>
              <dd className="font-semibold text-emerald">{formatCompactNumber(summary.surging)}</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-ink-soft">Avg audience score</dt>
              <dd className="font-semibold text-ink">{summary.avgAudience ? `${summary.avgAudience.toFixed(1)}/10` : "—"}</dd>
            </div>
          </dl>

          <div className="mt-5 border-t border-line pt-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-ink-faint">Mode</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {([
                ["all", "All movies"],
                ["first_run", "First-run specialty"],
                ["repertory", "Repertory/anniversary"],
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setCategoryFilter(value)}
                  className={`rounded-md px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                    categoryFilter === value
                      ? "bg-violet-400 text-slate-950"
                      : "border border-line bg-paper text-ink-soft hover:text-ink"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </aside>

        <div className="min-w-0 rounded-2xl border border-line bg-cream p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Search movie title (any title in catalog)"
              className="min-w-[220px] flex-1 rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink outline-none placeholder:text-ink-faint focus:border-violet-400"
            />
            <select
              value={sortKey}
              onChange={(event) => setSortKey(event.target.value as CineviewSortKey)}
              className="rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink outline-none focus:border-violet-400"
            >
              <option value="global_pulse">Sort: Global pulse</option>
              <option value="audience">Sort: Audience score</option>
              <option value="votes">Sort: Vote count</option>
              <option value="newest">Sort: Newest release</option>
            </select>
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                setSearchResults([]);
                setSearchError("");
              }}
              className="rounded-lg bg-slate-950 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800"
            >
              Clear search
            </button>
          </div>

          {searchingCatalog ? <p className="mb-3 text-xs text-ink-soft">Searching full catalog…</p> : null}
          {searchError ? <p className="mb-3 text-xs text-red-600">{searchError}</p> : null}

          {loading && <p className="py-8 text-center text-sm text-ink-soft">Loading Movie Search results…</p>}
          {!loading && error && <p className="py-8 text-center text-sm text-red-600">{error}</p>}

          {!loading && !error && (
            <div className="space-y-4">
              {focusedRow && (
                <section className="rounded-xl border border-line bg-paper p-4">
                  <p className="text-xs font-semibold uppercase tracking-wide text-ink-faint">{searchTerm ? "Selected fit" : "Top selected fit"}</p>
                  <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-3">
                      <div className="h-[120px] w-[80px] shrink-0 overflow-hidden rounded-lg border border-slate-700/70 bg-slate-900">
                        {buildMoviePosterUrl(focusedRow.posterPath) ? (
                          <img
                            src={buildMoviePosterUrl(focusedRow.posterPath) || ""}
                            alt={`${focusedRow.title} poster`}
                            className="h-full w-full object-cover"
                            loading="lazy"
                          />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center px-2 text-center text-[10px] font-medium text-slate-300">
                            No poster
                          </div>
                        )}
                      </div>
                      <div className="min-w-0">
                        <h3 className="font-display text-xl font-semibold text-ink">{focusedRow.title}</h3>
                        <p className="text-xs text-ink-soft">{formatReleaseDate(focusedRow.releaseDate)} • {focusedRow.trajectory}</p>
                        <p className="mt-1 text-[11px] text-ink-faint">
                          IDs: TMDB {focusedRow.tmdbId}{focusedRow.imdbId ? ` • IMDb ${focusedRow.imdbId}` : ""}
                        </p>
                        <p className="mt-2 max-w-2xl text-xs text-ink-faint">
                          {localContextLine}
                        </p>
                      </div>
                    </div>
                    <div className="rounded-lg border border-violet-300/40 bg-violet-400/10 px-3 py-1.5 text-sm font-semibold text-violet-300">
                      MovieSearchScore: {(focusedRow.scoring.movieSearchScore * 100).toFixed(1)}
                    </div>
                  </div>
                  <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {([
                      { label: "movieFactorsScore", points: focusedRow.scoring.movieFactorsScore, available: true },
                      { label: "cityReelVotesSignal", points: focusedRow.scoring.cityReelVotesSignal, available: focusedRow.scoring.cityReelVotesSignalAvailable },
                      { label: "hometownAffinity", points: focusedRow.scoring.hometownAffinity, available: focusedRow.scoring.cityReelVotesSignalAvailable },
                      { label: "castRepresentationAffinity", points: focusedRow.scoring.castRepresentationAffinity, available: focusedRow.scoring.cityReelVotesSignalAvailable },
                      { label: "thematicAffinity", points: focusedRow.scoring.thematicAffinity, available: focusedRow.scoring.cityReelVotesSignalAvailable },
                      { label: "receptionScore", points: focusedRow.scoring.receptionScore, available: true },
                      { label: "popularityScore", points: focusedRow.scoring.popularityScore, available: true },
                      { label: "theaterFitScore", points: focusedRow.scoring.theaterFitScore, available: focusedRow.scoring.theaterFitAvailable },
                      { label: "timelinessScore", points: focusedRow.scoring.timelinessScore, available: true },
                      { label: "reelVotesShare", points: focusedRow.scoring.reelVotesShare, available: focusedRow.scoring.reelVotesShareAvailable },
                      { label: "dampenedSimilarity", points: focusedRow.scoring.dampenedSimilarity, available: focusedRow.scoring.dampenedSimilarityAvailable },
                    ] as const).map(({ label, points, available }) => (
                      <div key={label} className="rounded-lg border border-line bg-cream px-3 py-2">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-ink-soft">{label}</span>
                          <span className={available ? "font-semibold text-ink" : "font-semibold text-ink-faint"}>
                            {available ? (points * 100).toFixed(1) : "N/A"}
                          </span>
                        </div>
                        {available ? (
                          <div className="mt-1 h-1.5 rounded-full bg-line">
                            <div className="h-full rounded-full bg-violet-400" style={{ width: `${Math.min(100, points * 100)}%` }} />
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                  <div className="mt-3 rounded-lg border border-line bg-cream px-3 py-2 text-[11px] text-ink-faint">
                    <p>
                      Enrichment source: {focusedRow.scoring.llmEnrichmentUsed ? focusedRow.scoring.llmEnrichmentSource : "deterministic-fallback"}
                    </p>
                    <p className="mt-1">{focusedRow.scoring.llmRationale}</p>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => addOrQueueMovieForLineup(focusedRow)}
                      className="rounded-full bg-violet-400 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-violet-300"
                    >
                      {primaryActionLabel}
                    </button>
                    <button
                      type="button"
                      onClick={() => setFocusedMovieId(focusedRow.tmdbId)}
                      className="rounded-full bg-slate-950 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800"
                    >
                      Keep as shortlist pick
                    </button>
                  </div>
                  {lineupNotice ? <p className="mt-2 text-xs text-ink-soft">{lineupNotice}</p> : null}
                </section>
              )}

              <section className="rounded-xl border border-line bg-paper p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-display text-lg font-semibold text-ink">
                    {searchTerm ? "Search results" : "Best calculated movies for this theater"}
                  </h3>
                  <p className="text-xs text-ink-soft">{scoredActiveRows.length} movies</p>
                </div>

                {scoredActiveRows.length === 0 ? (
                  <p className="mt-3 text-sm text-ink-soft">No movies matched this search and filter combination.</p>
                ) : (
                  <ul className="mt-3 space-y-2">
                    {scoredActiveRows.slice(0, 12).map((row) => {
                      const cachedScore = getCachedScore(row);
                      const isFocused = focusedRow?.tmdbId === row.tmdbId;
                      return (
                        <li key={row.tmdbId}>
                          <button
                            type="button"
                            onClick={() => setFocusedMovieId(row.tmdbId)}
                            className={`flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                              isFocused
                                ? "border-violet-300/60 bg-violet-400/10"
                                : "border-line bg-cream hover:border-violet-300/40"
                            }`}
                          >
                          <div className="flex min-w-0 items-center gap-2">
                            <div className="h-[54px] w-[36px] shrink-0 overflow-hidden rounded-md border border-slate-700/70 bg-slate-900">
                              {buildMoviePosterUrl(row.posterPath) ? (
                                <img
                                  src={buildMoviePosterUrl(row.posterPath) || ""}
                                  alt={`${row.title} poster`}
                                  className="h-full w-full object-cover"
                                  loading="lazy"
                                />
                              ) : null}
                            </div>
                            <div className="min-w-0">
                              <p className="truncate text-sm font-semibold text-ink">{row.title}</p>
                              <p className="truncate text-xs text-ink-soft">{formatReleaseDate(row.releaseDate)} • {row.category === "repertory" ? "Repertory" : "First-run"}</p>
                            </div>
                          </div>
                          <div className="shrink-0 text-right">
                            <div className="rounded-md border border-violet-300/40 bg-violet-400/10 px-2 py-1 text-xs font-semibold text-violet-300">
                              {cachedScore !== null ? `${cachedScore.toFixed(1)}` : "Scoring"}
                            </div>
                            <p className="mt-1 text-[10px] text-ink-faint">
                              City {row.scoring.cityReelVotesSignalAvailable ? Math.round(row.scoring.cityReelVotesSignal * 100) : "N/A"} • Share {row.scoring.reelVotesShareAvailable ? Math.round(row.scoring.reelVotesShare * 100) : "N/A"}
                            </p>
                          </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </div>
          )}
        </div>
      </div>

      {lineupModalOpen ? (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/55 px-4 py-8" role="dialog" aria-modal="true" aria-label="Campaign Lineup">
          <div className="w-full max-w-2xl rounded-2xl border border-line bg-paper p-5 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Lineup</p>
                <h3 className="font-display text-2xl font-semibold text-ink">Campaign Lineup · {lineupCount}/3</h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setLineupModalOpen(false);
                  setPendingReplaceMovie(null);
                }}
                className="rounded-full bg-slate-950 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-slate-800"
              >
                Close
              </button>
            </div>

            {pendingReplaceMovie ? (
              <p className="mt-3 rounded-lg border border-violet-300/40 bg-violet-400/10 px-3 py-2 text-xs text-violet-300">
                Replace mode: choose Slot #1, #2, or #3 for "{pendingReplaceMovie.title}".
              </p>
            ) : null}

            <div className="mt-4 space-y-2">
              {[0, 1, 2].map((slotIndex) => {
                const movie = lineup[slotIndex] || null;
                return (
                  <div key={`slot-${slotIndex + 1}`} className="rounded-xl border border-line bg-cream p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-semibold uppercase tracking-wide text-ink-faint">Slot #{slotIndex + 1}</p>
                      {movie ? (
                        <span className="rounded-md border border-violet-300/40 bg-violet-400/10 px-2 py-1 text-[11px] font-semibold text-violet-300">
                          {getFitScoreForLineupMovie(movie)}/100
                        </span>
                      ) : null}
                    </div>

                    {movie ? (
                      <>
                        <p className="mt-1 text-sm font-semibold text-ink">{movie.title}</p>
                        <p className="text-xs text-ink-soft">{formatReleaseDate(movie.releaseDate)} • {movie.category === "repertory" ? "Repertory" : "First-run"}</p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={slotIndex === 0}
                            onClick={() => setLineup((prev) => moveLineupItem(prev, slotIndex, -1))}
                            className="rounded-full bg-slate-950 px-3 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-slate-800 disabled:opacity-40"
                          >
                            Move up
                          </button>
                          <button
                            type="button"
                            disabled={slotIndex >= lineup.length - 1}
                            onClick={() => setLineup((prev) => moveLineupItem(prev, slotIndex, 1))}
                            className="rounded-full bg-slate-950 px-3 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-slate-800 disabled:opacity-40"
                          >
                            Move down
                          </button>
                          <button
                            type="button"
                            onClick={() => setLineup((prev) => prev.filter((_, index) => index !== slotIndex))}
                            className="rounded-full border border-line bg-paper px-3 py-1.5 text-[11px] font-semibold text-ink transition-colors hover:border-ink/30"
                          >
                            Remove
                          </button>
                          {pendingReplaceMovie ? (
                            <button
                              type="button"
                              onClick={() => replaceLineupSlot(slotIndex)}
                              className="rounded-full bg-violet-400 px-3 py-1.5 text-[11px] font-semibold text-slate-950 transition-colors hover:bg-violet-300"
                            >
                              Replace this slot
                            </button>
                          ) : null}
                        </div>
                      </>
                    ) : (
                      <p className="mt-1 text-xs text-ink-soft">Empty slot. Add a movie from the selected fit panel.</p>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="mt-4 rounded-xl border border-line bg-cream p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-semibold text-ink">Projected Campaign Score</p>
                <span className="rounded-md border border-violet-300/40 bg-violet-400/10 px-2 py-1 text-xs font-semibold text-violet-300">
                  {projectedCampaignScore.score}/100
                </span>
              </div>
              <p className="mt-1 text-xs text-ink-soft">
                Fit {projectedCampaignScore.fit} • Historical {projectedCampaignScore.historical} • Slate balance {projectedCampaignScore.variety}
              </p>
              <p className="mt-1 text-[11px] text-ink-faint">
                Estimate only: final performance depends on rights clearance, date selection, and turnout.
              </p>
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  setLineup([]);
                  setPendingReplaceMovie(null);
                  setLineupNotice("Lineup cleared.");
                  setLineupModalOpen(false);
                }}
                className="rounded-full bg-slate-950 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800"
              >
                Clear lineup
              </button>
              {lineup.length === 3 ? (
                <a
                  href={buildCreateCampaignHref()}
                  className="rounded-full bg-violet-400 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-violet-300"
                >
                  Start campaign
                </a>
              ) : (
                <p className="text-xs text-ink-soft">Fill all 3 slots to start campaign handoff.</p>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {lineupCount > 0 ? (
        <div className="fixed bottom-6 right-6 z-[65]">
          <div className="flex items-center gap-2 rounded-full border border-violet-300/40 bg-violet-400 px-3 py-2 text-slate-950 shadow-xl shadow-black/30">
            <button
              type="button"
              onClick={() => setLineupModalOpen(true)}
              className="rounded-full bg-transparent px-2 py-1 text-left transition-opacity hover:opacity-85"
            >
              <p className="text-[11px] font-semibold uppercase tracking-wide">Campaign Lineup · {lineupCount}/3</p>
              <p className="max-w-[200px] truncate text-xs font-medium">{lineupPreviewText}</p>
            </button>

            {lineupCount === 3 ? (
              <a
                href={buildCreateCampaignHref()}
                className="rounded-full bg-slate-950 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-slate-800"
              >
                Start campaign
              </a>
            ) : (
              <button
                type="button"
                onClick={() => setLineup([])}
                className="rounded-full bg-slate-950 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-slate-800"
              >
                Clear
              </button>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function SeededVenueRecommendationsPanel() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [rows, setRows] = useState<VenueRecommendationsPayload[]>([]);

  useEffect(() => {
    let cancelled = false;
    const theaterIds = ["orinda-theatre", "new-parkway"];

    setLoading(true);
    setError("");

    Promise.all(theaterIds.map(async (theaterId) => {
      const response: any = await getVenueRecommendations({ theater_id: theaterId });
      const data = response?.data || {};
      return {
        theater_id: String(data.theater_id || theaterId),
        theater_name: String(data.theater_name || theaterId),
        mode: data.mode ? String(data.mode) : null,
        first_run_picks: Array.isArray(data.first_run_picks) ? data.first_run_picks : [],
        repertory_picks: Array.isArray(data.repertory_picks) ? data.repertory_picks : [],
      } as VenueRecommendationsPayload;
    }))
      .then((nextRows) => {
        if (cancelled) return;
        setRows(nextRows);
      })
      .catch((err: any) => {
        console.error("getVenueRecommendations failed:", err);
        if (!cancelled) setError(err?.message || "Could not load Firestore venue recommendations.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <section className="mt-6 rounded-2xl border border-line bg-paper p-5 sm:p-6">
      <h2 className="font-display text-lg font-semibold text-ink">Firestore Venue Recommendations</h2>
      <p className="mt-1 text-xs text-ink-soft">Reads live from venue_recommendations for orinda-theatre and new-parkway.</p>

      {loading && (
        <p className="mt-4 text-sm text-ink-soft">Loading Firestore recommendation snapshots…</p>
      )}

      {!loading && error && (
        <p className="mt-4 text-sm text-red-600">{error}</p>
      )}

      {!loading && !error && (
        <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
          {rows.map((row) => (
            <article key={row.theater_id} className="rounded-xl border border-line-soft bg-cream p-4">
              <h3 className="font-display text-base font-semibold text-ink">{row.theater_name}</h3>
              <p className="mt-1 text-xs uppercase tracking-wide text-ink-faint">Mode: {row.mode || "not generated"}</p>

              <div className="mt-3 grid grid-cols-1 gap-3">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-ink-faint">First-run picks</p>
                  {row.first_run_picks.length ? (
                    <ul className="mt-2 space-y-1 text-sm text-ink-soft">
                      {row.first_run_picks.slice(0, 5).map((film) => (
                        <li key={`${row.theater_id}-fr-${film.tmdb_id}`}>{film.title} ({film.score})</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-1 text-sm text-ink-soft">No first-run picks yet.</p>
                  )}
                </div>

                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-ink-faint">Repertory picks</p>
                  {row.repertory_picks.length ? (
                    <ul className="mt-2 space-y-1 text-sm text-ink-soft">
                      {row.repertory_picks.slice(0, 5).map((film) => (
                        <li key={`${row.theater_id}-rep-${film.tmdb_id}`}>{film.title} ({film.score})</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-1 text-sm text-ink-soft">No repertory picks yet.</p>
                  )}
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function InsightsPanel({ theaterKey }: { theaterKey: string }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [insights, setInsights] = useState<InsightsResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    setInsights(null);

    reelSuccessGetTheaterInsights({ theaterKey })
      .then((response: any) => {
        if (cancelled) return;
        setInsights(response?.data || null);
      })
      .catch((err: any) => {
        console.error("reelSuccessGetTheaterInsights failed:", err);
        if (!cancelled) setError(err?.message || "Could not load insights for this theater.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [theaterKey]);

  if (loading) {
    return (
      <div className="rounded-2xl border border-line bg-paper p-8 text-center text-sm text-ink-soft">
        Loading insights…
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-2xl border border-line bg-paper p-8 text-center">
        <p className="text-sm text-red-600">{error}</p>
      </div>
    );
  }

  if (!insights) {
    return (
      <div className="rounded-2xl border border-line bg-paper p-8 text-center text-sm text-ink-soft">
        No insights available.
      </div>
    );
  }

  const noData =
    (!insights.similar_theaters || insights.similar_theaters.length === 0) &&
    (!insights.recommendations || insights.recommendations.length === 0);

  return (
    <div className="flex flex-col gap-6">
      {insights.profile && <ProfileCard profile={insights.profile} />}

      {noData ? (
        <div className="rounded-2xl border border-dashed border-line bg-paper p-8 text-center text-sm text-ink-soft">
          Not enough data for this theater yet.
        </div>
      ) : (
        <>
          <SimilarTheatersCard theaters={insights.similar_theaters || []} />
          <RecommendationsCard recommendations={insights.recommendations || []} />
        </>
      )}
    </div>
  );
}

function ProfileCard({ profile }: { profile: TheaterSummary }) {
  const stats: Array<{ label: string; value: string }> = [
    { label: "Population", value: formatNumber(profile.population) },
    { label: "Median household income", value: formatCurrency(profile.median_household_income) },
    { label: "Median age", value: profile.median_age != null ? String(profile.median_age) : "—" },
    { label: "Total screens", value: formatNumber(profile.total_screens) },
    { label: "Unique movies programmed", value: formatNumber(profile.unique_movies) },
    { label: "Non-Friday-opening rate", value: formatPercent(profile.non_friday_rate) },
  ];

  return (
    <section className="rounded-2xl border border-line bg-paper p-5 sm:p-6">
      <h2 className="font-display text-lg font-semibold text-ink">{profile.theater_name}</h2>
      {profile.theater_city_state && <p className="mt-1 text-xs text-ink-soft">{profile.theater_city_state}</p>}
      <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-3">
        {stats.map((stat) => (
          <div key={stat.label}>
            <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">{stat.label}</p>
            <p className="mt-1 font-display text-lg font-semibold text-ink">{stat.value}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function SimilarTheatersCard({ theaters }: { theaters: SimilarTheater[] }) {
  if (!theaters.length) {
    return (
      <section className="rounded-2xl border border-line bg-paper p-5 sm:p-6">
        <h2 className="font-display text-lg font-semibold text-ink">Most Similar Theaters</h2>
        <p className="mt-3 text-sm text-ink-soft">No similar theaters found.</p>
      </section>
    );
  }

  return (
    <section className="rounded-2xl border border-line bg-paper p-5 sm:p-6">
      <h2 className="font-display text-lg font-semibold text-ink">Most Similar Theaters</h2>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[420px] border-collapse text-sm">
          <thead>
            <tr className="border-b border-line text-left text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
              <th className="pb-2 pr-3">Theater</th>
              <th className="pb-2 pr-3">City / State</th>
              <th className="pb-2">Similarity</th>
            </tr>
          </thead>
          <tbody>
            {theaters.map((t) => {
              const pct = Math.max(0, Math.min(100, t.score <= 1 ? t.score * 100 : t.score));
              return (
                <tr key={t.theater_key} className="border-b border-line-soft last:border-b-0">
                  <td className="py-2.5 pr-3 font-medium text-ink">{t.theater_name}</td>
                  <td className="py-2.5 pr-3 text-ink-soft">{t.theater_city_state || "—"}</td>
                  <td className="py-2.5">
                    <div className="flex items-center gap-2">
                      <div className="h-1.5 w-20 overflow-hidden rounded-full bg-cream-soft">
                        <div className="h-full rounded-full bg-marquee" style={{ width: `${pct}%` }} />
                      </div>
                      <span className="whitespace-nowrap text-xs text-ink-soft">{formatPercent(t.score)}</span>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function RecommendationsCard({ recommendations }: { recommendations: Recommendation[] }) {
  const [metadata, setMetadata] = useState<Record<string, MovieMetadata>>({});

  useEffect(() => {
    const missing = recommendations.filter((r) => !metadata[movieKey(r.movie_title)]);
    if (!missing.length) return;
    let cancelled = false;
    missing.forEach((r) => {
      getMovieMetadataByTitle(r.movie_title).then((data) => {
        if (cancelled) return;
        setMetadata((prev) => (prev[movieKey(r.movie_title)] ? prev : { ...prev, [movieKey(r.movie_title)]: data }));
      });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recommendations]);

  const sorted = useMemo(
    () => [...recommendations].sort((a, b) => (b.recommendation_score || 0) - (a.recommendation_score || 0)),
    [recommendations],
  );

  if (!sorted.length) {
    return (
      <section className="rounded-2xl border border-line bg-paper p-5 sm:p-6">
        <h2 className="font-display text-lg font-semibold text-ink">Recommended Movies</h2>
        <p className="mt-3 text-sm text-ink-soft">No recommendations found.</p>
      </section>
    );
  }

  return (
    <section className="rounded-2xl border border-line bg-paper p-5 sm:p-6">
      <h2 className="font-display text-lg font-semibold text-ink">Recommended Movies</h2>
      <p className="mt-1 text-xs text-ink-soft">Ranked by the existing discovery score, based on historical movie presence at similar theaters, not measured ticket sales.</p>
      <div className="mt-4 flex flex-col gap-3">
        {sorted.map((rec, index) => {
          const key = movieKey(rec.movie_title);
          const poster = metadata[key]?.poster || null;
          return (
            <div key={rec.movie_title} className="flex items-center gap-3 rounded-xl border border-line bg-cream p-3">
              <span className="w-5 shrink-0 text-center text-xs font-semibold text-ink-faint">{index + 1}</span>
              {poster ? (
                <img src={poster} alt="" className="h-20 w-14 shrink-0 rounded-md object-cover" />
              ) : (
                <div className="h-20 w-14 shrink-0 rounded-md bg-cream-soft" />
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-ink">{rec.movie_title}</p>
                <p className="mt-1 text-xs text-ink-soft">
                  Score {rec.recommendation_score?.toFixed ? rec.recommendation_score.toFixed(2) : rec.recommendation_score}
                  {" · "}
                  {rec.support_theater_count} similar theater{rec.support_theater_count === 1 ? "" : "s"} showed this
                </p>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// --- Tab 2: Upload and Manage Grosses -----------------------------------------

function GrossesTab({
  claims,
  isSuperAdmin,
  userEmail,
  selection,
}: {
  claims: Claims;
  isSuperAdmin: boolean;
  userEmail: string;
  selection: {
    selected: TheaterSummary | null;
    setSelected: (t: TheaterSummary | null) => void;
    loadingMine: boolean;
    myTheaterError: string;
    loadMyTheater: () => void;
  };
}) {
  const { selected } = selection;

  // theaterId (Firestore doc id under `theaters/`) is what the grossUploads
  // subcollection is keyed by. For a theater_user it comes straight from
  // their claims; for an admin browsing another theater we fall back to the
  // theater_key (the two are usually the same identifier in this dataset,
  // but claims.theaterId is authoritative for the signed-in user's own
  // theater).
  const theaterId = useMemo(() => {
    if (!selected) return null;
    if (!isSuperAdmin && claims.theaterId) return claims.theaterId;
    return selected.theater_key;
  }, [selected, isSuperAdmin, claims.theaterId]);

  return (
    <div className="min-w-0 flex flex-col gap-6">
      {selected && theaterId ? (
        <>
          <UploadForm theaterKey={selected.theater_key} userEmail={userEmail} />
          <UploadsTable theaterId={theaterId} theaterKey={selected.theater_key} />
        </>
      ) : (
        <div className="rounded-2xl border border-dashed border-line bg-paper p-8 text-center text-sm text-ink-soft">
          Select a theater to manage gross uploads.
        </div>
      )}
    </div>
  );
}

const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024;

function UploadForm({ theaterKey, userEmail }: { theaterKey: string; userEmail: string }) {
  const [businessDate, setBusinessDate] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [uploadStates, setUploadStates] = useState<FileUploadState[]>([]);
  const [uploading, setUploading] = useState(false);
  const [formError, setFormError] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    setFormError("");
    const picked = Array.from(event.target.files || []);
    const invalid: string[] = [];
    const valid: File[] = [];

    picked.forEach((file) => {
      const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
      if (!isPdf) {
        invalid.push(`${file.name} (not a PDF)`);
        return;
      }
      if (file.size > MAX_FILE_SIZE_BYTES) {
        invalid.push(`${file.name} (over 15MB)`);
        return;
      }
      valid.push(file);
    });

    if (invalid.length) {
      setFormError(`Skipped: ${invalid.join(", ")}`);
    }
    setFiles(valid);
  }

  async function handleSubmit() {
    if (!businessDate) {
      setFormError("Choose a business date.");
      return;
    }
    if (files.length === 0) {
      setFormError("Choose at least one PDF file.");
      return;
    }

    setFormError("");
    setUploading(true);
    const initialStates: FileUploadState[] = files.map((f, i) => ({
      key: `${f.name}-${i}-${f.size}`,
      name: f.name,
      status: "pending",
      progress: 0,
    }));
    setUploadStates(initialStates);

    // Independent per-file upload — one file's failure doesn't stop the rest.
    await Promise.all(
      files.map(async (file, index) => {
        const key = initialStates[index].key;
        const updateState = (patch: Partial<FileUploadState>) => {
          setUploadStates((prev) => prev.map((s) => (s.key === key ? { ...s, ...patch } : s)));
        };

        try {
          updateState({ status: "uploading", progress: 0 });
          const sessionResponse: any = await reelSuccessCreateGrossUploadSession({
            theaterKey,
            businessDate,
            fileName: file.name,
            contentType: file.type || "application/pdf",
            size: file.size,
          });
          const storagePath = sessionResponse?.data?.storagePath;
          if (!storagePath) throw new Error("Upload session failed.");

          const uploadRef = storageRef(storage, storagePath);
          const task = uploadBytesResumable(uploadRef, file, {
            contentType: "application/pdf",
            customMetadata: { theaterKey, businessDate },
          });

          await new Promise<void>((resolve, reject) => {
            task.on(
              "state_changed",
              (snapshot) => {
                const pct = Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100);
                updateState({ progress: pct });
              },
              (error) => reject(error),
              () => resolve(),
            );
          });

          updateState({ status: "finalizing", progress: 100 });
          await reelSuccessFinalizeGrossUpload({ theaterKey, businessDate, fileName: file.name, storagePath });
          updateState({ status: "done" });
        } catch (error: any) {
          console.error(`Upload failed for ${file.name}:`, error);
          updateState({ status: "error", error: error?.message || "Upload failed." });
        }
      }),
    );

    setUploading(false);
    setFiles([]);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  return (
    <section className="rounded-2xl border border-line bg-paper p-5 sm:p-6">
      <h2 className="font-display text-lg font-semibold text-ink">Upload Grosses</h2>
      <p className="mt-1 text-xs text-ink-soft">Uploading as {userEmail}</p>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div>
          <label className="text-xs font-semibold text-ink-soft" htmlFor="rs-business-date">
            Business date
          </label>
          <input
            id="rs-business-date"
            type="date"
            value={businessDate}
            onChange={(event) => setBusinessDate(event.target.value)}
            className="mt-1 w-full rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none transition-colors focus:border-marquee"
          />
        </div>
        <div>
          <label className="text-xs font-semibold text-ink-soft" htmlFor="rs-pdf-files">
            PDF files (max 15MB each)
          </label>
          <input
            id="rs-pdf-files"
            ref={fileInputRef}
            type="file"
            accept="application/pdf"
            multiple
            onChange={handleFileChange}
            className="mt-1 w-full rounded-xl border border-line bg-paper px-3 py-2.5 text-sm text-ink outline-none transition-colors file:mr-3 file:rounded-full file:border-0 file:bg-marquee-soft file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-marquee focus:border-marquee"
          />
        </div>
      </div>

      {formError && <p className="mt-3 text-xs text-red-600">{formError}</p>}

      {files.length > 0 && (
        <p className="mt-2 text-xs text-ink-soft">
          {files.length} file{files.length === 1 ? "" : "s"} ready to upload.
        </p>
      )}

      <button
        type="button"
        onClick={handleSubmit}
        disabled={uploading}
        className="mt-4 rounded-full bg-violet-400 px-6 py-3 text-sm font-semibold text-slate-950 transition-transform hover:-translate-y-0.5 hover:bg-violet-300 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {uploading ? "Uploading…" : "Upload"}
      </button>

      {uploadStates.length > 0 && (
        <div className="mt-5 flex flex-col gap-2">
          {uploadStates.map((state) => (
            <div key={state.key} className="rounded-xl border border-line bg-cream p-3">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="truncate font-medium text-ink">{state.name}</span>
                <span
                  className={`shrink-0 font-semibold ${
                    state.status === "error"
                      ? "text-red-600"
                      : state.status === "done"
                        ? "text-emerald"
                        : "text-ink-soft"
                  }`}
                >
                  {state.status === "done"
                    ? "Done"
                    : state.status === "error"
                      ? "Failed"
                      : state.status === "finalizing"
                        ? "Finalizing…"
                        : `${state.progress}%`}
                </span>
              </div>
              {state.status !== "error" && (
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-cream-soft">
                  <div
                    className={`h-full rounded-full ${state.status === "done" ? "bg-emerald" : "bg-marquee"}`}
                    style={{ width: `${state.status === "done" ? 100 : state.progress}%` }}
                  />
                </div>
              )}
              {state.error && <p className="mt-1.5 text-[11px] text-red-600">{state.error}</p>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function UploadsTable({ theaterId, theaterKey }: { theaterId: string; theaterKey: string }) {
  const [rows, setRows] = useState<GrossUploadRow[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});

  useEffect(() => {
    setRows(null);
    setLoadError("");
    const uploadsRef = collection(db, "theaters", theaterId, "grossUploads");
    const uploadsQuery = fsQuery(uploadsRef, orderBy("businessDate", "desc"));
    const unsubscribe = onSnapshot(
      uploadsQuery,
      (snapshot) => {
        const next: GrossUploadRow[] = snapshot.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
        setRows(next);
      },
      (error) => {
        console.error("grossUploads subscription failed:", error);
        setLoadError(error?.message || "Could not load uploads.");
        setRows([]);
      },
    );
    return () => unsubscribe();
  }, [theaterId]);

  async function handleOpen(row: GrossUploadRow) {
    if (!row.storagePath) return;
    setOpeningId(row.id);
    setRowError((prev) => ({ ...prev, [row.id]: "" }));
    try {
      const url = await getDownloadURL(storageRef(storage, row.storagePath));
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (error: any) {
      console.error("Could not resolve download URL:", error);
      setRowError((prev) => ({ ...prev, [row.id]: "Could not open file." }));
    } finally {
      setOpeningId(null);
    }
  }

  async function handleDelete(row: GrossUploadRow) {
    if (!window.confirm(`Delete the upload for ${row.businessDate || "this date"} (${row.fileName || "file"})? This cannot be undone.`)) {
      return;
    }
    setDeletingId(row.id);
    setRowError((prev) => ({ ...prev, [row.id]: "" }));
    try {
      await reelSuccessDeleteGrossUpload({ theaterKey, uploadId: row.id });
    } catch (error: any) {
      console.error("reelSuccessDeleteGrossUpload failed:", error);
      setRowError((prev) => ({ ...prev, [row.id]: error?.message || "Could not delete upload." }));
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <section className="rounded-2xl border border-line bg-paper p-5 sm:p-6">
      <h2 className="font-display text-lg font-semibold text-ink">Past Uploads</h2>

      {loadError && <p className="mt-3 text-sm text-red-600">{loadError}</p>}

      {rows === null && !loadError && <p className="mt-3 text-sm text-ink-soft">Loading uploads…</p>}

      {rows && rows.length === 0 && <p className="mt-3 text-sm text-ink-soft">No uploads yet.</p>}

      {rows && rows.length > 0 && (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-sm">
            <thead>
              <tr className="border-b border-line text-left text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                <th className="pb-2 pr-3">Business date</th>
                <th className="pb-2 pr-3">File</th>
                <th className="pb-2 pr-3">Uploaded</th>
                <th className="pb-2 pr-3">By</th>
                <th className="pb-2 pr-3">Status</th>
                <th className="pb-2">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const uploadedAt = row.uploadedAt?.toDate ? row.uploadedAt.toDate().toLocaleString() : "—";
                return (
                  <tr key={row.id} className="border-b border-line-soft align-top last:border-b-0">
                    <td className="py-2.5 pr-3 font-medium text-ink">{row.businessDate || "—"}</td>
                    <td className="py-2.5 pr-3 text-ink-soft">{row.fileName || "—"}</td>
                    <td className="py-2.5 pr-3 text-ink-soft">{uploadedAt}</td>
                    <td className="py-2.5 pr-3 text-ink-soft">{row.uploadedByEmail || "—"}</td>
                    <td className="py-2.5 pr-3 text-ink-soft">{row.status || "—"}</td>
                    <td className="py-2.5">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleOpen(row)}
                          disabled={!row.storagePath || openingId === row.id}
                          className="rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-ink transition-colors hover:border-ink/30 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {openingId === row.id ? "Opening…" : "Open"}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelete(row)}
                          disabled={deletingId === row.id}
                          className="rounded-full border border-red-200 px-3 py-1.5 text-xs font-semibold text-red-600 transition-colors hover:border-red-300 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {deletingId === row.id ? "Deleting…" : "Delete"}
                        </button>
                      </div>
                      {rowError[row.id] && <p className="mt-1 text-[11px] text-red-600">{rowError[row.id]}</p>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
