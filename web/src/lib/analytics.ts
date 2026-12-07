const VOTE_ATTRIBUTION_STORAGE_KEY = "reelvotes:vote-attribution:v1";

type AttributionSnapshot = {
  source: string;
  medium: string;
  campaign: string;
  term: string;
  content: string;
  clickIdType: string;
  clickId: string;
  referrerHost: string;
  landingPath: string;
  capturedAt: number;
};

type StoredAttribution = {
  firstTouch: AttributionSnapshot;
  lastTouch: AttributionSnapshot;
};

type VoteTrackingDetails = {
  voteType: "campaign" | "showtime";
  voteAction?: "new" | "switch";
  campaignId?: string;
  campaignTitle?: string;
  campaignMovieId?: string;
  eventId?: string;
  screeningLabel?: string;
  movieTitle?: string;
  movieTitles?: string[];
};

function getStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function readStoredAttribution(): StoredAttribution | null {
  const storage = getStorage();
  if (!storage) return null;

  try {
    const raw = storage.getItem(VOTE_ATTRIBUTION_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as StoredAttribution;
  } catch {
    return null;
  }
}

function writeStoredAttribution(value: StoredAttribution) {
  const storage = getStorage();
  if (!storage) return;

  try {
    storage.setItem(VOTE_ATTRIBUTION_STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Ignore storage failures; vote tracking still works with direct page metadata.
  }
}

function normalizeValue(value: string | null | undefined): string {
  return String(value || "").trim();
}

function getReferrerHost(): string {
  if (typeof window === "undefined" || typeof document === "undefined") return "";

  try {
    if (!document.referrer) return "";
    const referrerUrl = new URL(document.referrer);
    if (referrerUrl.host === window.location.host) return "";
    return referrerUrl.hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function detectClickId(params: URLSearchParams): { clickIdType: string; clickId: string } {
  const clickIdKeys = ["gclid", "gbraid", "wbraid", "fbclid", "msclkid"] as const;
  for (const key of clickIdKeys) {
    const value = normalizeValue(params.get(key));
    if (value) return { clickIdType: key, clickId: value };
  }
  return { clickIdType: "", clickId: "" };
}

function deriveSource(clickIdType: string, referrerHost: string): string {
  if (clickIdType === "gclid" || clickIdType === "gbraid" || clickIdType === "wbraid") return "google";
  if (clickIdType === "fbclid") return "facebook";
  if (clickIdType === "msclkid") return "microsoft";
  if (referrerHost) return referrerHost;
  return "direct";
}

function deriveMedium(clickIdType: string, referrerHost: string): string {
  if (clickIdType) return "paid";
  if (referrerHost) return "referral";
  return "direct";
}

function buildAttributionSnapshot(existing: StoredAttribution | null): AttributionSnapshot | null {
  if (typeof window === "undefined") return null;

  const params = new URLSearchParams(window.location.search);
  const referrerHost = getReferrerHost();
  const { clickIdType, clickId } = detectClickId(params);

  const utmSource = normalizeValue(params.get("utm_source"));
  const utmMedium = normalizeValue(params.get("utm_medium"));
  const utmCampaign = normalizeValue(params.get("utm_campaign"));
  const utmTerm = normalizeValue(params.get("utm_term"));
  const utmContent = normalizeValue(params.get("utm_content"));

  const hasAttributionSignal = Boolean(
    utmSource || utmMedium || utmCampaign || utmTerm || utmContent || clickIdType || referrerHost || !existing,
  );
  if (!hasAttributionSignal) return null;

  return {
    source: utmSource || deriveSource(clickIdType, referrerHost),
    medium: utmMedium || deriveMedium(clickIdType, referrerHost),
    campaign: utmCampaign,
    term: utmTerm,
    content: utmContent,
    clickIdType,
    clickId,
    referrerHost,
    landingPath: `${window.location.pathname}${window.location.search}`,
    capturedAt: Date.now(),
  };
}

export function captureAttributionFromLocation(): StoredAttribution | null {
  const existing = readStoredAttribution();
  const nextSnapshot = buildAttributionSnapshot(existing);
  if (!nextSnapshot) return existing;

  const updated: StoredAttribution = existing
    ? { firstTouch: existing.firstTouch, lastTouch: nextSnapshot }
    : { firstTouch: nextSnapshot, lastTouch: nextSnapshot };

  writeStoredAttribution(updated);
  return updated;
}

function compactPayload(payload: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(payload).filter(([, value]) => value !== undefined && value !== null && value !== ""),
  );
}

export function trackVoteEvent(details: VoteTrackingDetails) {
  if (typeof window === "undefined") return;

  const attribution = captureAttributionFromLocation() || readStoredAttribution();
  const dataLayerWindow = window as Window & { dataLayer?: Record<string, unknown>[] };
  dataLayerWindow.dataLayer = dataLayerWindow.dataLayer || [];

  const movieTitles = (details.movieTitles || []).filter(Boolean);
  const primaryMovieTitle = normalizeValue(details.movieTitle) || movieTitles[0] || "";

  dataLayerWindow.dataLayer.push(compactPayload({
    event: "vote",
    vote_type: details.voteType,
    vote_action: details.voteAction || "new",
    campaign_id: details.campaignId,
    campaign_title: details.campaignTitle,
    campaign_movie_id: details.campaignMovieId,
    screening_event_id: details.eventId,
    screening_label: details.screeningLabel,
    movie_title: primaryMovieTitle,
    movie_titles: movieTitles.length > 0 ? movieTitles.join(" | ") : primaryMovieTitle,
    movie_count: movieTitles.length > 0 ? movieTitles.length : primaryMovieTitle ? 1 : undefined,
    page_path: `${window.location.pathname}${window.location.search}`,
    attribution_source: attribution?.lastTouch.source,
    attribution_medium: attribution?.lastTouch.medium,
    attribution_campaign: attribution?.lastTouch.campaign,
    attribution_term: attribution?.lastTouch.term,
    attribution_content: attribution?.lastTouch.content,
    attribution_click_id_type: attribution?.lastTouch.clickIdType,
    attribution_click_id: attribution?.lastTouch.clickId,
    attribution_referrer_host: attribution?.lastTouch.referrerHost,
    attribution_landing_path: attribution?.lastTouch.landingPath,
    first_touch_source: attribution?.firstTouch.source,
    first_touch_medium: attribution?.firstTouch.medium,
    first_touch_campaign: attribution?.firstTouch.campaign,
    first_touch_landing_path: attribution?.firstTouch.landingPath,
  }));
}