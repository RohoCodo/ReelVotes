import { useEffect, useMemo, useState } from "react";
import {
  auth,
  isPopupSignInCancellation,
  onAuthStateChanged,
  signInWithGoogle,
} from "../lib/firebase-auth";
import {
  getMyReferralProfile,
  publicGetCampaignBattle,
  upsertCampaignMovieVote,
} from "../lib/firebase-core";
import { getMovieMetadataByTitle } from "../lib/tmdb";

type BattleOption = {
  id: string;
  title: string;
  posterUrl: string | null;
  voteCount: number;
  percentage: number;
};

type BattleCampaign = {
  id: string;
  slug: string;
  title: string;
  theaterName: string;
  hostEmail: string;
  status: string;
  totalVotes: number;
  options: BattleOption[];
  viewerVoteCampaignMovieId: string | null;
};

const REF_STORAGE_KEY = "reelvotes:battle-ref:v1";

function extractSlugFromPathname(pathname: string): string {
  const clean = String(pathname || "").replace(/\/+$/, "");
  const segments = clean.split("/").filter(Boolean);
  if (segments.length >= 2 && segments[0] === "b") {
    return decodeURIComponent(segments[1] || "").trim();
  }
  return "";
}

function hostNameFromEmail(email: string): string {
  const local = String(email || "").split("@")[0] || "Host";
  return local.charAt(0).toUpperCase() + local.slice(1);
}

async function hydrateBattleCampaignPosters(campaign: BattleCampaign | null): Promise<BattleCampaign | null> {
  if (!campaign) return null;

  const options = await Promise.all(
    campaign.options.map(async (option) => {
      if (option.posterUrl || !option.title) {
        return option;
      }

      const metadata = await getMovieMetadataByTitle(option.title);
      return {
        ...option,
        posterUrl: metadata.poster || null,
      };
    }),
  );

  return {
    ...campaign,
    options,
  };
}

export default function CampaignBattlePage() {
  const [campaign, setCampaign] = useState<BattleCampaign | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState("");
  const [slug, setSlug] = useState("");
  const [refCode, setRefCode] = useState("");
  const [pendingOptionId, setPendingOptionId] = useState<string | null>(null);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [myReferralCode, setMyReferralCode] = useState("");

  useEffect(() => {
    if (typeof window === "undefined") return;

    const currentSlug = extractSlugFromPathname(window.location.pathname);
    setSlug(currentSlug);

    const params = new URLSearchParams(window.location.search);
    const fromQuery = String(params.get("ref") || "").trim().toUpperCase();

    const storedRaw = window.sessionStorage.getItem(REF_STORAGE_KEY);
    const stored = storedRaw ? JSON.parse(storedRaw) : {};
    const nextRefCode = fromQuery || String(stored?.[currentSlug] || "").trim().toUpperCase();

    if (currentSlug && nextRefCode) {
      const nextMap = {
        ...(stored && typeof stored === "object" ? stored : {}),
        [currentSlug]: nextRefCode,
      };
      window.sessionStorage.setItem(REF_STORAGE_KEY, JSON.stringify(nextMap));
    }

    setRefCode(nextRefCode);
  }, []);

  useEffect(() => {
    if (!slug) return;
    let cancelled = false;

    async function load() {
      setLoading(true);
      setErrorMessage("");
      try {
        const response: any = await publicGetCampaignBattle({ slug });
        if (cancelled) return;
        const hydratedCampaign = await hydrateBattleCampaignPosters(response?.data?.campaign || null);
        if (cancelled) return;
        setCampaign(hydratedCampaign);
      } catch (error) {
        if (!cancelled) {
          setErrorMessage(String((error as any)?.message || "Could not load this campaign."));
          setCampaign(null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();
    return () => {
      cancelled = true;
    };
  }, [slug]);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, () => {
      if (!slug) return;
      void publicGetCampaignBattle({ slug })
        .then(async (response: any) => {
          const hydratedCampaign = await hydrateBattleCampaignPosters(response?.data?.campaign || null);
          setCampaign(hydratedCampaign);
        })
        .catch(() => {
          // Ignore background refresh errors.
        });
    });

    return () => unsubscribe();
  }, [slug]);

  const hostName = useMemo(() => hostNameFromEmail(campaign?.hostEmail || ""), [campaign]);

  const shareLink = useMemo(() => {
    if (typeof window === "undefined" || !campaign || !myReferralCode) return "";
    return `${window.location.origin}/b/${encodeURIComponent(campaign.slug)}?ref=${encodeURIComponent(myReferralCode)}`;
  }, [campaign, myReferralCode]);

  async function ensureSignedIn(): Promise<boolean> {
    if (auth.currentUser) return true;
    try {
      await signInWithGoogle();
      return Boolean(auth.currentUser);
    } catch (error) {
      if (isPopupSignInCancellation(error)) return false;
      setErrorMessage(String((error as any)?.message || "Sign in failed."));
      return false;
    }
  }

  async function handleVote(optionId: string) {
    if (!campaign) return;

    const signedIn = await ensureSignedIn();
    if (!signedIn) return;

    setPendingOptionId(optionId);
    setErrorMessage("");

    try {
      await upsertCampaignMovieVote({
        campaignId: campaign.id,
        campaignMovieId: optionId,
        referredByCode: refCode || undefined,
      });

      const [battleResponse, profileResponse]: any = await Promise.all([
        publicGetCampaignBattle({ slug: campaign.slug }),
        getMyReferralProfile({}),
      ]);

      setCampaign(await hydrateBattleCampaignPosters(battleResponse?.data?.campaign || null));
      const nextCode = String(profileResponse?.data?.profile?.referralCode || "").trim().toUpperCase();
      setMyReferralCode(nextCode);
      setShareModalOpen(true);
    } catch (error) {
      setErrorMessage(String((error as any)?.message || "Could not submit vote."));
    } finally {
      setPendingOptionId(null);
    }
  }

  async function copyShareLink() {
    if (!shareLink) return;
    try {
      await navigator.clipboard.writeText(shareLink);
      alert("Share link copied!");
    } catch {
      alert(shareLink);
    }
  }

  if (loading) {
    return <p className="text-sm text-ink-soft">Loading campaign battle...</p>;
  }

  if (!campaign) {
    return <p className="rounded-xl border border-red-300/30 bg-red-900/20 p-3 text-sm text-red-200">{errorMessage || "Campaign not found."}</p>;
  }

  return (
    <>
      <div className="grid gap-4">
        <div className="rounded-2xl border border-line bg-paper p-5">
          <p className="text-xs font-semibold uppercase tracking-wide text-marquee">Host Invite</p>
          <h1 className="mt-2 font-display text-3xl font-semibold text-ink">{campaign.title}</h1>
          <p className="mt-2 text-sm text-ink-soft">
            {hostName} invited you to choose the next movie at {campaign.theaterName || "your local theater"}.
          </p>
        </div>

        <div className="rounded-2xl border border-line bg-paper p-5">
          <p className="text-xs font-semibold uppercase tracking-wide text-ink-faint">Squad Stakes</p>
          <p className="mt-2 text-sm text-ink-soft">
            If your pick wins, your squad unlocks early purchase access and priority seating windows.
          </p>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          {campaign.options.map((option) => {
            const isSelected = campaign.viewerVoteCampaignMovieId === option.id;
            const isPending = pendingOptionId === option.id;
            return (
              <article key={option.id} className="rounded-2xl border border-line bg-paper p-4">
                <div className="overflow-hidden rounded-xl border border-line bg-cream">
                  {option.posterUrl ? (
                    <img src={option.posterUrl} alt={`${option.title} poster`} className="aspect-[2/3] w-full object-cover" loading="lazy" />
                  ) : (
                    <div className="flex aspect-[2/3] items-center justify-center p-4 text-center text-sm text-ink-soft">{option.title}</div>
                  )}
                </div>
                <h2 className="mt-3 text-lg font-semibold text-ink">{option.title}</h2>
                <p className="mt-1 text-sm text-ink-soft">{option.voteCount} votes ({option.percentage}%)</p>
                <button
                  type="button"
                  onClick={() => handleVote(option.id)}
                  disabled={Boolean(pendingOptionId)}
                  className={`mt-3 w-full rounded-full border px-4 py-2.5 text-sm font-semibold transition-colors ${
                    isSelected
                      ? "border-emerald/60 bg-emerald/10 text-emerald"
                      : "border-marquee bg-marquee text-white hover:bg-marquee/90"
                  }`}
                >
                  {isPending ? "Saving..." : isSelected ? "Voted ✓" : `Vote for ${option.title}`}
                </button>
              </article>
            );
          })}
        </div>

        {errorMessage && <p className="rounded-xl border border-red-300/30 bg-red-900/20 p-3 text-sm text-red-200">{errorMessage}</p>}
      </div>

      {shareModalOpen && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-xl rounded-2xl border border-line bg-paper p-5 sm:p-6">
            <p className="text-xs font-semibold uppercase tracking-wide text-marquee">Share & Earn</p>
            <h3 className="mt-2 font-display text-2xl font-semibold text-ink">Vote locked in. Bring your friends.</h3>
            <p className="mt-3 text-sm text-ink-soft">
              Want 10% off your ticket? Invite 3 friends to vote using your personal link.
            </p>

            <div className="mt-4 rounded-xl border border-line bg-cream p-3 text-xs text-ink-soft break-all">{shareLink || "Preparing link..."}</div>

            <div className="mt-4 grid gap-2 sm:grid-cols-3">
              <a
                href={shareLink ? `https://wa.me/?text=${encodeURIComponent(`Vote in this movie battle: ${shareLink}`)}` : "#"}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center justify-center rounded-full border border-line px-3 py-2 text-sm font-semibold text-ink-soft hover:border-marquee hover:text-marquee"
              >
                WhatsApp
              </a>
              <a
                href={shareLink ? `sms:?&body=${encodeURIComponent(`Vote in this movie battle: ${shareLink}`)}` : "#"}
                className="inline-flex items-center justify-center rounded-full border border-line px-3 py-2 text-sm font-semibold text-ink-soft hover:border-marquee hover:text-marquee"
              >
                SMS
              </a>
              <button
                type="button"
                onClick={copyShareLink}
                className="inline-flex items-center justify-center rounded-full bg-marquee px-3 py-2 text-sm font-semibold text-white hover:bg-marquee/90"
              >
                Copy Link
              </button>
            </div>

            <button
              type="button"
              onClick={() => setShareModalOpen(false)}
              className="mt-4 w-full rounded-full border border-line px-4 py-2.5 text-sm font-semibold text-ink-soft hover:border-marquee hover:text-marquee"
            >
              Done
            </button>
          </div>
        </div>
      )}
    </>
  );
}
