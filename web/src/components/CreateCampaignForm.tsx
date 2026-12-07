import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { User } from "firebase/auth";
import { createCampaign } from "../lib/firebase";
import { auth, isPopupSignInCancellation, onAuthStateChanged, signInWithGoogle, signOut } from "../lib/firebase-auth";
import { CAMPAIGN_MOVIE_CHOICES_REQUIRED } from "../lib/campaign-policy";
import { searchMoviesByQuery, type MovieSearchResult } from "../lib/tmdb";
import { publicListTheaters } from "../lib/firebase-core";

type SubmitState = "idle" | "submitting" | "success";

type TheaterOption = {
  theaterKey: string;
  theaterName: string;
  theaterCityState: string;
};

type TimeWindowOption = {
  id: string;
  label: string;
};

const LEAD_TIME_DAYS = 30;
const SELECTABLE_WINDOW_DAYS = 30;

const TIME_WINDOW_OPTIONS: TimeWindowOption[] = [
  { id: "matinee", label: "Matinee window (1:00 PM - 4:00 PM)" },
  { id: "prime", label: "Prime window (6:00 PM - 9:00 PM)" },
  { id: "late", label: "Late-night window (9:30 PM - 11:59 PM)" },
];

function localIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function formatReadableDate(isoDate: string): string {
  const timestamp = Date.parse(`${isoDate}T00:00:00`);
  if (!Number.isFinite(timestamp)) return isoDate;
  return new Date(timestamp).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function buildDateWindowLabel(dateIso: string, timeWindowLabel: string): string {
  return `${formatReadableDate(dateIso)} · ${timeWindowLabel}`;
}

export default function CreateCampaignForm() {
  const [authUser, setAuthUser] = useState<User | null | undefined>(undefined);
  const [title, setTitle] = useState("");
  const [market, setMarket] = useState("");
  const [citySuggestions, setCitySuggestions] = useState<string[]>([]);
  const [citySearchLoading, setCitySearchLoading] = useState(false);
  const [showCitySuggestions, setShowCitySuggestions] = useState(false);

  const [theaterOptions, setTheaterOptions] = useState<TheaterOption[]>([]);
  const [selectedPreferredTheater, setSelectedPreferredTheater] = useState("");

  const [choices, setChoices] = useState<string[]>(["", "", ""]);
  const [movieSuggestionsByIndex, setMovieSuggestionsByIndex] = useState<Record<number, MovieSearchResult[]>>({
    0: [],
    1: [],
    2: [],
  });
  const [movieSearchLoadingByIndex, setMovieSearchLoadingByIndex] = useState<Record<number, boolean>>({
    0: false,
    1: false,
    2: false,
  });
  const [activeMovieInputIndex, setActiveMovieInputIndex] = useState<number | null>(null);

  const [selectedScreeningDate, setSelectedScreeningDate] = useState("");
  const [selectedTimeWindowId, setSelectedTimeWindowId] = useState<string>(TIME_WINDOW_OPTIONS[1].id);

  const [submitState, setSubmitState] = useState<SubmitState>("idle");
  const [errorMessage, setErrorMessage] = useState("");
  const [successMessage, setSuccessMessage] = useState("");

  const earliestAllowedDate = useMemo(() => {
    return addDays(new Date(), LEAD_TIME_DAYS);
  }, []);

  const selectableDateOptions = useMemo(() => {
    return Array.from({ length: SELECTABLE_WINDOW_DAYS }, (_, index) => {
      const date = addDays(earliestAllowedDate, index);
      return {
        value: localIsoDate(date),
        label: formatReadableDate(localIsoDate(date)),
      };
    });
  }, [earliestAllowedDate]);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => setAuthUser(user));
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (!selectedScreeningDate && selectableDateOptions.length > 0) {
      setSelectedScreeningDate(selectableDateOptions[0].value);
    }
  }, [selectedScreeningDate, selectableDateOptions]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);

    const prefills = [
      params.get("movie1") || "",
      params.get("movie2") || "",
      params.get("movie3") || "",
    ].map((value) => String(value || "").trim());

    if (prefills.some(Boolean)) {
      setChoices((prev) => prev.map((value, index) => prefills[index] || value));
    }

    const marketPrefill = String(params.get("market") || "").trim();
    if (marketPrefill) {
      setMarket((prev) => prev || marketPrefill);
    }
  }, []);

  useEffect(() => {
    const query = market.trim();
    if (query.length < 2) {
      setCitySuggestions([]);
      setCitySearchLoading(false);
      setTheaterOptions([]);
      setSelectedPreferredTheater("");
      return;
    }

    let cancelled = false;
    setCitySearchLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const response: any = await publicListTheaters({ query, limit: 80 });
        if (cancelled) return;

        const theaters = Array.isArray(response?.data?.theaters) ? response.data.theaters : [];

        const cities = new Set<string>();
        const options = new Map<string, TheaterOption>();
        theaters.forEach((row: any) => {
          const cityState = String(row?.theater_city_state || row?.city || "").trim();
          if (cityState) cities.add(cityState);

          const theaterName = String(row?.theater_name || "").trim();
          const theaterKey = String(row?.theater_key || "").trim();
          if (!theaterName) return;

          const optionKey = theaterKey || theaterName;
          if (!options.has(optionKey)) {
            options.set(optionKey, {
              theaterKey,
              theaterName,
              theaterCityState: cityState,
            });
          }
        });

        setCitySuggestions(Array.from(cities).slice(0, 12));
        const nextOptions = Array.from(options.values());
        setTheaterOptions(nextOptions);
        setSelectedPreferredTheater((prev) => {
          if (prev && nextOptions.some((row) => row.theaterName === prev)) {
            return prev;
          }
          return nextOptions[0]?.theaterName || "";
        });
      } catch {
        if (!cancelled) {
          setCitySuggestions([]);
          setTheaterOptions([]);
          setSelectedPreferredTheater("");
        }
      } finally {
        if (!cancelled) setCitySearchLoading(false);
      }
    }, 220);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [market]);

  useEffect(() => {
    const timers = choices.map((rawTitle, index) => {
      const query = rawTitle.trim();
      if (query.length < 2) {
        setMovieSuggestionsByIndex((prev) => ({ ...prev, [index]: [] }));
        setMovieSearchLoadingByIndex((prev) => ({ ...prev, [index]: false }));
        return null;
      }

      setMovieSearchLoadingByIndex((prev) => ({ ...prev, [index]: true }));

      return window.setTimeout(async () => {
        try {
          const results = await searchMoviesByQuery(query, 8);
          setMovieSuggestionsByIndex((prev) => ({ ...prev, [index]: results }));
        } catch {
          setMovieSuggestionsByIndex((prev) => ({ ...prev, [index]: [] }));
        } finally {
          setMovieSearchLoadingByIndex((prev) => ({ ...prev, [index]: false }));
        }
      }, 220);
    });

    return () => {
      timers.forEach((timer) => {
        if (timer) window.clearTimeout(timer);
      });
    };
  }, [choices]);

  async function handleSignIn() {
    setErrorMessage("");
    try {
      await signInWithGoogle();
    } catch (error) {
      if (isPopupSignInCancellation(error)) {
        return;
      }
      setErrorMessage(String((error as any)?.message || "Sign-in failed. Please try again."));
    }
  }

  async function handleSignOut() {
    await signOut(auth);
    setSubmitState("idle");
    setSuccessMessage("");
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setErrorMessage("");
    setSuccessMessage("");

    const rankedChoices = choices.map((choice) => choice.trim());
    if (rankedChoices.some((choice) => !choice)) {
      setErrorMessage(`Please enter all ${CAMPAIGN_MOVIE_CHOICES_REQUIRED} movie choices.`);
      return;
    }

    const unique = new Set(rankedChoices.map((choice) => choice.toLowerCase()));
    if (unique.size !== CAMPAIGN_MOVIE_CHOICES_REQUIRED) {
      setErrorMessage("Movie choices must be unique.");
      return;
    }

    if (!selectedScreeningDate) {
      setErrorMessage("Please choose a campaign date.");
      return;
    }

    const earliestIso = localIsoDate(earliestAllowedDate);
    if (selectedScreeningDate < earliestIso) {
      setErrorMessage(`Campaign date must be at least ${LEAD_TIME_DAYS} days out.`);
      return;
    }

    const selectedTimeWindow = TIME_WINDOW_OPTIONS.find((option) => option.id === selectedTimeWindowId);
    if (!selectedTimeWindow) {
      setErrorMessage("Please choose an availability time window.");
      return;
    }

    const selectedDateIndex = selectableDateOptions.findIndex((option) => option.value === selectedScreeningDate);
    if (selectedDateIndex < 0) {
      setErrorMessage("Choose a date in the open 1-month campaign availability window.");
      return;
    }

    const dateRangeEnd = selectableDateOptions[selectableDateOptions.length - 1]?.value || selectedScreeningDate;
    const dateWindowLabel = buildDateWindowLabel(selectedScreeningDate, selectedTimeWindow.label);

    setSubmitState("submitting");

    try {
      const response: any = await createCampaign({
        title,
        market,
        dateRangeStart: selectedScreeningDate,
        dateRangeEnd,
        dateWindowLabel,
        choices: rankedChoices,
        preferredTheaters: selectedPreferredTheater ? [selectedPreferredTheater] : [],
      });

      const campaign = response?.data?.campaign;
      setSubmitState("success");
      setSuccessMessage(
        campaign?.slug
          ? `Campaign created: ${campaign.title}. Window starts ${formatReadableDate(selectedScreeningDate)} (${selectedTimeWindow.label}).`
          : "Campaign created successfully.",
      );

      setTitle("");
      setMarket("");
      setCitySuggestions([]);
      setShowCitySuggestions(false);
      setTheaterOptions([]);
      setSelectedPreferredTheater("");
      setChoices(["", "", ""]);
      setMovieSuggestionsByIndex({ 0: [], 1: [], 2: [] });
      setMovieSearchLoadingByIndex({ 0: false, 1: false, 2: false });
      setActiveMovieInputIndex(null);
      setSelectedScreeningDate(selectableDateOptions[0]?.value || "");
      setSelectedTimeWindowId(TIME_WINDOW_OPTIONS[1].id);
    } catch (error) {
      setSubmitState("idle");
      setErrorMessage(String((error as any)?.message || "Could not create campaign."));
    }
  }

  if (authUser === undefined) {
    return <p className="text-sm text-ink-soft">Loading sign-in state…</p>;
  }

  return (
    <form className="mt-10 grid gap-4" onSubmit={handleSubmit}>
      {!authUser ? (
        <div className="rounded-2xl border border-line bg-paper p-6 text-center">
          <p className="text-sm text-ink-soft">Sign in to create a campaign.</p>
          <button
            type="button"
            onClick={handleSignIn}
            className="mt-4 rounded-full bg-marquee px-6 py-3 text-sm font-semibold text-white shadow-md shadow-marquee/30 transition-transform hover:-translate-y-0.5"
          >
            Sign in with Google
          </button>
        </div>
      ) : (
        <>
          <div className="rounded-2xl border border-line bg-paper p-4 text-sm text-ink-soft">
            Signed in as <strong className="text-ink">{authUser.email}</strong>
            <button type="button" onClick={handleSignOut} className="ml-3 text-marquee hover:underline">
              Sign out
            </button>
          </div>

          <div className="rounded-2xl border border-line bg-paper p-5">
            <label className="block text-xs font-semibold uppercase tracking-wide text-ink-faint" htmlFor="campaignTitle">
              Campaign title
            </label>
            <input
              id="campaignTitle"
              required
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              type="text"
              placeholder="Friday Night Sci-Fi"
              className="mt-2 w-full rounded-xl border border-line bg-cream px-4 py-3 text-sm text-ink outline-none transition-colors focus:border-marquee"
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="rounded-2xl border border-line bg-paper p-5">
              <label className="block text-xs font-semibold uppercase tracking-wide text-ink-faint" htmlFor="campaignMarket">
                City
              </label>
              <div className="relative mt-2">
                <input
                  id="campaignMarket"
                  required
                  value={market}
                  onFocus={() => setShowCitySuggestions(true)}
                  onBlur={() => window.setTimeout(() => setShowCitySuggestions(false), 120)}
                  onChange={(event) => {
                    setMarket(event.target.value);
                    setShowCitySuggestions(true);
                  }}
                  type="text"
                  placeholder="Search city (e.g., Oakland, CA)"
                  className="w-full rounded-xl border border-line bg-cream px-4 py-3 pr-10 text-sm text-ink outline-none transition-colors focus:border-marquee"
                />
                {market ? (
                  <button
                    type="button"
                    aria-label="Clear city search"
                    onClick={() => {
                      setMarket("");
                      setShowCitySuggestions(false);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-ink-faint transition-colors hover:bg-paper hover:text-ink focus:outline-none focus:ring-2 focus:ring-marquee"
                  >
                    ×
                  </button>
                ) : null}
              </div>
              {showCitySuggestions && (
                <div className="mt-2 rounded-xl border border-line bg-cream p-2">
                  {citySearchLoading ? (
                    <p className="px-2 py-2 text-xs text-ink-soft">Searching cities…</p>
                  ) : citySuggestions.length > 0 ? (
                    <div className="max-h-44 space-y-1 overflow-y-auto">
                      {citySuggestions.map((city) => (
                        <button
                          key={city}
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            setMarket(city);
                            setShowCitySuggestions(false);
                          }}
                          className="block w-full rounded-lg px-2 py-2 text-left text-xs text-ink transition-colors hover:bg-paper"
                        >
                          {city}
                        </button>
                      ))}
                    </div>
                  ) : market.trim().length >= 2 ? (
                    <p className="px-2 py-2 text-xs text-ink-soft">No city matches found. You can still type your city manually.</p>
                  ) : (
                    <p className="px-2 py-2 text-xs text-ink-soft">Type at least 2 characters to search cities.</p>
                  )}
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-line bg-paper p-5">
              <label className="block text-xs font-semibold uppercase tracking-wide text-ink-faint" htmlFor="campaignDate">
                Campaign date and time window
              </label>
              <select
                id="campaignDate"
                required
                value={selectedScreeningDate}
                onChange={(event) => setSelectedScreeningDate(event.target.value)}
                className="mt-2 w-full rounded-xl border border-line bg-cream px-4 py-3 text-sm text-ink outline-none transition-colors focus:border-marquee"
              >
                {selectableDateOptions.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>

              <select
                required
                value={selectedTimeWindowId}
                onChange={(event) => setSelectedTimeWindowId(event.target.value)}
                className="mt-2 w-full rounded-xl border border-line bg-cream px-4 py-3 text-sm text-ink outline-none transition-colors focus:border-marquee"
              >
                {TIME_WINDOW_OPTIONS.map((option) => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
              </select>

              <p className="mt-3 text-xs text-ink-faint">
                Earliest campaign date is {formatReadableDate(localIsoDate(earliestAllowedDate))}. You can pick any open date in the 1-month window that follows.
              </p>
            </div>
          </div>

          <div className="rounded-2xl border border-line bg-paper p-5">
            <p className="text-xs font-semibold uppercase tracking-wide text-ink-faint">Movie choices (initial order)</p>
            <p className="mt-2 text-xs text-ink-faint">Search TMDB and set Choice 1, 2, and 3. If you came from Campaign Lineup, these are preloaded in order.</p>
            <div className="mt-3 grid gap-3">
              {[0, 1, 2].map((index) => {
                const label = `Choice ${index + 1}`;
                const results = movieSuggestionsByIndex[index] || [];
                const loading = Boolean(movieSearchLoadingByIndex[index]);
                const hasQuery = choices[index].trim().length >= 2;
                return (
                  <div key={label} className="rounded-xl border border-line bg-cream p-3">
                    <label className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">{label}</label>
                    <input
                      required
                      value={choices[index]}
                      onFocus={() => setActiveMovieInputIndex(index)}
                      onChange={(event) => {
                        const next = [...choices];
                        next[index] = event.target.value;
                        setChoices(next);
                        setActiveMovieInputIndex(index);
                      }}
                      type="text"
                      placeholder={`${index + 1}. Search movie title`}
                      className="mt-2 w-full rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none transition-colors focus:border-marquee"
                    />

                    {activeMovieInputIndex === index && (
                      <div className="mt-2 rounded-xl border border-line bg-paper p-2">
                        {loading ? (
                          <p className="px-2 py-2 text-xs text-ink-soft">Searching TMDB…</p>
                        ) : hasQuery && results.length > 0 ? (
                          <div className="max-h-52 space-y-1 overflow-y-auto">
                            {results.map((result) => (
                              <button
                                key={`${result.tmdbId}-${result.releaseDate || ""}`}
                                type="button"
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => {
                                  const next = [...choices];
                                  next[index] = result.title;
                                  setChoices(next);
                                  setMovieSuggestionsByIndex((prev) => ({ ...prev, [index]: [] }));
                                  setActiveMovieInputIndex(null);
                                }}
                                className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-cream-soft"
                              >
                                {result.poster ? (
                                  <img src={result.poster} alt="" className="h-10 w-7 shrink-0 rounded object-cover" />
                                ) : (
                                  <div className="h-10 w-7 shrink-0 rounded bg-cream-soft" />
                                )}
                                <div className="min-w-0">
                                  <p className="truncate text-xs font-semibold text-ink">{result.title}</p>
                                  <p className="text-[11px] text-ink-faint">
                                    {result.releaseDate ? result.releaseDate.slice(0, 4) : "Year N/A"}
                                    {result.starRating ? ` · ${result.starRating}` : ""}
                                  </p>
                                </div>
                              </button>
                            ))}
                          </div>
                        ) : hasQuery ? (
                          <p className="px-2 py-2 text-xs text-ink-soft">No TMDB matches yet. Keep typing.</p>
                        ) : (
                          <p className="px-2 py-2 text-xs text-ink-soft">Type at least 2 characters to search.</p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="rounded-2xl border border-line bg-paper p-5">
            <label className="block text-xs font-semibold uppercase tracking-wide text-ink-faint" htmlFor="preferredTheater">
              Preferred theater (optional)
            </label>
            <select
              id="preferredTheater"
              value={selectedPreferredTheater}
              onChange={(event) => setSelectedPreferredTheater(event.target.value)}
              className="mt-2 w-full rounded-xl border border-line bg-cream px-4 py-3 text-sm text-ink outline-none transition-colors focus:border-marquee"
            >
              <option value="">No preferred theater</option>
              {theaterOptions.map((row) => (
                <option key={row.theaterKey || row.theaterName} value={row.theaterName}>
                  {row.theaterName}{row.theaterCityState ? ` · ${row.theaterCityState}` : ""}
                </option>
              ))}
            </select>
            <p className="mt-2 text-xs text-ink-faint">This helps route theater outreach but does not block campaign creation.</p>
          </div>

          {errorMessage && <p className="rounded-xl border border-red-300/30 bg-red-900/20 p-3 text-sm text-red-200">{errorMessage}</p>}
          {successMessage && <p className="rounded-xl border border-emerald/30 bg-emerald-soft/40 p-3 text-sm text-emerald">{successMessage}</p>}

          <button
            type="submit"
            disabled={submitState === "submitting"}
            className="w-full rounded-full bg-marquee px-7 py-3.5 text-sm font-semibold text-white shadow-md shadow-marquee/30 transition-transform hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitState === "submitting" ? "Creating campaign…" : "Create campaign"}
          </button>
        </>
      )}
    </form>
  );
}
