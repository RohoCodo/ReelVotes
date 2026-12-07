import { useEffect, useMemo, useState } from "react";
import type { User } from "firebase/auth";
import { getCampaignSummaries, type CampaignSummary } from "../lib/campaigns";
import { claimCampaignToHost } from "../lib/firebase";
import { auth, onAuthStateChanged } from "../lib/firebase-auth";

type TheaterContext = {
  email: string;
  theaterKey: string;
  theaterName: string;
  market: string;
};

type VoteBreakdownRow = {
  campaignMovieId: string;
  title: string;
  voteCount: number;
  percentage: number;
  exactShare: number;
};

const voteToneClasses = [
  {
    segment: "bg-violet-400",
    dot: "bg-violet-400",
    text: "text-violet-300",
  },
  {
    segment: "bg-violet-400/50",
    dot: "bg-violet-400/60",
    text: "text-violet-200",
  },
  {
    segment: "bg-stone-400/85",
    dot: "bg-stone-400/90",
    text: "text-stone-300",
  },
] as const;

function normalizeText(value: string): string {
  return String(value || "").trim().toLowerCase();
}

function normalizeCity(value: string): string {
  return normalizeText(value).split(",")[0].trim();
}

function normalizeTheaterName(value: string): string {
  const cleaned = String(value || "").trim();
  if (cleaned.toLowerCase().includes("new parkway")) {
    return "The New Parkway Theater";
  }
  return cleaned;
}

function getCampaignTheaterName(campaign: CampaignSummary): string {
  const theater =
    String(campaign.deadTimeSlot?.theaterName || "").trim() ||
    String(campaign.preferredTheaters?.[0] || "").trim();
  return normalizeTheaterName(theater);
}

function parseTheaterFromKey(theaterKey: string): { theaterName: string; market: string } {
  const parts = String(theaterKey || "")
    .split("|")
    .map((part) => String(part || "").trim())
    .filter(Boolean);

  if (parts.length >= 3) {
    return {
      theaterName: normalizeTheaterName(parts[1]),
      market: parts[2],
    };
  }

  return { theaterName: "", market: "" };
}

function inferTheaterContext(campaigns: CampaignSummary[], userEmail: string, initial: TheaterContext): TheaterContext {
  let theaterName = initial.theaterName;
  let market = initial.market;

  const createdByUser = campaigns.find(
    (campaign) => normalizeText(campaign.createdByEmail || "") === normalizeText(userEmail),
  );

  if (createdByUser) {
    if (!theaterName) {
      theaterName = getCampaignTheaterName(createdByUser);
    }
    if (!market) {
      market = String(createdByUser.market || "").trim();
    }
  }

  return {
    ...initial,
    theaterName,
    market,
  };
}

function isOwnCampaign(campaign: CampaignSummary, context: TheaterContext): boolean {
  const byCreatorEmail =
    Boolean(context.email) &&
    normalizeText(String(campaign.createdByEmail || "")) === normalizeText(context.email);

  const theaterKey = normalizeText(context.theaterKey);
  const theaterName = normalizeText(context.theaterName);
  const claimRows = Object.values(campaign.hostClaims || {});

  const byHostClaim = claimRows.some((claim) => {
    const claimTheaterKey = normalizeText(String(claim?.theaterKey || ""));
    const claimTheaterName = normalizeText(String(claim?.theaterName || ""));
    const keyMatch = Boolean(theaterKey) && claimTheaterKey === theaterKey;
    const nameMatch = Boolean(theaterName) && claimTheaterName === theaterName;
    return keyMatch || nameMatch;
  });

  return byCreatorEmail || byHostClaim;
}

function computeVoteBreakdown(campaign: CampaignSummary): { totalVotes: number; rows: VoteBreakdownRow[] } {
  const rankedChoices = [...(campaign.choices || [])]
    .sort((a, b) => {
      const byVotes = Math.max(0, Number(b.voteCount || 0)) - Math.max(0, Number(a.voteCount || 0));
      if (byVotes !== 0) return byVotes;
      return Number(a.originalPosition || 0) - Number(b.originalPosition || 0);
    })
    .slice(0, 3);

  const totalVotes = rankedChoices.reduce((sum, choice) => sum + Math.max(0, Number(choice.voteCount || 0)), 0);
  const rows = rankedChoices.map((choice) => {
    const voteCount = Math.max(0, Number(choice.voteCount || 0));
    const percentage = totalVotes > 0 ? Math.round((voteCount / totalVotes) * 100) : 0;
    const exactShare = totalVotes > 0 ? voteCount / totalVotes : 0;
    return {
      campaignMovieId: choice.campaignMovieId,
      title: choice.title,
      voteCount,
      percentage,
      exactShare,
    };
  });

  return { totalVotes, rows };
}

export default function TheaterCampaignsPath() {
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [campaigns, setCampaigns] = useState<CampaignSummary[] | null>(null);
  const [context, setContext] = useState<TheaterContext>({
    email: "",
    theaterKey: "",
    theaterName: "",
    market: "",
  });
  const [pendingClaimById, setPendingClaimById] = useState<Record<string, boolean>>({});
  const [campaignScopeTab, setCampaignScopeTab] = useState<"my" | "city">("my");
  const [myCampaignTab, setMyCampaignTab] = useState<"current" | "past">("current");
  const [errorMessage, setErrorMessage] = useState("");
  const [successMessage, setSuccessMessage] = useState("");

  async function loadCampaigns() {
    const rows = await getCampaignSummaries({ includeArchived: false });
    setCampaigns(rows);
    return rows;
  }

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => setAuthUser(user));
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    let cancelled = false;

    loadCampaigns().catch((error) => {
      if (!cancelled) {
        setErrorMessage(String((error as any)?.message || "Could not load campaigns."));
        setCampaigns([]);
      }
    });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    if (!authUser) {
      setContext({ email: "", theaterKey: "", theaterName: "", market: "" });
      return;
    }

    authUser
      .getIdTokenResult()
      .then((tokenResult) => {
        if (cancelled) return;
        const claims = (tokenResult?.claims || {}) as Record<string, unknown>;
        const theaterKey = String(claims.theaterKey || claims.theater_key || "").trim();
        const parsed = parseTheaterFromKey(theaterKey);

        setContext({
          email: String(authUser.email || "").trim().toLowerCase(),
          theaterKey,
          theaterName: parsed.theaterName,
          market: parsed.market,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setContext({
          email: String(authUser.email || "").trim().toLowerCase(),
          theaterKey: "",
          theaterName: "",
          market: "",
        });
      });

    return () => {
      cancelled = true;
    };
  }, [authUser]);

  const resolvedContext = useMemo(() => {
    if (!campaigns) return context;
    return inferTheaterContext(campaigns, context.email, context);
  }, [campaigns, context]);

  const ownCampaigns = useMemo(() => {
    if (!campaigns) return [];
    return campaigns.filter((campaign) => isOwnCampaign(campaign, resolvedContext));
  }, [campaigns, resolvedContext]);

  const currentOwnCampaigns = useMemo(() => {
    const pastStatuses = new Set(["completed", "archived", "cancelled", "expired"]);
    return ownCampaigns.filter((campaign) => !pastStatuses.has(String(campaign.status || "").toLowerCase()));
  }, [ownCampaigns]);

  const pastOwnCampaigns = useMemo(() => {
    const pastStatuses = new Set(["completed", "archived", "cancelled", "expired"]);
    return ownCampaigns.filter((campaign) => pastStatuses.has(String(campaign.status || "").toLowerCase()));
  }, [ownCampaigns]);

  const visibleOwnCampaigns = myCampaignTab === "past" ? pastOwnCampaigns : currentOwnCampaigns;

  const cityCampaigns = useMemo(() => {
    if (!campaigns) return [];
    const ownIds = new Set(ownCampaigns.map((campaign) => campaign.id));
    const city = normalizeCity(resolvedContext.market);
    if (!city) return [];

    return campaigns.filter((campaign) => {
      if (ownIds.has(campaign.id)) return false;
      if (normalizeCity(campaign.market) !== city) return false;
      return String(campaign.status || "").toLowerCase() === "active";
    });
  }, [campaigns, ownCampaigns, resolvedContext.market]);

  async function handleClaim(campaign: CampaignSummary) {
    if (!authUser) {
      setErrorMessage("Sign in is required to claim hosting.");
      return;
    }

    const theaterName = String(resolvedContext.theaterName || "").trim();
    if (!theaterName) {
      setErrorMessage("No theater is linked to your account yet. Complete theater onboarding first.");
      return;
    }

    setErrorMessage("");
    setSuccessMessage("");
    setPendingClaimById((prev) => ({ ...prev, [campaign.id]: true }));

    try {
      await authUser.getIdToken(true);
      await claimCampaignToHost({
        campaignId: campaign.id,
        theaterName,
        theaterKey: resolvedContext.theaterKey || "",
        market: resolvedContext.market || campaign.market,
      });

      await loadCampaigns();
      setSuccessMessage(`Claimed "${campaign.title}" for ${theaterName}.`);
    } catch (error) {
      setErrorMessage(String((error as any)?.message || "Could not claim this campaign."));
    } finally {
      setPendingClaimById((prev) => ({ ...prev, [campaign.id]: false }));
    }
  }

  if (campaigns === null) {
    return <p className="text-sm text-ink-soft">Loading theater campaigns...</p>;
  }

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      {successMessage && (
        <p className="rounded-xl border border-emerald/30 bg-emerald/10 p-3 text-sm text-emerald">{successMessage}</p>
      )}
      {errorMessage && (
        <p className="rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-700">{errorMessage}</p>
      )}

      <div className="flex justify-center">
        <div className="inline-flex items-center gap-1 rounded-full border border-line bg-paper p-1">
          <button
            type="button"
            onClick={() => setCampaignScopeTab("my")}
            className={`rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
              campaignScopeTab === "my"
                ? "bg-cream text-ink"
                : "text-ink-soft hover:text-ink"
            }`}
          >
            My Theater Campaigns ({ownCampaigns.length})
          </button>
          <button
            type="button"
            onClick={() => setCampaignScopeTab("city")}
            className={`rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
              campaignScopeTab === "city"
                ? "bg-cream text-ink"
                : "text-ink-soft hover:text-ink"
            }`}
          >
            City Campaigns ({cityCampaigns.length})
          </button>
        </div>
      </div>

      {campaignScopeTab === "my" ? (
        <section className="rounded-2xl border border-line bg-paper p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-2xl font-semibold text-ink">My Theater Campaigns</h2>
              <p className="mt-1 text-sm text-ink-soft">Campaigns created by your theater or claimed by your theater.</p>
            </div>
            <div className="flex items-center gap-2">
              {ownCampaigns.length > 0 ? (
                <div className="inline-flex items-center gap-1 rounded-full border border-line bg-cream-soft p-1">
                  <button
                    type="button"
                    onClick={() => setMyCampaignTab("current")}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      myCampaignTab === "current"
                        ? "bg-paper text-ink"
                        : "text-ink-faint hover:text-ink-soft"
                    }`}
                  >
                    Current ({currentOwnCampaigns.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setMyCampaignTab("past")}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      myCampaignTab === "past"
                        ? "bg-paper text-ink"
                        : "text-ink-faint hover:text-ink-soft"
                    }`}
                  >
                    Past ({pastOwnCampaigns.length})
                  </button>
                </div>
              ) : null}
              <a
                href="/create"
                className="rounded-full bg-violet-400 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-violet-300"
              >
                Create campaign
              </a>
            </div>
          </div>

          {visibleOwnCampaigns.length === 0 ? (
            <div className="mt-6 rounded-xl border border-dashed border-line bg-cream-soft p-5">
              <p className="text-sm text-ink-soft">No campaigns are linked to your theater in this view yet.</p>
              <a
                href="/create"
                className="mt-3 inline-flex rounded-full bg-violet-400 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-violet-300"
              >
                Create campaign
              </a>
            </div>
          ) : (
            <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
              {visibleOwnCampaigns.map((campaign) => (
                <article key={campaign.id} className="rounded-xl border border-line bg-cream p-4">
                  <p className="text-xs font-semibold uppercase tracking-wide text-marquee">{campaign.status}</p>
                  <h3 className="mt-1 text-lg font-semibold text-ink">{campaign.title}</h3>
                  <p className="mt-1 text-sm text-ink-soft">{campaign.market} • {campaign.dateWindowLabel}</p>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <a
                      href={`/campaigns#${campaign.id}`}
                      className="rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                    >
                      Open campaign
                    </a>
                    <a
                      href={`/campaigns#${campaign.id}`}
                      className="rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                    >
                      Edit campaign
                    </a>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      ) : (
        <section className="rounded-2xl border border-line bg-paper p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-2xl font-semibold text-ink">City Campaigns</h2>
              <p className="mt-1 text-sm text-ink-soft">
                Campaigns in your city that are not currently hosted by your theater. Claim one to host a screening.
              </p>
            </div>
          </div>

          {cityCampaigns.length === 0 ? (
            <div className="mt-6 rounded-xl border border-dashed border-line bg-cream-soft p-5">
              <p className="text-sm text-ink-soft">No additional city campaigns are available right now.</p>
              <a
                href="/campaigns"
                className="mt-3 inline-flex rounded-full border border-line px-4 py-2 text-xs font-semibold text-ink transition-colors hover:border-ink/30"
              >
                Browse campaign marketplace
              </a>
            </div>
          ) : (
            <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
              {cityCampaigns.map((campaign) => (
                (() => {
                  const { totalVotes, rows } = computeVoteBreakdown(campaign);
                  const hasVotes = totalVotes > 0;

                  return (
                    <article key={campaign.id} className="flex h-full flex-col rounded-xl border border-line bg-cream p-4">
                      <div className="flex items-start justify-between gap-2">
                        <span className="rounded-full border border-violet-300/35 bg-violet-400/10 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-violet-300">
                          Active
                        </span>
                        <p className="text-xs font-semibold tabular-nums text-ink-soft">{totalVotes} vote{totalVotes === 1 ? "" : "s"}</p>
                      </div>

                      <h3 className="mt-2 text-lg font-semibold text-ink">{campaign.title}</h3>
                      <p className="mt-1 text-sm text-ink-soft">{campaign.market} • {campaign.dateWindowLabel}</p>

                      <div className="mt-3 overflow-hidden rounded-xl border border-slate-700/80 bg-slate-950 px-3 py-3 text-slate-100">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-300">City vote split</p>
                          <p className="text-xs font-semibold text-slate-100">
                            {totalVotes} total vote{totalVotes === 1 ? "" : "s"}
                          </p>
                        </div>

                        <div className="mt-2 h-2 overflow-hidden rounded-full bg-slate-700">
                          {rows.length > 0 && hasVotes ? (
                            <div className="flex h-full w-full">
                              {rows.map((row, idx) => {
                                const tone = voteToneClasses[idx % voteToneClasses.length];
                                const width = `${Math.max(0, row.exactShare * 100)}%`;
                                return (
                                  <span
                                    key={`${campaign.id}-${row.campaignMovieId}-segment`}
                                    className={`block h-full shrink-0 ${tone.segment}`}
                                    style={{ width }}
                                  />
                                );
                              })}
                            </div>
                          ) : null}
                        </div>

                        <div className="mt-3 space-y-1.5">
                          {rows.length === 0 ? (
                            <p className="text-xs text-slate-300">No movie choices available yet.</p>
                          ) : (
                            rows.map((row, idx) => {
                              const tone = voteToneClasses[idx % voteToneClasses.length];
                              const dotClass = hasVotes ? tone.dot : "bg-slate-500";
                              const textClass = hasVotes ? tone.text : "text-slate-300";
                              return (
                                <div key={`${campaign.id}-${row.campaignMovieId}`} className="grid grid-cols-[auto_1fr_auto] items-center gap-2 text-xs">
                                  <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} aria-hidden="true" />
                                  <span className="truncate text-slate-100">{row.title}</span>
                                  <span className={`font-semibold tabular-nums ${textClass}`}>
                                    {row.percentage}% ({row.voteCount})
                                  </span>
                                </div>
                              );
                            })
                          )}
                        </div>
                      </div>

                      <div className="mt-auto flex flex-wrap items-center gap-2 pt-3">
                        <a
                          href={`/campaigns#${campaign.id}`}
                          className="rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-ink-soft transition-colors hover:border-marquee hover:text-marquee"
                        >
                          Open campaign
                        </a>
                        <button
                          type="button"
                          disabled={Boolean(pendingClaimById[campaign.id])}
                          onClick={() => handleClaim(campaign)}
                          className="rounded-full bg-violet-400 px-3 py-1.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-violet-300 disabled:opacity-60"
                        >
                          {pendingClaimById[campaign.id] ? "Claiming..." : "Claim to host"}
                        </button>
                      </div>
                    </article>
                  );
                })()
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
