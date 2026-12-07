import { useEffect, useMemo, useState, type FormEvent } from "react";
import { publicListTheaters, submitTheaterRegistration } from "../lib/firebase-core";

type SubmissionStatus = "idle" | "submitting" | "done" | "error";

type TheaterSuggestion = {
  theaterKey: string;
  theaterName: string;
  theaterCityState: string;
  placeId: string;
};

function splitCityState(value: string): { city: string; state: string } {
  const raw = String(value || "").trim();
  if (!raw) return { city: "", state: "" };
  const parts = raw.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return { city: "", state: "" };
  if (parts.length === 1) return { city: parts[0], state: "" };
  return { city: parts[0], state: parts.slice(1).join(", ") };
}

export default function TheaterRegistrationForm() {
  const [status, setStatus] = useState<SubmissionStatus>("idle");
  const [errorMessage, setErrorMessage] = useState("");

  const [theaterQuery, setTheaterQuery] = useState("");
  const [theaterSuggestions, setTheaterSuggestions] = useState<TheaterSuggestion[]>([]);
  const [searchingTheaters, setSearchingTheaters] = useState(false);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [selectedTheater, setSelectedTheater] = useState<TheaterSuggestion | null>(null);

  const [cityBranch, setCityBranch] = useState("");

  useEffect(() => {
    const query = theaterQuery.trim();
    if (query.length < 2 || !showSuggestions) {
      setTheaterSuggestions([]);
      setSearchingTheaters(false);
      return;
    }

    let cancelled = false;
    setSearchingTheaters(true);
    const timer = window.setTimeout(async () => {
      try {
        const response: any = await publicListTheaters({ query, limit: 30 });
        if (cancelled) return;
        const rows = Array.isArray(response?.data?.theaters) ? response.data.theaters : [];
        const next: TheaterSuggestion[] = rows.map((row: any) => ({
          theaterKey: String(row?.theater_key || "").trim(),
          theaterName: String(row?.theater_name || "").trim(),
          theaterCityState: String(row?.theater_city_state || "").trim(),
          placeId: String(row?.place_id || row?.placeId || "").trim(),
        })).filter((row: TheaterSuggestion) => Boolean(row.theaterName));
        setTheaterSuggestions(next);
      } catch {
        if (!cancelled) setTheaterSuggestions([]);
      } finally {
        if (!cancelled) setSearchingTheaters(false);
      }
    }, 220);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [theaterQuery, showSuggestions]);

  const resolvedTheaterName = useMemo(() => {
    return selectedTheater?.theaterName || theaterQuery.trim();
  }, [selectedTheater, theaterQuery]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const name = resolvedTheaterName;
    if (!name) {
      setStatus("error");
      setErrorMessage("Please search or enter a theater name.");
      return;
    }

    const cityState = cityBranch.trim();
    if (!cityState) {
      setStatus("error");
      setErrorMessage("Please provide the city branch for this theater.");
      return;
    }

    const cityStateParts = splitCityState(cityState);

    const form = event.currentTarget;
    const formData = new FormData(form);

    const payload = {
      contactName: String(formData.get("contactName") || "").trim(),
      contactRole: String(formData.get("contactRole") || "").trim(),
      contactEmail: String(formData.get("contactEmail") || "").trim(),
      contactPhone: "",
      theaterName: name,
      theaterKey: selectedTheater?.theaterKey || "",
      theaterPlaceId: selectedTheater?.placeId || "",
      theaterCityState: cityState,
      website: "",
      ticketingEmail: "",
      addressLine1: "",
      addressLine2: "",
      city: cityStateParts.city,
      state: cityStateParts.state,
      postalCode: "",
      country: "",
      numberOfScreens: String(formData.get("numberOfScreens") || "").trim(),
      seatingCapacity: String(formData.get("seatingCapacity") || "").trim(),
      averageTicketPrice: String(formData.get("averageTicketPrice") || "").trim(),
      typicalLicensingFee: String(formData.get("typicalLicensingFee") || "").trim(),
      programmingNotes: String(formData.get("programmingNotes") || "").trim(),
      consentToContact: formData.get("consentToContact") === "on",
      communityScreeningSlots: [],
      licensingByStudio: [],
    };

    setStatus("submitting");
    setErrorMessage("");

    try {
      await submitTheaterRegistration(payload);
      setStatus("done");
    } catch (error) {
      setStatus("error");
      setErrorMessage(error instanceof Error ? error.message : "Could not submit your theater details. Please try again.");
    }
  }

  if (status === "done") {
    return (
      <div className="rounded-2xl border border-emerald/35 bg-emerald-soft p-6">
        <h3 className="font-display text-lg font-semibold text-ink">Thanks — we received your theater submission.</h3>
        <p className="mt-2 text-sm text-ink-soft">
          Our partnerships team will review your submission and follow up by email.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="grid gap-6">
      <section className="grid gap-4">
        <h3 className="font-display text-xl font-semibold text-ink">Contact</h3>
        <div className="rounded-2xl border border-line bg-cream-soft p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="contactName" className="mb-1.5 block text-sm font-medium text-ink">Full name</label>
              <input id="contactName" name="contactName" type="text" required className="w-full rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none focus:border-marquee" />
            </div>
            <div>
              <label htmlFor="contactRole" className="mb-1.5 block text-sm font-medium text-ink">Role</label>
              <input id="contactRole" name="contactRole" type="text" required placeholder="Programming manager" className="w-full rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none focus:border-marquee" />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="contactEmail" className="mb-1.5 block text-sm font-medium text-ink">Work email</label>
              <input id="contactEmail" name="contactEmail" type="email" required className="w-full rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none focus:border-marquee" />
            </div>
          </div>
        </div>
      </section>

      <section className="grid gap-4">
        <h3 className="font-display text-xl font-semibold text-ink">Theater details</h3>
        <div className="rounded-2xl border border-line bg-cream-soft p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label htmlFor="theaterSearch" className="mb-1.5 block text-sm font-medium text-ink">Theater name</label>
              <div className="relative">
                <input
                  id="theaterSearch"
                  type="text"
                  required
                  value={theaterQuery}
                  onFocus={() => setShowSuggestions(true)}
                  onBlur={() => window.setTimeout(() => setShowSuggestions(false), 120)}
                  onChange={(event) => {
                    const value = event.target.value;
                    setTheaterQuery(value);
                    setSelectedTheater(null);
                    setShowSuggestions(true);
                  }}
                  placeholder="Search theater / chain name"
                  className="w-full rounded-xl border border-line bg-paper px-4 py-3 pr-10 text-sm text-ink outline-none focus:border-marquee"
                />
                {theaterQuery ? (
                  <button
                    type="button"
                    aria-label="Clear theater search"
                    onClick={() => {
                      setTheaterQuery("");
                      setSelectedTheater(null);
                      setTheaterSuggestions([]);
                      setShowSuggestions(false);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-ink-faint transition-colors hover:bg-cream hover:text-ink focus:outline-none focus:ring-2 focus:ring-marquee"
                  >
                    ×
                  </button>
                ) : null}
              </div>

              {showSuggestions ? (
                <div className="mt-2 rounded-xl border border-line bg-paper p-2">
                  {searchingTheaters ? (
                    <p className="px-2 py-2 text-xs text-ink-soft">Searching live theater locations…</p>
                  ) : theaterSuggestions.length > 0 ? (
                    <div className="max-h-52 space-y-1 overflow-y-auto">
                      {theaterSuggestions.map((row) => (
                        <button
                          key={`${row.theaterKey || row.theaterName}-${row.theaterCityState}`}
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            setSelectedTheater(row);
                            setTheaterQuery(row.theaterName);
                            if (row.theaterCityState) {
                              setCityBranch(row.theaterCityState);
                            }
                            setShowSuggestions(false);
                          }}
                          className="block w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-cream-soft"
                        >
                          <p className="text-xs font-semibold text-ink">{row.theaterName}</p>
                          <p className="text-[11px] text-ink-faint">{row.theaterCityState || "City not listed"}</p>
                        </button>
                      ))}
                    </div>
                  ) : theaterQuery.trim().length >= 2 ? (
                    <p className="px-2 py-2 text-xs text-ink-soft">No exact venue found. You can continue with manual name + city.</p>
                  ) : (
                    <p className="px-2 py-2 text-xs text-ink-soft">Type at least 2 characters to search.</p>
                  )}
                </div>
              ) : null}
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="cityBranch" className="mb-1.5 block text-sm font-medium text-ink">City branch</label>
              <input
                id="cityBranch"
                required
                value={cityBranch}
                onChange={(event) => setCityBranch(event.target.value)}
                placeholder="City, State (e.g., Oakland, CA)"
                className="w-full rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none focus:border-marquee"
              />
              <p className="mt-1 text-[11px] text-ink-faint">Required for chain locations so the exact branch is captured.</p>
            </div>

            <div>
              <label htmlFor="numberOfScreens" className="mb-1.5 block text-sm font-medium text-ink">Number of screens (optional)</label>
              <input id="numberOfScreens" name="numberOfScreens" type="number" min={0} className="w-full rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none focus:border-marquee" />
            </div>
            <div>
              <label htmlFor="seatingCapacity" className="mb-1.5 block text-sm font-medium text-ink">Total seating capacity (optional)</label>
              <input id="seatingCapacity" name="seatingCapacity" type="number" min={0} className="w-full rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none focus:border-marquee" />
            </div>
          </div>
        </div>
      </section>

      <section className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="averageTicketPrice" className="mb-1.5 block text-sm font-medium text-ink">Average ticket price (optional)</label>
            <input id="averageTicketPrice" name="averageTicketPrice" type="number" step="0.01" min={0} className="w-full rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none focus:border-marquee" />
          </div>
          <div>
            <label htmlFor="typicalLicensingFee" className="mb-1.5 block text-sm font-medium text-ink">Typical licensing fee (optional)</label>
            <input id="typicalLicensingFee" name="typicalLicensingFee" type="number" step="0.01" min={0} className="w-full rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none focus:border-marquee" />
          </div>
        </div>

        <div>
          <label htmlFor="programmingNotes" className="mb-1.5 block text-sm font-medium text-ink">Operational notes (optional)</label>
          <textarea
            id="programmingNotes"
            name="programmingNotes"
            rows={4}
            placeholder="Anything we should know about rights workflows, hold policies, staffing constraints, or best days."
            className="w-full resize-y rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink outline-none focus:border-marquee"
          />
        </div>

        <label className="flex items-start gap-2.5 rounded-xl border border-line bg-cream-soft px-4 py-3 text-sm text-ink-soft">
          <input name="consentToContact" type="checkbox" required className="mt-0.5 h-4 w-4 rounded border-line text-marquee focus:ring-marquee" />
          <span>I confirm I represent this theater and consent to being contacted by ReelVotes about partnership setup.</span>
        </label>
      </section>

      <button
        type="submit"
        disabled={status === "submitting"}
        className="rounded-full bg-marquee px-7 py-3.5 text-sm font-semibold text-white transition-transform hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {status === "submitting" ? "Submitting…" : "Submit your theater"}
      </button>

      {status === "error" ? <p className="text-sm text-red-600">{errorMessage}</p> : null}
    </form>
  );
}
