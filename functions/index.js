/**
 * Import function triggers from their respective submodules:
 *
 * const {onCall} = require("firebase-functions/v2/https");
 * const {onDocumentWritten} = require("firebase-functions/v2/firestore");
 *
 * See a full list of supported triggers at https://firebase.google.com/docs/functions
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const admin = require("firebase-admin");
const {setGlobalOptions} = require("firebase-functions");
const {onCall, onRequest, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {defineSecret, defineString} = require("firebase-functions/params");
const logger = require("firebase-functions/logger");

admin.initializeApp();
const db = admin.firestore();

// For cost control, you can set the maximum number of containers that can be
// running at the same time. This helps mitigate the impact of unexpected
// traffic spikes by instead downgrading performance. This limit is a
// per-function limit. You can override the limit for each function using the
// `maxInstances` option in the function's options, e.g.
// `onRequest({ maxInstances: 5 }, (req, res) => { ... })`.
// NOTE: setGlobalOptions does not apply to functions using the v1 API. V1
// functions should each use functions.runWith({ maxInstances: 10 }) instead.
// In the v1 API, each function can only serve one request per container, so
// this will be the maximum concurrent request count.
setGlobalOptions({ maxInstances: 10 });

// Eventbrite API configuration
const EVENTBRITE_API_KEY = "WNONNWI2KR5LLTQVMH7Y";
const EVENTBRITE_EVENT_ID = "1985653305489";
const RATE_LIMIT_WINDOW_MS = 15000;
const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || "";
const ELIMINATION_SCHEDULE = "0 2 * * *";
const ELIMINATION_TIMEZONE = "America/Los_Angeles";
const SCREENING_WORKFLOW_SWEEP_SCHEDULE = "every 15 minutes";
const SCREENING_WORKFLOW_TIMEZONE = "America/Los_Angeles";
const CAMPAIGN_NOTIFICATION_SWEEP_SCHEDULE = "every 15 minutes";
const CAMPAIGN_NOTIFICATION_TIMEZONE = "America/Los_Angeles";
const ELIMINATION_ENABLED_EVENT_IDS = new Set([]);
const DEFAULT_ELIMINATIONS_PER_NIGHT = 3;
const LEGACY_ANON_EMAIL_SUFFIX = "@reelvotes.local";
const EMAIL_OPTIONAL_EVENT_IDS = new Set([]);
const PRIVILEGED_ADMIN_EMAIL = "rt332@cornell.edu";
const TRANSITION_SWEEP_EMAIL = "rohan@reelvotes.com";
const CAMPAIGN_EDITOR_EMAIL = "rohan@reelvotes.com";
const POST_VOTE_EXPERIMENT_TEST_ID = "post_vote_invite_v1";
const ADMIN_EMAILS = new Set([
  "rt332@cornell.edu",
  "rohan@reelvotes.com",
  "moses@thenewparkway.com",
  "programming@thenewparkway.com",
  "nikki@thenewparkwaytheater.com",
]);

// Maps known admin/programmer emails to their theater's theater_key in the ReelSuccess index.
// Used as the authoritative fallback for My Theater when no Firestore theater_key is stored.
const ADMIN_EMAIL_THEATER_KEY_MAP = new Map([
  ["moses@thenewparkway.com", "PFR|The New Parkway Theater|Oakland, CA"],
  ["programming@thenewparkway.com", "PFR|The New Parkway Theater|Oakland, CA"],
  ["nikki@thenewparkwaytheater.com", "PFR|The New Parkway Theater|Oakland, CA"],
]);
// Some theaters are hard to resolve from just name + city. These hints provide
// an address query seed, but ZIP is still fetched live from geocoding APIs.
const REELSUCCESS_THEATER_ADDRESS_HINTS = new Map([
  ["PFR|The New Parkway Theater|Oakland, CA", "474 24th St, Oakland, CA"],
]);
const REELSUCCESS_THEATER_ZIP_FALLBACKS = new Map([
  ["PFR|The New Parkway Theater|Oakland, CA", "94612"],
]);
const REELSUCCESS_DATA_DIR = path.join(__dirname, "reelsuccess-data");
const REELSUCCESS_CALL_OPTIONS = {
  memory: "1GiB",
  timeoutSeconds: 120,
  cors: true,
};
let reelSuccessCache = {
  theaterIndex: null,
  theaterInsightsByKey: null,
  metadata: null,
};

const WORKFLOW_STATUS = Object.freeze({
  VOTING: "VOTING",
  LICENSING: "LICENSING",
  THEATER_APPROVAL: "THEATER_APPROVAL",
  PRESALE: "PRESALE",
  CONFIRMED: "CONFIRMED",
  CANCELLED: "CANCELLED",
  COMPLETED: "COMPLETED",
});

const TRANSITIONAL_WORKFLOW_STATES = new Set([
  WORKFLOW_STATUS.VOTING,
  WORKFLOW_STATUS.LICENSING,
  WORKFLOW_STATUS.THEATER_APPROVAL,
  WORKFLOW_STATUS.PRESALE,
  WORKFLOW_STATUS.CONFIRMED,
]);

const CAMPAIGN_REPLACEMENT_POLICY = Object.freeze({
  autoCarryInterestOnReplacement: true,
  autoCarryBackingOnReplacement: false,
  maxSupportersToCarry: 300,
});

// --- Reservation payments (Stripe) -----------------------------------------
// Secrets are placeholders until a Stripe account exists; any value not
// starting with "sk_" keeps the whole payment feature disabled and
// reservations behave exactly as before (no card required).
const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = defineSecret("STRIPE_WEBHOOK_SECRET");
const STRIPE_PUBLISHABLE_KEY = defineString("STRIPE_PUBLISHABLE_KEY", {default: ""});
const CENSUS_API_KEY = defineString("CENSUS_API_KEY", {default: "DEMO_KEY"});
const GEMINI_CITY_AFFINITY_API_KEY = defineSecret("GEMINI_CITY_AFFINITY_API_KEY");
const GEMINI_CITY_AFFINITY_MODEL = defineString("GEMINI_CITY_AFFINITY_MODEL", {default: "gemini-2.5-flash-lite"});
const RESERVATION_CURRENCY = "usd";
const MIN_CHARGEABLE_CENTS = 50; // Stripe minimum charge
const DEFAULT_MIN_PLEDGE_CENTS = 1500; // $15 default pledge floor
const MAX_PLEDGE_CENTS = 100000; // $1,000 sanity cap per pledge
const DEFAULT_LICENSING_FEE_CENTS = 30000; // $300 assumed licensing fee target
const CAMPAIGN_DEFAULT_BACKING_THRESHOLD = 20;
const CAMPAIGN_INTEREST_MULTIPLIER = 3;
const CITY_AFFINITY_SCHEMA_VERSION = "v1";
const CITY_AFFINITY_COLLECTION = "reelsuccess_city_affinity";

const CITY_AFFINITY_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    hometownAffinity: {type: "NUMBER"},
    castRepresentationAffinity: {type: "NUMBER"},
    thematicAffinity: {type: "NUMBER"},
    overallCityAffinity: {type: "NUMBER"},
    rationale: {type: "STRING"},
  },
  required: [
    "hometownAffinity",
    "castRepresentationAffinity",
    "thematicAffinity",
    "overallCityAffinity",
    "rationale",
  ],
};

function readJsonFileSafe(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new HttpsError("failed-precondition", `Missing ReelSuccess data file: ${path.basename(filePath)}`);
  }

  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

function loadReelSuccessIndexData() {
  const theaterIndexPath = path.join(REELSUCCESS_DATA_DIR, "theater_index.json");
  const metadataPath = path.join(REELSUCCESS_DATA_DIR, "metadata.json");

  if (!reelSuccessCache.theaterIndex) {
    reelSuccessCache.theaterIndex = readJsonFileSafe(theaterIndexPath);
  }
  if (!reelSuccessCache.metadata) {
    reelSuccessCache.metadata = readJsonFileSafe(metadataPath);
  }

  return {
    theaterIndex: reelSuccessCache.theaterIndex,
    metadata: reelSuccessCache.metadata,
  };
}

function loadReelSuccessInsightsData() {
  const theaterInsightsPath = path.join(REELSUCCESS_DATA_DIR, "theater_insights_by_key.json");

  if (!reelSuccessCache.theaterInsightsByKey) {
    if (fs.existsSync(theaterInsightsPath)) {
      reelSuccessCache.theaterInsightsByKey = readJsonFileSafe(theaterInsightsPath);
    } else {
      console.warn(`[reelSuccess] Missing optional insights file: ${path.basename(theaterInsightsPath)}. Falling back to profile-only insights.`);
      reelSuccessCache.theaterInsightsByKey = {};
    }
  }

  return {
    theaterInsightsByKey: reelSuccessCache.theaterInsightsByKey,
  };
}

function loadReelSuccessData() {
  const indexData = loadReelSuccessIndexData();
  const insightsData = loadReelSuccessInsightsData();

  return {
    theaterIndex: indexData.theaterIndex,
    metadata: indexData.metadata,
    theaterInsightsByKey: insightsData.theaterInsightsByKey,
  };
}

function sanitizePositiveInt(value, fallback, maxValue) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    return fallback;
  }
  const floored = Math.floor(n);
  return Math.min(floored, maxValue);
}

function normalizeSearchQuery(query) {
  return String(query || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function normalizeAlphaNumeric(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

const GENERIC_THEATER_SEARCH_TERMS = new Set([
  "the",
  "theater",
  "theatre",
  "cinema",
  "cinemas",
  "movie",
  "movies",
]);

function buildTheaterSearchTerms(query) {
  return normalizeSearchQuery(query)
    .split(" ")
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
    .filter((term) => !GENERIC_THEATER_SEARCH_TERMS.has(term));
}

function scoreTheaterQueryMatch(theater, rawQuery = "") {
  const query = normalizeSearchQuery(rawQuery);
  if (!query) return 1;

  const theaterName = String(theater?.theater_name || "");
  const theaterCity = String(theater?.city || "");
  const theaterState = String(theater?.state_abbr || "");
  const theaterCityState = String(theater?.theater_city_state || "");
  const theaterCode = String(theater?.theater_code || "");
  const theaterKey = String(theater?.theater_key || "");

  const haystackParts = [theaterName, theaterCityState, theaterCode, theaterCity, theaterState, theaterKey];
  const haystack = normalizeSearchQuery(haystackParts.join(" "));
  const compactHaystack = normalizeAlphaNumeric(haystackParts.join(" "));
  const compactQuery = normalizeAlphaNumeric(query);
  const terms = buildTheaterSearchTerms(query);

  let score = 0;

  const compactName = normalizeAlphaNumeric(theaterName);
  if (compactQuery && compactName === compactQuery) score += 240;
  if (query && normalizeSearchQuery(theaterName).includes(query)) score += 180;
  if (compactQuery && compactHaystack.includes(compactQuery)) score += 120;

  terms.forEach((term) => {
    const compactTerm = normalizeAlphaNumeric(term);
    if (!compactTerm) return;
    if (haystack.includes(term)) score += 45;
    if (compactHaystack.includes(compactTerm)) score += 25;
  });

  const allTermsMatch = terms.length > 0 && terms.every((term) => {
    const compactTerm = normalizeAlphaNumeric(term);
    return compactTerm && (haystack.includes(term) || compactHaystack.includes(compactTerm));
  });
  if (allTermsMatch) score += 90;

  return score;
}

function findBestTheaterMatch({theaterIndex = [], theaterName = "", city = "", state = "", cityState = ""} = {}) {
  const queryCore = normalizeSearchQuery([theaterName, cityState].filter(Boolean).join(" "));
  const fallbackQuery = normalizeSearchQuery([theaterName, city, state].filter(Boolean).join(" "));
  const query = queryCore || fallbackQuery;
  if (!query) return null;

  let best = null;
  let bestScore = 0;

  theaterIndex.forEach((row) => {
    let score = scoreTheaterQueryMatch(row, query);

    if (city && normalizeSearchQuery(String(row.city || "")).includes(normalizeSearchQuery(city))) {
      score += 30;
    }
    if (state && normalizeSearchQuery(String(row.state_abbr || "")).includes(normalizeSearchQuery(state))) {
      score += 20;
    }

    if (score > bestScore) {
      bestScore = score;
      best = row;
    }
  });

  return bestScore >= 90 ? best : null;
}

function tokenizeMeaningfulText(value) {
  const stopWords = new Set([
    "the", "theater", "theatre", "cinema", "cinemas", "movies", "movie",
    "films", "film", "screen", "screens", "plex", "mall", "center", "centre",
    "regal", "amc",
  ]);
  return String(value || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 4 && !stopWords.has(t));
}

function commonPrefixLength(a, b) {
  const min = Math.min(a.length, b.length);
  let i = 0;
  while (i < min && a[i] === b[i]) i++;
  return i;
}

function inferTheaterFromEmail(email, theaterIndex = []) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !normalizedEmail.includes("@")) return null;

  const [localPart, domainPart] = normalizedEmail.split("@");
  // Strip TLD so "thenewparkway.com" -> "thenewparkway"
  const domainRoot = normalizeAlphaNumeric(
    String(domainPart || "").split(".").slice(0, -1).join(""),
  );
  const emailHaystack = normalizeAlphaNumeric(`${localPart} ${domainRoot} ${normalizedEmail}`);

  const scoredMatches = theaterIndex.map((theater) => {
    const nameKey = normalizeAlphaNumeric(theater.theater_name);
    const cityKey = normalizeAlphaNumeric(theater.city || "");
    const nameTokens = tokenizeMeaningfulText(theater.theater_name);
    const cityTokens = tokenizeMeaningfulText(theater.city || "");

    let score = 0;

    // Full normalized name is a substring of the email haystack
    if (nameKey.length >= 6 && emailHaystack.includes(nameKey)) {
      score += 120 + Math.min(nameKey.length, 30);
    }

    // Long common prefix between domain root and theater name key
    // Catches "thenewparkway" matching "thenewparkwaytheater"
    if (domainRoot.length >= 6 && nameKey.length >= 6) {
      const prefixLen = commonPrefixLength(domainRoot, nameKey);
      if (prefixLen >= 6) {
        score += 40 + prefixLen * 4;
      }
    }

    // Each meaningful name token that appears as a substring in the email haystack
    let tokenHits = 0;
    let tokenScore = 0;
    for (const token of nameTokens) {
      if (token.length >= 5 && emailHaystack.includes(token)) {
        tokenHits++;
        tokenScore += 25 + Math.min(token.length, 12);
      }
    }
    if (tokenHits >= 2) {
      score += tokenScore + 25;
    } else if (tokenHits === 1) {
      score += tokenScore;
    }

    // City token in email
    for (const token of cityTokens) {
      if (token.length >= 5 && emailHaystack.includes(token)) {
        score += 15;
        break;
      }
    }
    if (cityKey.length >= 4 && emailHaystack.includes(cityKey)) {
      score += 10;
    }

    return {theater, score};
  })
  .filter((row) => row.score >= 30)
  .sort((a, b) => b.score - a.score);

  if (!scoredMatches.length) return null;

  const best = scoredMatches[0];
  const runnerUp = scoredMatches[1] || null;

  // Require a clear margin so we don't guess wrong
  if (runnerUp && best.score < runnerUp.score + 20) return null;

  return best.theater || null;
}
function tokenizeMeaningfulText(value) {
  const stopWords = new Set([
    "the", "theater", "theatre", "cinema", "cinemas", "movies", "movie",
    "films", "film", "screen", "screens", "plex", "mall", "center", "centre",
    "regal", "amc",
  ]);
  return String(value || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 4 && !stopWords.has(t));
}

function commonPrefixLength(a, b) {
  const min = Math.min(a.length, b.length);
  let i = 0;
  while (i < min && a[i] === b[i]) i++;
  return i;
}

function inferTheaterFromEmail(email, theaterIndex = []) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !normalizedEmail.includes("@")) return null;

  const [localPart, domainPart] = normalizedEmail.split("@");
  // domainRoot = everything before the TLD, e.g. "thenewparkway" from "thenewparkway.com"
  const domainRoot = normalizeAlphaNumeric(
    String(domainPart || "").split(".").slice(0, -1).join(""),
  );
  const emailHaystack = normalizeAlphaNumeric(`${localPart} ${domainRoot} ${normalizedEmail}`);

  const scoredMatches = theaterIndex.map((theater) => {
    const nameKey = normalizeAlphaNumeric(theater.theater_name);
    const cityKey = normalizeAlphaNumeric(theater.city || "");
    const nameTokens = tokenizeMeaningfulText(theater.theater_name);
    const cityTokens = tokenizeMeaningfulText(theater.city || "");

    let score = 0;

    // Full normalized name is a substring of the email haystack — very strong
    if (nameKey.length >= 6 && emailHaystack.includes(nameKey)) {
      score += 120 + Math.min(nameKey.length, 30);
    }

    // Long common prefix between domain root and theater name key
    // Catches "thenewparkway" ↔ "thenewparkwaytheater"
    if (domainRoot.length >= 6 && nameKey.length >= 6) {
      const prefixLen = commonPrefixLength(domainRoot, nameKey);
      if (prefixLen >= 6) {
        score += 40 + prefixLen * 4;
      }
    }

    // Each meaningful name token that appears as a substring in the email haystack
    let tokenHits = 0;
    let tokenScore = 0;
    for (const token of nameTokens) {
      if (token.length >= 5 && emailHaystack.includes(token)) {
        tokenHits++;
        tokenScore += 25 + Math.min(token.length, 12);
      }
    }
    if (tokenHits >= 2) {
      score += tokenScore + 25;
    } else if (tokenHits === 1) {
      score += tokenScore;
    }

    // City token in email
    for (const token of cityTokens) {
      if (token.length >= 5 && emailHaystack.includes(token)) {
        score += 15;
        break;
      }
    }
    if (cityKey.length >= 4 && emailHaystack.includes(cityKey)) {
      score += 10;
    }

    return {theater, score};
  })
  .filter((row) => row.score >= 30)
  .sort((a, b) => b.score - a.score);

  if (!scoredMatches.length) return null;

  const best = scoredMatches[0];
  const runnerUp = scoredMatches[1] || null;

  // Require a clear margin so we don't guess wrong
  if (runnerUp && best.score < runnerUp.score + 20) return null;

  return best.theater || null;
}

function sanitizeTheaterKey(value) {
  const theaterKey = String(value || "").trim();
  if (!theaterKey) {
    throw new HttpsError("invalid-argument", "theaterKey is required.");
  }
  return theaterKey;
}

function requiresEmailForEvent(eventId, eventData = {}) {
  if (typeof eventData.requireEmail === "boolean") {
    return eventData.requireEmail;
  }
  return !EMAIL_OPTIONAL_EVENT_IDS.has(eventId);
}

function isEliminationEnabledForEvent(eventId, eventData = {}) {
  return eventData.eliminationEnabled === true || ELIMINATION_ENABLED_EVENT_IDS.has(eventId);
}

function getEliminationsPerNight(eventData = {}) {
  const configured = Number(eventData.eliminationsPerNight);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured);
  }
  return DEFAULT_ELIMINATIONS_PER_NIGHT;
}

function isLikelyRealEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return !normalized.endsWith(LEGACY_ANON_EMAIL_SUFFIX);
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function normalizeAccessRole(value) {
  const role = String(value || "").trim().toLowerCase();
  if (role === "super_admin" || role === "admin") return "super_admin";
  if (role === "theater_user" || role === "theater") return "theater_user";
  return "none";
}

function sanitizeBusinessDate(value) {
  const businessDate = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
    throw new HttpsError("invalid-argument", "businessDate must be YYYY-MM-DD.");
  }
  return businessDate;
}

function sanitizePdfFileName(fileName) {
  const raw = String(fileName || "").trim();
  if (!raw) {
    throw new HttpsError("invalid-argument", "fileName is required.");
  }
  if (!raw.toLowerCase().endsWith(".pdf")) {
    throw new HttpsError("invalid-argument", "Only PDF uploads are supported.");
  }

  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 120);

  if (!cleaned || !cleaned.toLowerCase().endsWith(".pdf")) {
    throw new HttpsError("invalid-argument", "Invalid PDF file name.");
  }

  return cleaned;
}

function toTheaterId(value) {
  const theaterId = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

  if (!theaterId) {
    throw new HttpsError("invalid-argument", "A valid theater identifier is required.");
  }

  return theaterId;
}

function isAdminToken(token = {}) {
  const role = normalizeAccessRole(token.role);
  return token.admin === true || role === "super_admin";
}

function getRequestIdentity(request) {
  const token = request.auth?.token || {};
  const uid = request.auth?.uid || null;
  const authEmail = normalizeEmail(token.email);
  const providedEmail = normalizeEmail(request.data?.adminEmail || request.data?.email);
  const email = authEmail || providedEmail;
  return {uid, token, email};
}

async function assertReelSuccessRequester(request, {requireAuth = true} = {}) {
  const identity = getRequestIdentity(request);
  if (requireAuth && !identity.uid) {
    throw new HttpsError("unauthenticated", "Sign in is required.");
  }

  const accessData = identity.email ? await getReelSuccessAccessData(identity.email) : null;
  const normalizedRole = normalizeAccessRole(accessData?.role);
  const hasExplicitAccess = identity.email
    ? (ADMIN_EMAILS.has(identity.email) || (accessData && accessData.enabled !== false && normalizedRole !== "none"))
    : false;

  if (!hasExplicitAccess && !isAdminToken(identity.token)) {
    throw new HttpsError("permission-denied", "ReelSuccess access denied.");
  }

  const tokenTheaterKey = String(identity.token?.theaterKey || identity.token?.theater_key || "").trim();
  const accessTheaterKey = String(accessData?.theater_key || accessData?.theaterKey || "").trim();
  const theaterKey = tokenTheaterKey || accessTheaterKey;

  const tokenTheaterId = String(identity.token?.theaterId || "").trim();
  const accessTheaterId = String(accessData?.theater_id || "").trim();
  const theaterId = tokenTheaterId || accessTheaterId || (theaterKey ? toTheaterId(theaterKey) : "");

  const isAdmin = isAdminToken(identity.token)
    || ADMIN_EMAILS.has(identity.email)
    || normalizeAccessRole(accessData?.role) === "super_admin";

  return {
    uid: identity.uid,
    email: identity.email,
    token: identity.token,
    accessData,
    isAdmin,
    theaterKey,
    theaterId,
  };
}

function assertTheaterScope(ctx, requestedTheaterKey) {
  const theaterKey = sanitizeTheaterKey(requestedTheaterKey);
  const theaterId = toTheaterId(theaterKey);

  if (!ctx.isAdmin && ctx.theaterId !== theaterId) {
    throw new HttpsError("permission-denied", "You are not allowed to access this theater.");
  }

  return {theaterKey, theaterId};
}

function assertAdminEmail(email) {
  const normalizedEmail = normalizeEmail(email);
  if (!ADMIN_EMAILS.has(normalizedEmail)) {
    throw new HttpsError("permission-denied", "Admin access denied.");
  }
  return normalizedEmail;
}

function assertPrivilegedAdminEmail(email, actionName = "this action") {
  const normalizedEmail = assertAdminEmail(email);
  if (normalizedEmail !== PRIVILEGED_ADMIN_EMAIL) {
    throw new HttpsError("permission-denied", `Only ${PRIVILEGED_ADMIN_EMAIL} can ${actionName}.`);
  }
  return normalizedEmail;
}

function sanitizeAbVariant(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (normalized === "control_a" || normalized === "variant_b") {
    return normalized;
  }
  throw new HttpsError("invalid-argument", "variant must be control_a or variant_b.");
}

function sanitizeAbEventName(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (["impression", "invite_click", "dismiss"].includes(normalized)) {
    return normalized;
  }
  throw new HttpsError("invalid-argument", "eventName is invalid for this experiment.");
}

function toTimestampMs(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") {
    const ms = value.toMillis();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value.toDate === "function") {
    const dateValue = value.toDate();
    return dateValue instanceof Date ? dateValue.getTime() : 0;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.getTime() : 0;
  }
  return 0;
}

function safeRatio(numerator, denominator) {
  const n = Number(numerator || 0);
  const d = Number(denominator || 0);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return 0;
  return Number((n / d).toFixed(4));
}

exports.logPostVoteExperimentEvent = onCall(async (request) => {
  const variant = sanitizeAbVariant(request.data?.variant);
  const eventName = sanitizeAbEventName(request.data?.eventName);
  const campaignId = sanitizeTextField(request.data?.campaignId, {required: true, maxLength: 120});
  const tokenEmail = normalizeEmail(request.auth?.token?.email || "");
  const userAgent = String(request.rawRequest?.headers?.["user-agent"] || "").slice(0, 500);

  await db.collection("ab_test_events").add({
    test_id: POST_VOTE_EXPERIMENT_TEST_ID,
    variant,
    event_name: eventName,
    campaign_id: campaignId,
    uid: String(request.auth?.uid || "").trim() || null,
    email: tokenEmail || null,
    user_agent: userAgent || null,
    created_at: admin.firestore.FieldValue.serverTimestamp(),
  });

  return {ok: true};
});

exports.getPostVoteExperimentMetrics = onCall(async (request) => {
  const authEmail = normalizeEmail(request.auth?.token?.email || request.data?.adminEmail || "");
  assertAdminEmail(authEmail);

  const sinceDaysRaw = Number(request.data?.sinceDays || 30);
  const sinceDays = Number.isFinite(sinceDaysRaw) && sinceDaysRaw > 0
    ? Math.min(Math.floor(sinceDaysRaw), 3650)
    : 30;
  const cutoffMs = Date.now() - sinceDays * 24 * 60 * 60 * 1000;

  const eventsSnap = await db.collection("ab_test_events")
    .where("test_id", "==", POST_VOTE_EXPERIMENT_TEST_ID)
    .get();

  const bucket = {
    control_a: {impression: 0, invite_click: 0, dismiss: 0},
    variant_b: {impression: 0, invite_click: 0, dismiss: 0},
  };
  let scanned = 0;

  eventsSnap.docs.forEach((docSnap) => {
    const row = docSnap.data() || {};
    const createdAtMs = toTimestampMs(row.created_at);
    if (createdAtMs && createdAtMs < cutoffMs) return;

    const variant = String(row.variant || "").trim().toLowerCase();
    const eventName = String(row.event_name || "").trim().toLowerCase();
    if (!bucket[variant]) return;
    if (!Object.prototype.hasOwnProperty.call(bucket[variant], eventName)) return;

    bucket[variant][eventName] += 1;
    scanned += 1;
  });

  const control = bucket.control_a;
  const variant = bucket.variant_b;

  const summary = {
    testId: POST_VOTE_EXPERIMENT_TEST_ID,
    sinceDays,
    scannedEvents: scanned,
    totals: {
      impressions: control.impression + variant.impression,
      inviteClicks: control.invite_click + variant.invite_click,
      dismisses: control.dismiss + variant.dismiss,
    },
    variants: {
      control_a: {
        ...control,
        inviteClickRate: safeRatio(control.invite_click, control.impression),
        dismissRate: safeRatio(control.dismiss, control.impression),
      },
      variant_b: {
        ...variant,
        inviteClickRate: safeRatio(variant.invite_click, variant.impression),
        dismissRate: safeRatio(variant.dismiss, variant.impression),
      },
    },
    lift: {
      inviteClickRateDelta: Number((
        safeRatio(variant.invite_click, variant.impression) -
        safeRatio(control.invite_click, control.impression)
      ).toFixed(4)),
      inviteClickRateDeltaPct: Number((
        safeRatio(
          safeRatio(variant.invite_click, variant.impression) - safeRatio(control.invite_click, control.impression),
          Math.max(safeRatio(control.invite_click, control.impression), 0.0001),
        ) * 100
      ).toFixed(2)),
    },
  };

  return {ok: true, summary};
});

async function hasReelSuccessAccess(email) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    return false;
  }

  if (ADMIN_EMAILS.has(normalizedEmail)) {
    return true;
  }

  const accessData = await getReelSuccessAccessData(normalizedEmail);
  if (!accessData) return false;
  return accessData.enabled !== false;
}

async function getReelSuccessAccessData(email) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    return null;
  }

  const theaterUserDoc = await db.collection("theaterUsers").doc(normalizedEmail).get();
  if (theaterUserDoc.exists) {
    const row = theaterUserDoc.data() || {};
    const normalizedRole = normalizeAccessRole(row.role);
    const inferredRole = normalizedRole !== "none"
      ? normalizedRole
      : ((row.theater_key || row.theaterKey || row.theater_id || row.theaterId) ? "theater_user" : "none");
    return {
      ...row,
      email: row.email || normalizedEmail,
      role: inferredRole,
      theater_key: row.theater_key || row.theaterKey || "",
      theater_id: row.theater_id || row.theaterId || "",
      enabled: row.active !== false && row.enabled !== false,
      source: "theaterUsers",
    };
  }

  const accessDoc = await db.collection("reelsuccess_access").doc("users").collection("allowed").doc(normalizedEmail).get();
  if (!accessDoc.exists) {
    return null;
  }

  const row = accessDoc.data() || {};
  const normalizedRole = normalizeAccessRole(row.role);
  const inferredRole = normalizedRole !== "none"
    ? normalizedRole
    : ((row.theater_key || row.theaterKey || row.theater_id || row.theaterId) ? "theater_user" : "none");
  return {
    ...row,
    email: row.email || normalizedEmail,
    role: inferredRole,
    theater_key: row.theater_key || row.theaterKey || "",
    theater_id: row.theater_id || row.theaterId || "",
    enabled: row.enabled !== false,
    source: "reelsuccess_access",
  };
}

function buildReelSuccessClaims({email, accessData, existingClaims = {}}) {
  const role = ADMIN_EMAILS.has(email)
    ? "super_admin"
    : normalizeAccessRole(accessData?.role);

  const nextClaims = {
    ...existingClaims,
  };

  if (role === "super_admin") {
    nextClaims.role = "super_admin";
    nextClaims.admin = true;
    delete nextClaims.theaterId;
    delete nextClaims.theaterKey;
    return nextClaims;
  }

  let theaterKey = String(accessData?.theater_key || accessData?.theaterKey || "").trim();
  let theaterIdFromAccess = String(accessData?.theater_id || accessData?.theaterId || "").trim();

  if (!theaterKey && !theaterIdFromAccess) {
    const {theaterIndex} = loadReelSuccessIndexData();
    const inferredTheater = inferTheaterFromEmail(email, theaterIndex);
    theaterKey = String(inferredTheater?.theater_key || "").trim();
  }

  const theaterId = theaterIdFromAccess || (theaterKey ? toTheaterId(theaterKey) : "");

  if (!theaterId) {
    throw new HttpsError(
      "failed-precondition",
      "No theater mapping found for this account. Add theaterKey/theaterId in theaterUsers.",
    );
  }

  nextClaims.role = "theater_user";
  nextClaims.admin = false;
  nextClaims.theaterId = theaterId;
  if (theaterKey) {
    nextClaims.theaterKey = theaterKey;
  } else {
    delete nextClaims.theaterKey;
  }
  return nextClaims;
}

async function assertReelSuccessAccess(email) {
  const normalizedEmail = normalizeEmail(email);
  const allowed = await hasReelSuccessAccess(normalizedEmail);
  if (!allowed) {
    throw new HttpsError("permission-denied", "ReelSuccess access denied.");
  }
  return normalizedEmail;
}

function normalizeMovieTitle(movieTitle) {
  return String(movieTitle || "")
    .trim()
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ");
}

function normalizeMovieTitleLoose(movieTitle) {
  return normalizeMovieTitle(movieTitle)
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(the|a|an)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeMovieTitleCompact(movieTitle) {
  return normalizeMovieTitle(movieTitle)
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

function normalizeCityStateCacheKey(city, state) {
  const cleanCity = String(city || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const cleanState = String(state || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  return [cleanCity, cleanState].filter(Boolean).join(", ");
}

function clamp01Number(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

function parseAffinityRationale(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 320);
}

function normalizeAffinityPayload(raw = {}) {
  const normalized = {
    hometownAffinity: clamp01Number(raw.hometownAffinity),
    castRepresentationAffinity: clamp01Number(raw.castRepresentationAffinity),
    thematicAffinity: clamp01Number(raw.thematicAffinity),
    overallCityAffinity: clamp01Number(raw.overallCityAffinity),
    rationale: parseAffinityRationale(raw.rationale),
  };

  if (!normalized.rationale) {
    normalized.rationale = "Deterministic fallback: insufficient structured local evidence for a stronger city-affinity claim.";
  }

  return normalized;
}

function buildDeterministicCityAffinityFallback({movie = {}, city = "", state = "", theaterName = "", venueType = ""} = {}) {
  const overview = String(movie.overview || "").toLowerCase();
  const genres = Array.isArray(movie.genres) ? movie.genres.map((v) => String(v || "").toLowerCase()) : [];
  const keywords = Array.isArray(movie.keywords) ? movie.keywords.map((v) => String(v || "").toLowerCase()) : [];
  const directorNames = Array.isArray(movie.directors) ? movie.directors.map((v) => String(v || "").toLowerCase()) : [];
  const castNames = Array.isArray(movie.cast) ? movie.cast.map((v) => String(v || "").toLowerCase()) : [];
  const cityTokens = [String(city || "").toLowerCase(), String(state || "").toLowerCase(), String(theaterName || "").toLowerCase()].filter(Boolean);

  const combinedTags = [...genres, ...keywords, overview].filter(Boolean).join(" | ");
  const hasLocalMention = cityTokens.some((token) => token && combinedTags.includes(token));
  const hasActivistTheme = /(anti capitalist|anticapitalist|labor|working class|union|activism|social justice|resistance|movement|community|identity|diaspora|cult|repertory|arthouse|art house)/.test(combinedTags);
  const hasStrongPeopleSignals = directorNames.length > 0 || castNames.length >= 5;
  const venueBoost = /community|repertory|independent/.test(String(venueType || "").toLowerCase()) ? 0.1 : 0;

  const hometownAffinity = hasLocalMention ? 0.65 : 0.15;
  const castRepresentationAffinity = hasStrongPeopleSignals ? 0.5 : 0.25;
  const thematicAffinity = hasActivistTheme ? 0.7 : 0.2;
  const overallCityAffinity = clamp01Number(
    (hometownAffinity * 0.42) +
    (castRepresentationAffinity * 0.33) +
    (thematicAffinity * 0.25) +
    venueBoost,
  );

  return normalizeAffinityPayload({
    hometownAffinity,
    castRepresentationAffinity,
    thematicAffinity,
    overallCityAffinity,
    rationale: "Deterministic fallback derived from metadata tags, synopsis keywords, and venue profile alignment.",
  });
}

function buildCityAffinityPrompt({movie = {}, city = "", state = "", theaterName = "", venueType = ""} = {}) {
  const movieTitle = String(movie.title || "").trim();
  const releaseYear = String(movie.releaseYear || "").trim();
  const overview = String(movie.overview || "").trim();
  const genres = Array.isArray(movie.genres) ? movie.genres.slice(0, 12) : [];
  const keywords = Array.isArray(movie.keywords) ? movie.keywords.slice(0, 24) : [];
  const directors = Array.isArray(movie.directors) ? movie.directors.slice(0, 5) : [];
  const cast = Array.isArray(movie.cast) ? movie.cast.slice(0, 10) : [];
  const originalLanguage = String(movie.originalLanguage || "").trim();
  const productionCountries = Array.isArray(movie.productionCountries) ? movie.productionCountries.slice(0, 8) : [];

  return [
    "You are scoring movie-to-city cultural affinity for theatrical programming.",
    "Return strict JSON only that follows the provided schema.",
    "Use bounded scores from 0.0 to 1.0.",
    "Scoring dimensions:",
    "- hometownAffinity: director/writer/production roots tied to city/metro/sub-region.",
    "- castRepresentationAffinity: cast/creative representation fit for local audience and venue profile.",
    "- thematicAffinity: themes like anti-capitalism, labor/class critique, activism, cultural identity, cult/repertory appeal.",
    "- overallCityAffinity: composite local affinity score.",
    "Movie metadata:",
    JSON.stringify({
      title: movieTitle,
      releaseYear,
      overview,
      genres,
      keywords,
      directors,
      cast,
      originalLanguage,
      productionCountries,
    }),
    "Target context:",
    JSON.stringify({
      city,
      state,
      theaterName,
      venueType,
    }),
    "Keep rationale concise (1-2 short sentences).",
  ].join("\n");
}

async function callGeminiCityAffinity({apiKey, model, prompt}) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [{text: prompt}],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: CITY_AFFINITY_RESPONSE_SCHEMA,
        temperature: 0.2,
        maxOutputTokens: 600,
      },
    }),
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    const preview = String(bodyText || "").slice(0, 240).replace(/\s+/g, " ").trim();
    throw new Error(`Gemini city-affinity request failed (${response.status})${preview ? `: ${preview}` : "."}`);
  }

  const payload = await response.json();
  const candidate = Array.isArray(payload?.candidates) ? payload.candidates[0] : null;
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const textPart = parts.find((part) => typeof part?.text === "string") || null;
  if (!textPart || !String(textPart.text || "").trim()) {
    throw new Error("Gemini city-affinity response did not contain JSON text output.");
  }

  let parsed = null;
  try {
    parsed = JSON.parse(String(textPart.text));
  } catch {
    throw new Error("Gemini city-affinity JSON parse failed.");
  }

  return normalizeAffinityPayload(parsed || {});
}

const EVENT_ALLOWED_MOVIES = new Map([
  ["np-2026-05-26-1830", [
    "Back to the Future",
    "Jurassic Park",
    "Blade Runner",
    "In The Mood For Love",
    "Mean Girls",
    "Bring It On",
    "The Notebook",
    "Blade",
    "Battle Royale",
    "Mad Max: Fury Road",
  ]],
  ["np-2026-06-01-1830", [
    "Donnie Darko",
    "Brazil",
    "Soylent Green",
    "A Clockwork Orange",
    "THX1138",
    "The Man Who Fell to Earth",
    "12 Monkeys",
    "Invasion of the Body Snatchers",
    "Videodrome",
    "Nausicaa of the Valley of the Wind",
  ]],
  ["np-2026-06-08-1830", [
    "Hereditary",
    "The Lighthouse",
    "Climax",
    "Under the Skin",
    "The Green Knight",
    "Pearl",
    "Bodies Bodies Bodies",
    "Love Lies Bleeding",
    "Ex Machina",
    "Good Time",
  ]],
  ["np-2026-06-15-1830", [
    "Children of Men",
    "War of the Worlds",
    "Serenity",
    "Vanilla Sky",
    "Star Trek (2009)",
    "V For Vendetta",
    "Slither",
    "Zombieland",
    "28 Days Later",
    "Cloverfield",
  ]],
]);

function getAllowedMovieLookupForEvent(eventId) {
  return new Map(
    (EVENT_ALLOWED_MOVIES.get(eventId) || [])
      .map((title) => [normalizeMovieTitle(title), title]),
  );
}

// Cache for attendees
let attendeesCache = null;
let cacheTimestamp = null;
const CACHE_DURATION = 3600000; // 1 hour in milliseconds

// Fetch attendees from Eventbrite API
async function fetchEventbriteAttendees() {
  // Check if cache is still valid
  if (attendeesCache && cacheTimestamp && (Date.now() - cacheTimestamp) < CACHE_DURATION) {
    logger.info("Using cached attendees list");
    return attendeesCache;
  }

  try {
    logger.info("Fetching attendees from Eventbrite API");
    
    const response = await fetch(
      `https://www.eventbriteapi.com/v3/events/${EVENTBRITE_EVENT_ID}/attendees/`,
      {
        headers: {
          "Authorization": `Bearer ${EVENTBRITE_API_KEY}`
        }
      }
    );

    if (!response.ok) {
      throw new Error(`Eventbrite API error: ${response.status}`);
    }

    const data = await response.json();
    const attendees = data.attendees || [];
    
    // Extract and normalize emails
    attendeesCache = attendees
      .filter(a => a.email)
      .map(a => a.email.toLowerCase());
    
    cacheTimestamp = Date.now();
    logger.info(`Cached ${attendeesCache.length} attendees`);
    
    return attendeesCache;
  } catch (error) {
    logger.error("Error fetching Eventbrite attendees:", error);
    throw error;
  }
}

// Cloud Function to validate email against Eventbrite attendees
exports.validateEventbriteEmail = onCall(async (request) => {
  const email = request.data.email?.toLowerCase();
  
  if (!email) {
    throw new Error("Email is required");
  }

  try {
    const attendees = await fetchEventbriteAttendees();
    
    if (attendees.includes(email)) {
      return { valid: true, message: "Email verified!" };
    } else {
      return { valid: false, message: "Email not found in attendee list. Please use the email from your Eventbrite ticket." };
    }
  } catch (error) {
    logger.error("Validation error:", error);
    throw new Error("Unable to validate email at this time. Please try again.");
  }
});

function hashValue(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function sanitizeEventId(eventId) {
  const normalizedEventId = String(eventId || "").trim();
  if (!normalizedEventId || normalizedEventId.length > 100) {
    throw new HttpsError("invalid-argument", "A valid eventId is required.");
  }
  return normalizedEventId;
}

function sanitizeMovieTitle(movieTitle) {
  const normalizedMovieTitle = String(movieTitle || "").trim();
  if (!normalizedMovieTitle || normalizedMovieTitle.length > 200) {
    throw new HttpsError("invalid-argument", "A valid movie title is required.");
  }
  return normalizedMovieTitle;
}

function buildMovieChatKey(movieTitle) {
  const normalized = normalizeMovieTitleLoose(movieTitle)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);

  if (!normalized) {
    throw new HttpsError("invalid-argument", "Unable to build a valid movie chat room key.");
  }

  return normalized;
}

function buildMovieChatThreadId(movieTitle) {
  return `movie__${buildMovieChatKey(movieTitle)}`;
}

function sanitizeMovieChatThreadId(threadId) {
  const normalizedThreadId = String(threadId || "").trim();
  if (!/^movie__[a-z0-9-]{2,120}$/.test(normalizedThreadId)) {
    throw new HttpsError("invalid-argument", "Invalid movie chat room id.");
  }
  return normalizedThreadId;
}

function normalizeRoomCode(roomCode) {
  return String(roomCode || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function sanitizeRoomCode(roomCode) {
  const normalizedCode = normalizeRoomCode(roomCode);
  if (normalizedCode.length < 4 || normalizedCode.length > 32) {
    throw new HttpsError("invalid-argument", "Room code must be 4-32 letters or numbers.");
  }
  return normalizedCode;
}

function sanitizeParticipantId(participantId) {
  const normalizedParticipantId = String(participantId || "").trim();
  if (!/^[a-z0-9_-]{8,120}$/i.test(normalizedParticipantId)) {
    throw new HttpsError("invalid-argument", "Invalid chat participant id.");
  }
  return normalizedParticipantId;
}

function sanitizeCampaignId(campaignId) {
  return sanitizeTextField(campaignId, {required: true, maxLength: 120});
}

function sanitizeOptionalCampaignMovieId(campaignMovieId) {
  const normalized = sanitizeTextField(campaignMovieId, {required: false, maxLength: 120});
  return normalized || null;
}

function buildCampaignDiscussionThreadId(campaignId) {
  const normalized = String(campaignId || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 100);
  if (!normalized) {
    throw new HttpsError("invalid-argument", "A valid campaignId is required.");
  }
  return `campaign_${normalized}`;
}

function sanitizeMovieTitles(movieTitlesInput) {
  const rawTitles = Array.isArray(movieTitlesInput)
    ? movieTitlesInput
    : movieTitlesInput == null
      ? []
      : [movieTitlesInput];

  const deduped = [];
  const seen = new Set();

  rawTitles.forEach((title) => {
    const sanitized = sanitizeMovieTitle(title);
    const key = normalizeMovieTitle(sanitized);
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(sanitized);
    }
  });

  if (deduped.length === 0) {
    throw new HttpsError("invalid-argument", "Select at least one movie before submitting.");
  }

  if (deduped.length > 20) {
    throw new HttpsError("invalid-argument", "You can submit up to 20 movies per ballot.");
  }

  return deduped;
}

function sanitizeOptionalMovieTitles(movieTitlesInput) {
  if (movieTitlesInput == null) {
    return [];
  }

  const rawTitles = Array.isArray(movieTitlesInput)
    ? movieTitlesInput
    : [movieTitlesInput];

  if (rawTitles.length === 0) {
    return [];
  }

  const deduped = [];
  const seen = new Set();

  rawTitles.forEach((title) => {
    const normalizedMovieTitle = String(title || "").trim();
    if (!normalizedMovieTitle) {
      return;
    }
    if (normalizedMovieTitle.length > 200) {
      throw new HttpsError("invalid-argument", "Movie titles must be 200 characters or fewer.");
    }

    const key = normalizeMovieTitle(normalizedMovieTitle);
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(normalizedMovieTitle);
    }
  });

  if (deduped.length > 20) {
    throw new HttpsError("invalid-argument", "You can preload up to 20 movies per event.");
  }

  return deduped;
}

async function deleteCollectionDocuments(collectionRef, batchSize = 400) {
  let deletedCount = 0;

  while (true) {
    const snapshot = await collectionRef.limit(batchSize).get();
    if (snapshot.empty) {
      break;
    }

    const batch = db.batch();
    snapshot.docs.forEach((docSnapshot) => {
      batch.delete(docSnapshot.ref);
    });
    await batch.commit();

    deletedCount += snapshot.size;

    if (snapshot.size < batchSize) {
      break;
    }
  }

  return deletedCount;
}

function sanitizeVoteStatus(voteStatusInput) {
  const normalizedVoteStatus = String(voteStatusInput || "not-started").trim().toLowerCase();
  if (!["not-started", "live", "ended"].includes(normalizedVoteStatus)) {
    throw new HttpsError("invalid-argument", "voteStatus must be 'not-started', 'live', or 'ended'.");
  }
  return normalizedVoteStatus;
}

function deriveWorkflowStatus(eventData = {}) {
  const configured = String(eventData.workflowStatus || "").trim().toUpperCase();
  if (Object.values(WORKFLOW_STATUS).includes(configured)) {
    return configured;
  }

  const voteStatus = sanitizeVoteStatus(eventData.voteStatus);
  return voteStatus === "ended" ? WORKFLOW_STATUS.LICENSING : WORKFLOW_STATUS.VOTING;
}

function toDateOrNull(value) {
  if (!value) return null;

  if (typeof value.toDate === "function") {
    const dateValue = value.toDate();
    if (dateValue instanceof Date && !Number.isNaN(dateValue.getTime())) {
      return dateValue;
    }
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value;
  }

  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }

  return null;
}

function hasReached(deadline, now) {
  const dateValue = toDateOrNull(deadline);
  return Boolean(dateValue && dateValue.getTime() <= now.getTime());
}

function toNumberOrZero(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function addDays(dateValue, days) {
  const next = new Date(dateValue.getTime());
  next.setDate(next.getDate() + Number(days || 0));
  return next;
}

function buildInitialWorkflowFields(voteStatusInput, now = new Date()) {
  const voteStatus = sanitizeVoteStatus(voteStatusInput);
  const workflowStatus = voteStatus === "ended" ? WORKFLOW_STATUS.LICENSING : WORKFLOW_STATUS.VOTING;
  const workflow = {
    workflowStatus,
    workflowUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
    [`stateTimestamps.${workflowStatus}`]: admin.firestore.FieldValue.serverTimestamp(),
  };

  if (voteStatus === "live") {
    workflow.voteStartedAt = now;
    workflow.voteEndsAt = addDays(now, 7);
  }

  return workflow;
}

function getWorkflowTransition(eventData = {}, now = new Date()) {
  const currentState = deriveWorkflowStatus(eventData);
  const update = {
    workflowUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
    updated_by: "workflow-bot",
  };

  if (currentState === WORKFLOW_STATUS.VOTING) {
    const voteEnded = sanitizeVoteStatus(eventData.voteStatus) === "ended";
    if (voteEnded || hasReached(eventData.voteEndsAt, now)) {
      return {
        nextState: WORKFLOW_STATUS.LICENSING,
        update: {
          ...update,
          voteStatus: "ended",
          voteWindowLabel: buildVoteWindowLabel("ended"),
        },
        reason: "voting-window-ended",
      };
    }
  }

  if (currentState === WORKFLOW_STATUS.LICENSING) {
    const licensingApproved = eventData.licensingApproved === true
      || eventData?.licensing?.approved === true;
    const licensingDenied = eventData.licensingApproved === false
      || eventData?.licensing?.approved === false;

    if (licensingApproved) {
      return {
        nextState: WORKFLOW_STATUS.THEATER_APPROVAL,
        update,
        reason: "licensing-approved",
      };
    }

    if (licensingDenied) {
      return {
        nextState: WORKFLOW_STATUS.CANCELLED,
        update: {
          ...update,
          cancellationReason: "Licensing not approved",
        },
        reason: "licensing-denied",
      };
    }
  }

  if (currentState === WORKFLOW_STATUS.THEATER_APPROVAL) {
    const theaterApproved = eventData.theaterApproved === true
      || eventData?.theaterApproval?.approved === true;
    const theaterRejected = eventData.theaterApproved === false
      || eventData?.theaterApproval?.approved === false;

    if (theaterApproved) {
      return {
        nextState: WORKFLOW_STATUS.PRESALE,
        update,
        reason: "theater-approved",
      };
    }

    if (theaterRejected) {
      return {
        nextState: WORKFLOW_STATUS.CANCELLED,
        update: {
          ...update,
          cancellationReason: "Theater did not approve screening",
        },
        reason: "theater-rejected",
      };
    }
  }

  if (currentState === WORKFLOW_STATUS.PRESALE && hasReached(eventData.presaleEndsAt, now)) {
    const sold = toNumberOrZero(eventData.ticketsSold);
    const threshold = toNumberOrZero(eventData.presaleThreshold);
    const passed = sold >= threshold;
    return {
      nextState: passed ? WORKFLOW_STATUS.CONFIRMED : WORKFLOW_STATUS.CANCELLED,
      update: {
        ...update,
        cancellationReason: passed ? admin.firestore.FieldValue.delete() : "Presale threshold not met",
      },
      reason: passed ? "presale-threshold-met" : "presale-threshold-not-met",
    };
  }

  if (currentState === WORKFLOW_STATUS.CONFIRMED && hasReached(eventData.screeningDateTime, now)) {
    return {
      nextState: WORKFLOW_STATUS.COMPLETED,
      update,
      reason: "screening-date-passed",
    };
  }

  return null;
}

async function processScreeningTransitionsOnce() {
  const now = new Date();
  const eventsSnapshot = await db.collection("events").get();

  let transitioned = 0;
  const summaries = [];

  for (const eventDoc of eventsSnapshot.docs) {
    const eventData = eventDoc.data() || {};
    const currentState = deriveWorkflowStatus(eventData);
    if (!TRANSITIONAL_WORKFLOW_STATES.has(currentState)) {
      continue;
    }

    const transition = getWorkflowTransition(eventData, now);
    if (!transition) {
      continue;
    }

    await eventDoc.ref.set({
      workflowStatus: transition.nextState,
      workflowUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
      [`stateTimestamps.${transition.nextState}`]: admin.firestore.FieldValue.serverTimestamp(),
      ...transition.update,
    }, {merge: true});

    transitioned += 1;
    summaries.push({
      eventId: eventDoc.id,
      from: currentState,
      to: transition.nextState,
      reason: transition.reason,
    });
  }

  return {
    scanned: eventsSnapshot.size,
    transitioned,
    summaries,
  };
}

async function processCampaignVoteTransitionsOnce() {
  const campaignsSnapshot = await db.collection("campaigns").get();
  let transitioned = 0;
  const summaries = [];
  const skipped = [];

  for (const campaignDoc of campaignsSnapshot.docs) {
    const campaignId = campaignDoc.id;
    const campaignData = campaignDoc.data() || {};
    const campaignTitle = String(campaignData.title || "").trim() || null;
    const currentStatus = String(campaignData.status || "active").trim().toLowerCase();
    if (!(currentStatus === "active" || currentStatus === "licensing-pending")) {
      skipped.push({
        campaignId,
        title: campaignTitle,
        status: currentStatus,
        reason: "status-not-eligible",
      });
      continue;
    }

    const thresholds = campaignData?.thresholds && typeof campaignData.thresholds === "object"
      ? campaignData.thresholds
      : {};
    const counts = campaignData?.counts && typeof campaignData.counts === "object"
      ? campaignData.counts
      : {};

    const thresholdInterested = toNonNegativeInt(
      thresholds?.interested || campaignData?.interestedThreshold,
      0,
    );
    const thresholdBacking = toNonNegativeInt(
      thresholds?.backing || campaignData?.backingThreshold,
      0,
    );
    const interestedCount = toNonNegativeInt(counts?.interested, 0);
    const backingCount = toNonNegativeInt(counts?.backing, 0);

    const campaignMovies = coerceCampaignMoviesFromData(campaignId, campaignData);
    const ranked = rankCampaignMovies(campaignMovies);
    const leadingMovie = ranked[0] || null;
    if (!leadingMovie) {
      skipped.push({
        campaignId,
        title: campaignTitle,
        status: currentStatus,
        reason: "no-campaign-movies",
      });
      continue;
    }

    const totalVoteCount = campaignMovies.reduce(
      (sum, movie) => sum + toNonNegativeInt(movie.voteCount, 0),
      0,
    );
    const leadVoteCount = toNonNegativeInt(leadingMovie.voteCount, 0);
    const supportReady = computeCampaignStatusAfterSupport(
      currentStatus,
      {interested: interestedCount, backing: backingCount},
      thresholds,
    ) === "theater-check";

    const backingThresholdReady = thresholdBacking > 0 && backingCount >= thresholdBacking;
    const interestedThresholdReady = thresholdInterested > 0 && interestedCount >= thresholdInterested;
    const totalVoteThresholdReady = thresholdInterested > 0 && totalVoteCount >= thresholdInterested;
    const leadVoteThresholdReady = thresholdInterested > 0 && leadVoteCount >= thresholdInterested;

    if (!(
      supportReady ||
      backingThresholdReady ||
      interestedThresholdReady ||
      totalVoteThresholdReady ||
      leadVoteThresholdReady
    )) {
      skipped.push({
        campaignId,
        title: campaignTitle,
        status: currentStatus,
        reason: "threshold-not-reached",
        interestedCount,
        backingCount,
        totalVoteCount,
        leadVoteCount,
        thresholdBacking,
        thresholdInterested,
        leadingTitle: leadingMovie.title || null,
      });
      continue;
    }

    const transitionReason =
      backingThresholdReady ? "backing-threshold-reached" :
      interestedThresholdReady ? "interested-threshold-reached" :
      supportReady ? "support-trigger-threshold-reached" :
      leadVoteThresholdReady ? "lead-vote-threshold-reached" :
      "total-vote-threshold-reached";

    const now = admin.firestore.FieldValue.serverTimestamp();
    const nowIso = new Date().toISOString();
    const campaignMoviesOnTrigger = campaignMovies.map((movie) => ({
      ...movie,
      availabilityStatus:
        movie.availabilityStatus === "not-checked" ? "awaiting-theater-check" : movie.availabilityStatus,
      updatedAt: nowIso,
    }));

    await campaignDoc.ref.set({
      status: "theater-check",
      selectedMovieTitle: leadingMovie.title || null,
      campaignMovies: campaignMoviesOnTrigger,
      choices: campaignMoviesOnTrigger.map((movie) => toLegacyChoiceFromCampaignMovie(movie)),
      workflow: {
        ...(campaignData.workflow && typeof campaignData.workflow === "object" ? campaignData.workflow : {}),
        theaterCheckTriggeredAt: now,
      },
      updated_at: now,
      updated_by: "campaign-vote-transition-bot",
    }, {merge: true});

    const triggerLogRef = db.collection("campaign_notifications").doc(`${campaignId}_theater_check`);
    const triggerLogSnap = await triggerLogRef.get();
    if (!triggerLogSnap.exists) {
      await triggerLogRef.set({
        campaignId,
        type: "theater-check-trigger",
        status: "queued",
        created_at: now,
        payload: {
          market: String(campaignData.market || ""),
          title: String(campaignData.title || ""),
          preferredTheaters: Array.isArray(campaignData.preferredTheaters) ? campaignData.preferredTheaters : [],
        },
      }, {merge: true});
    }

    transitioned += 1;
    summaries.push({
      campaignId,
      title: campaignTitle,
      from: currentStatus,
      to: "theater-check",
      interestedCount,
      backingCount,
      totalVoteCount,
      leadVoteCount,
      thresholdBacking,
      thresholdInterested,
      leadingTitle: leadingMovie.title || null,
      reason: transitionReason,
    });
  }

  return {
    scanned: campaignsSnapshot.size,
    transitioned,
    summaries,
    skippedCount: skipped.length,
    skipped,
  };
}

const CAMPAIGN_SCREENING_STATUSES_TO_COMPLETE = new Set(["scheduled", "confirmed", "screening"]);
// Grace window after the resolved screening time before a campaign flips to
// "completed". Covers screening runtime plus timezone skew from naive
// (zone-less) screening timestamps parsed on UTC servers.
const CAMPAIGN_COMPLETION_GRACE_MS = 12 * 60 * 60 * 1000;
const MONTH_PREFIX_TO_INDEX = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

// Parses human-facing window labels such as "Oct 27 @ 9 pm at The New Parkway
// Theater", "Nov 16", or "Nov 28 - Dec 10" (uses the range end). The year is
// inferred from the reference date (campaign creation), assuming screenings
// happen on or after campaign creation.
function parseScreeningDateFromWindowLabel(label, referenceDateInput) {
  const text = String(label || "").trim();
  if (!text) return null;

  const monthDayPattern = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/gi;
  let lastMatch = null;
  let match;
  while ((match = monthDayPattern.exec(text)) !== null) {
    lastMatch = match;
  }
  if (!lastMatch) return null;

  const monthIndex = MONTH_PREFIX_TO_INDEX[lastMatch[1].toLowerCase()];
  const day = Number(lastMatch[2]);
  if (!Number.isInteger(monthIndex) || !Number.isInteger(day) || day < 1 || day > 31) return null;

  // Default to end of day for date-only labels.
  let hours = 23;
  let minutes = 59;
  const timeMatch = text.match(/@\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (timeMatch) {
    const rawHours = Number(timeMatch[1]);
    const meridiem = (timeMatch[3] || "").toLowerCase();
    if (Number.isInteger(rawHours) && rawHours >= 0 && rawHours <= 23) {
      hours = meridiem === "pm" ? (rawHours % 12) + 12 : meridiem === "am" ? rawHours % 12 : rawHours;
      minutes = Number(timeMatch[2] || 0);
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > 59) minutes = 0;
    }
  }

  const reference = toDateOrNull(referenceDateInput) || new Date();
  const earliestAllowedMs = reference.getTime() - 7 * 24 * 60 * 60 * 1000;
  const referenceYear = reference.getUTCFullYear();
  for (const year of [referenceYear, referenceYear + 1]) {
    const candidateMs = Date.UTC(year, monthIndex, day, hours, minutes, 0);
    if (candidateMs >= earliestAllowedMs) {
      return new Date(candidateMs);
    }
  }
  return new Date(Date.UTC(referenceYear, monthIndex, day, hours, minutes, 0));
}

function resolveCampaignScreeningEndTime(campaignData = {}) {
  const dateTimeCandidates = [
    {value: campaignData.screeningDateTime, source: "screeningDateTime"},
    {value: campaignData?.deadTimeSlot?.screeningDateTime, source: "deadTimeSlot.screeningDateTime"},
  ];
  for (const candidate of dateTimeCandidates) {
    const raw = String(candidate.value || "").trim();
    if (!raw) continue;
    const parsed = toDateOrNull(raw);
    if (parsed) return {endsAtMs: parsed.getTime(), source: candidate.source};
  }

  const dateOnlyCandidates = [
    {value: campaignData?.deadTimeSlot?.dateRangeEnd, source: "deadTimeSlot.dateRangeEnd"},
    {value: campaignData?.campaignWindow?.endDate, source: "campaignWindow.endDate"},
  ];
  for (const candidate of dateOnlyCandidates) {
    const raw = String(candidate.value || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) continue;
    const parsed = toDateOrNull(`${raw}T23:59:59`);
    if (parsed) return {endsAtMs: parsed.getTime(), source: candidate.source};
  }

  const labelDate = parseScreeningDateFromWindowLabel(campaignData.dateWindowLabel, campaignData.created_at);
  if (labelDate) return {endsAtMs: labelDate.getTime(), source: "dateWindowLabel"};

  return null;
}

// Automatically moves scheduled/confirmed/screening campaigns to "completed"
// once their screening date has passed, so they drop off "future screenings"
// and show up with past screenings without manual admin action.
async function processCampaignScreeningCompletionsOnce() {
  const nowMs = Date.now();
  const campaignsSnapshot = await db.collection("campaigns").get();
  let transitioned = 0;
  const summaries = [];

  for (const campaignDoc of campaignsSnapshot.docs) {
    const campaignData = campaignDoc.data() || {};
    const currentStatus = String(campaignData.status || "").trim().toLowerCase();
    if (!CAMPAIGN_SCREENING_STATUSES_TO_COMPLETE.has(currentStatus)) {
      continue;
    }

    const screeningEnd = resolveCampaignScreeningEndTime(campaignData);
    if (!screeningEnd || nowMs < screeningEnd.endsAtMs + CAMPAIGN_COMPLETION_GRACE_MS) {
      continue;
    }

    const now = admin.firestore.FieldValue.serverTimestamp();
    await campaignDoc.ref.set({
      status: "completed",
      workflow: {screeningCompletedAt: now},
      updated_at: now,
      updated_by: "campaign-completion-bot",
    }, {merge: true});

    transitioned += 1;
    summaries.push({
      campaignId: campaignDoc.id,
      title: String(campaignData.title || "").trim() || null,
      from: currentStatus,
      to: "completed",
      reason: `screening-date-passed:${screeningEnd.source}`,
    });
  }

  return {
    scanned: campaignsSnapshot.size,
    transitioned,
    summaries,
  };
}

// Archives in-flight campaigns whose date window has fully passed so they
// disappear from the website (unlike completed screenings, which remain
// visible under past screenings).
const CAMPAIGN_STATUSES_TO_ARCHIVE = new Set([
  "active",
  "licensing-pending",
  "theater-check",
  "movie-available",
  "tipped",
]);

async function processCampaignArchivesOnce() {
  const nowMs = Date.now();
  const campaignsSnapshot = await db.collection("campaigns").get();
  let archived = 0;
  const summaries = [];

  for (const campaignDoc of campaignsSnapshot.docs) {
    const campaignData = campaignDoc.data() || {};
    const currentStatus = String(campaignData.status || "active").trim().toLowerCase();
    if (!CAMPAIGN_STATUSES_TO_ARCHIVE.has(currentStatus)) {
      continue;
    }

    const screeningEnd = resolveCampaignScreeningEndTime(campaignData);
    if (!screeningEnd || nowMs < screeningEnd.endsAtMs + CAMPAIGN_COMPLETION_GRACE_MS) {
      continue;
    }

    const now = admin.firestore.FieldValue.serverTimestamp();
    await campaignDoc.ref.set({
      status: "archived",
      workflow: {archivedAt: now},
      updated_at: now,
      updated_by: "campaign-archive-bot",
    }, {merge: true});

    archived += 1;
    summaries.push({
      campaignId: campaignDoc.id,
      title: String(campaignData.title || "").trim() || null,
      from: currentStatus,
      to: "archived",
      reason: `window-ended:${screeningEnd.source}`,
    });
  }

  return {
    scanned: campaignsSnapshot.size,
    archived,
    summaries,
  };
}

// ---------------------------------------------------------------------------
// Reservation payments (Stripe): card is saved when a user reserves, and
// charged off-session once the campaign is scheduled as a screening.
// ---------------------------------------------------------------------------

let stripeClientCache = null;

function getStripeClient() {
  let key = "";
  try {
    key = String(STRIPE_SECRET_KEY.value() || "").trim();
  } catch {
    key = "";
  }
  // Accept standard ("sk_") and restricted ("rk_") secret keys.
  if (!key.startsWith("sk_") && !key.startsWith("rk_")) return null;
  if (!stripeClientCache) {
    const Stripe = require("stripe");
    stripeClientCache = new Stripe(key);
  }
  return stripeClientCache;
}

function getStripePublishableKey() {
  try {
    const key = String(STRIPE_PUBLISHABLE_KEY.value() || "").trim();
    return key.startsWith("pk_") ? key : "";
  } catch {
    return "";
  }
}

function resolveCampaignTicketPriceCents(campaignData = {}) {
  const explicit = Number(campaignData.ticketPriceCents);
  if (Number.isInteger(explicit) && explicit >= MIN_CHARGEABLE_CENTS) return explicit;

  const slotPrice = sanitizeCurrencyField(campaignData?.deadTimeSlot?.ticketPrice);
  if (slotPrice) {
    const cents = Math.round(slotPrice * 100);
    if (cents >= MIN_CHARGEABLE_CENTS) return cents;
  }
  return null;
}

// Crowd-pledge model: supporters pledge a chosen amount (>= the campaign's
// minimum) toward the licensing fee target. Cards are saved via SetupIntents
// and only charged once total pledges cover the target and the campaign is
// confirmed/scheduled.
function resolveCampaignLicensingFeeCents(campaignData = {}) {
  const explicit = Number(campaignData.licensingFeeCents);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;

  const slotFee = sanitizeCurrencyField(campaignData?.deadTimeSlot?.licensingFee);
  if (slotFee) return Math.round(slotFee * 100);
  return null;
}

function resolveCampaignMinPledgeCents(campaignData = {}) {
  const explicit = Number(campaignData.minPledgeCents);
  if (Number.isInteger(explicit) && explicit >= MIN_CHARGEABLE_CENTS) return explicit;
  // Flat $15 floor regardless of any ticket price.
  return DEFAULT_MIN_PLEDGE_CENTS;
}

function campaignRequiresPledge(campaignData = {}) {
  return Boolean(
    resolveCampaignLicensingFeeCents(campaignData) || resolveCampaignTicketPriceCents(campaignData),
  );
}

async function ensureStripeCustomer(stripe, uid, email) {
  const customerRef = db.collection("stripe_customers").doc(uid);
  const customerSnap = await customerRef.get();
  const existingId = customerSnap.exists ? String((customerSnap.data() || {}).customerId || "") : "";
  if (existingId) return existingId;

  const customer = await stripe.customers.create({
    email: email || undefined,
    metadata: {uid},
  });
  await customerRef.set({
    customerId: customer.id,
    uid,
    email: email || null,
    created_at: admin.firestore.FieldValue.serverTimestamp(),
  }, {merge: true});
  return customer.id;
}

async function verifyReservationSetupIntent({setupIntentId, uid, campaignId}) {
  const stripe = getStripeClient();
  if (!stripe) {
    throw new HttpsError("failed-precondition", "Payments are not configured.");
  }

  let setupIntent = null;
  try {
    setupIntent = await stripe.setupIntents.retrieve(setupIntentId);
  } catch {
    throw new HttpsError("invalid-argument", "Could not verify the saved card.");
  }

  if (!setupIntent || setupIntent.status !== "succeeded") {
    throw new HttpsError("failed-precondition", "Card setup is not complete yet. Please finish the payment form.");
  }
  const metadata = setupIntent.metadata || {};
  if (String(metadata.uid || "") !== uid || String(metadata.campaignId || "") !== campaignId) {
    throw new HttpsError("permission-denied", "This card setup does not belong to this reservation.");
  }

  return {
    setupIntentId: setupIntent.id,
    customerId: String(setupIntent.customer || ""),
    paymentMethodId: String(setupIntent.payment_method || ""),
  };
}

// Charges saved cards for campaigns that have reached "scheduled".
// Idempotency keys make retries safe; failed charges are parked as
// "charge-failed" (no automatic retry storm) for a later dunning flow.
async function processReservationChargesOnce() {
  const stripe = getStripeClient();
  if (!stripe) {
    return {skipped: true, reason: "stripe-not-configured", scanned: 0, charged: 0, failed: 0, summaries: []};
  }

  const campaignsSnapshot = await db
    .collection("campaigns")
    .where("status", "in", ["scheduled", "confirmed"])
    .get();
  let charged = 0;
  let failed = 0;
  const summaries = [];

  for (const campaignDoc of campaignsSnapshot.docs) {
    const campaignId = campaignDoc.id;
    const campaignData = campaignDoc.data() || {};
    const fallbackAmountCents = resolveCampaignTicketPriceCents(campaignData);

    const supportersSnapshot = await campaignDoc.ref
      .collection("supporters")
      .where("payment.status", "==", "card-saved")
      .get();

    for (const supporterDoc of supportersSnapshot.docs) {
      const supporterData = supporterDoc.data() || {};
      const payment = supporterData.payment && typeof supporterData.payment === "object"
        ? supporterData.payment
        : {};
      const supporterUid = String(supporterData.uid || supporterDoc.id || "").trim();
      if (!supporterUid || !payment.customerId || !payment.paymentMethodId) continue;

      // Charge the supporter's own pledge; fall back to the ticket price for
      // legacy fixed-price reservations.
      const amountCents = toNonNegativeInt(payment.amountCents, 0) || fallbackAmountCents || 0;
      if (amountCents < MIN_CHARGEABLE_CENTS) {
        summaries.push({campaignId, uid: supporterUid, outcome: "skipped", reason: "no-chargeable-amount"});
        continue;
      }

      const now = admin.firestore.FieldValue.serverTimestamp();
      try {
        const paymentIntent = await stripe.paymentIntents.create({
          amount: amountCents,
          currency: String(payment.currency || RESERVATION_CURRENCY),
          customer: payment.customerId,
          payment_method: payment.paymentMethodId,
          off_session: true,
          confirm: true,
          description: `ReelVotes reservation — ${String(campaignData.title || campaignId)}`,
          metadata: {campaignId, uid: supporterUid, type: "reservation-charge"},
        }, {idempotencyKey: `reservation_charge_${campaignId}_${supporterUid}`});

        await supporterDoc.ref.set({
          payment: {
            ...payment,
            status: "charged",
            paymentIntentId: paymentIntent.id,
            amountCents,
            chargedAt: new Date().toISOString(),
            failureReason: null,
          },
          updated_at: now,
        }, {merge: true});
        await campaignDoc.ref.set({
          payments: {
            currency: String(payment.currency || RESERVATION_CURRENCY),
            chargedCount: admin.firestore.FieldValue.increment(1),
            totalCapturedCents: admin.firestore.FieldValue.increment(amountCents),
          },
          updated_at: now,
        }, {merge: true});

        charged += 1;
        summaries.push({campaignId, uid: supporterUid, outcome: "charged", amountCents});
      } catch (error) {
        const failureReason = String(error?.raw?.message || error?.message || "charge-failed").slice(0, 500);
        const failedPaymentIntentId =
          error?.raw?.payment_intent?.id || error?.payment_intent?.id || null;
        await supporterDoc.ref.set({
          payment: {
            ...payment,
            status: "charge-failed",
            paymentIntentId: failedPaymentIntentId,
            failureReason,
            failedAt: new Date().toISOString(),
          },
          updated_at: now,
        }, {merge: true});
        await campaignDoc.ref.set({
          payments: {
            failedCount: admin.firestore.FieldValue.increment(1),
          },
          updated_at: now,
        }, {merge: true});

        failed += 1;
        summaries.push({campaignId, uid: supporterUid, outcome: "failed", reason: failureReason});
        logger.warn("Reservation charge failed", {campaignId, uid: supporterUid, reason: failureReason});
      }
    }
  }

  return {scanned: campaignsSnapshot.size, charged, failed, summaries};
}

// Creates (or reuses) a Stripe customer for the signed-in user and returns a
// SetupIntent client secret for the reserve payment form. Returns
// paymentRequired: false when payments are disabled or the campaign has no
// resolvable ticket price, so the frontend can fall back to a free reserve.
exports.createReservationSetup = onCall({secrets: [STRIPE_SECRET_KEY]}, async (request) => {
  const uid = request.auth?.uid || "";
  const email = normalizeEmail(request.auth?.token?.email);
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in is required to reserve a ticket.");
  }

  const campaignId = sanitizeTextField(request.data?.campaignId, {required: true, maxLength: 120});
  const campaignRef = db.collection("campaigns").doc(campaignId);
  const campaignSnap = await campaignRef.get();
  if (!campaignSnap.exists) {
    throw new HttpsError("not-found", "Campaign not found.");
  }

  const campaignData = campaignSnap.data() || {};
  const stripe = getStripeClient();
  if (!stripe || !campaignRequiresPledge(campaignData)) {
    return {ok: true, paymentRequired: false};
  }

  const supporterSnap = await campaignRef.collection("supporters").doc(uid).get();
  const existingPayment = supporterSnap.exists ? (supporterSnap.data() || {}).payment || null : null;
  const existingStatus = existingPayment ? String(existingPayment.status || "") : "";
  if (existingStatus === "card-saved" || existingStatus === "charged") {
    return {ok: true, paymentRequired: false, alreadySaved: true};
  }

  const customerId = await ensureStripeCustomer(stripe, uid, email);
  const setupIntent = await stripe.setupIntents.create({
    customer: customerId,
    usage: "off_session",
    // This account uses dashboard-managed (dynamic) payment methods, which
    // rejects payment_method_types; disallow redirect methods so saved
    // methods stay chargeable off-session.
    automatic_payment_methods: {enabled: true, allow_redirects: "never"},
    metadata: {uid, campaignId},
  });

  return {
    ok: true,
    paymentRequired: true,
    clientSecret: setupIntent.client_secret,
    publishableKey: getStripePublishableKey(),
    minPledgeCents: resolveCampaignMinPledgeCents(campaignData),
    licensingFeeCents: resolveCampaignLicensingFeeCents(campaignData),
    totalPledgedCents: toNonNegativeInt(campaignData?.pledges?.totalPledgedCents, 0),
    currency: RESERVATION_CURRENCY,
    campaignTitle: String(campaignData.title || ""),
  };
});

async function handleStripeWebhookEvent(event) {
  const object = event?.data?.object || {};
  const metadata = object.metadata || {};
  const campaignId = String(metadata.campaignId || "").trim();
  const uid = String(metadata.uid || "").trim();
  if (!campaignId || !uid) return; // not a reservation-related object

  const supporterRef = db.collection("campaigns").doc(campaignId).collection("supporters").doc(uid);
  const now = admin.firestore.FieldValue.serverTimestamp();

  if (event.type === "payment_intent.succeeded") {
    await supporterRef.set({
      payment: {
        status: "charged",
        paymentIntentId: object.id,
        chargedAt: new Date().toISOString(),
        failureReason: null,
      },
      updated_at: now,
    }, {merge: true});
    return;
  }

  if (event.type === "payment_intent.payment_failed") {
    const supporterSnap = await supporterRef.get();
    const currentStatus = supporterSnap.exists
      ? String((supporterSnap.data() || {})?.payment?.status || "")
      : "";
    if (currentStatus !== "charged") {
      await supporterRef.set({
        payment: {
          status: "charge-failed",
          paymentIntentId: object.id,
          failureReason: String(object?.last_payment_error?.message || "payment_failed").slice(0, 500),
          failedAt: new Date().toISOString(),
        },
        updated_at: now,
      }, {merge: true});
    }
    return;
  }

  if (event.type === "charge.refunded") {
    await supporterRef.set({
      payment: {
        status: "refunded",
        refundedAt: new Date().toISOString(),
      },
      updated_at: now,
    }, {merge: true});
  }
}

exports.stripeWebhook = onRequest({secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET]}, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).send("Method not allowed");
    return;
  }

  const stripe = getStripeClient();
  let webhookSecret = "";
  try {
    webhookSecret = String(STRIPE_WEBHOOK_SECRET.value() || "").trim();
  } catch {
    webhookSecret = "";
  }
  if (!stripe || !webhookSecret.startsWith("whsec_")) {
    res.status(503).send("Payments not configured");
    return;
  }

  let event = null;
  try {
    event = stripe.webhooks.constructEvent(req.rawBody, req.headers["stripe-signature"], webhookSecret);
  } catch (error) {
    logger.warn("Stripe webhook signature verification failed", {error: error?.message || String(error)});
    res.status(400).send("Invalid signature");
    return;
  }

  // Append-only audit log doubles as the idempotency guard.
  const eventRef = db.collection("payment_events").doc(event.id);
  const existingEvent = await eventRef.get();
  if (existingEvent.exists) {
    res.status(200).send("Already processed");
    return;
  }
  await eventRef.set({
    id: event.id,
    type: event.type,
    created: event.created || null,
    objectId: String(event?.data?.object?.id || ""),
    campaignId: String(event?.data?.object?.metadata?.campaignId || ""),
    uid: String(event?.data?.object?.metadata?.uid || ""),
    received_at: admin.firestore.FieldValue.serverTimestamp(),
  });

  try {
    await handleStripeWebhookEvent(event);
    res.status(200).send("ok");
  } catch (error) {
    logger.error("Stripe webhook handler failed", {
      eventId: event.id,
      type: event.type,
      error: error?.message || String(error),
    });
    res.status(500).send("Webhook handler error");
  }
});

function sanitizeScreeningDateTime(screeningDateTimeInput) {
  const normalizedDateTime = String(screeningDateTimeInput || "").trim();
  if (!normalizedDateTime) {
    throw new HttpsError("invalid-argument", "screeningDateTime is required.");
  }

  const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
  if (!isoPattern.test(normalizedDateTime)) {
    throw new HttpsError("invalid-argument", "screeningDateTime must look like YYYY-MM-DDTHH:mm.");
  }

  const parsedDate = new Date(normalizedDateTime);
  if (Number.isNaN(parsedDate.getTime())) {
    throw new HttpsError("invalid-argument", "screeningDateTime is invalid.");
  }

  return normalizedDateTime.length === 16 ? `${normalizedDateTime}:00` : normalizedDateTime;
}

function buildScreeningLabel(screeningDateTime) {
  const [datePart, timePart] = String(screeningDateTime).split("T");
  const [, month, day] = datePart.split("-");
  const [hoursRaw, minutes] = timePart.split(":");
  const hours = Number(hoursRaw);
  const suffix = hours >= 12 ? "pm" : "am";
  const displayHour = hours % 12 || 12;
  return `${Number(month)}/${Number(day)} @ ${displayHour}:${minutes}${suffix}`;
}

function buildShowtimeFirestoreId(screeningDateTime) {
  const [datePart, timePart] = String(screeningDateTime).split("T");
  const compactTime = timePart.slice(0, 5).replace(":", "");
  return `np-${datePart}-${compactTime}`;
}

function buildVoteWindowLabel(voteStatus) {
  if (voteStatus === "live") return "Voting now";
  if (voteStatus === "ended") return "Voting ended";
  return "Voting opens soon";
}

function sanitizeClientId(clientId) {
  const normalizedClientId = String(clientId || "").trim();
  if (!normalizedClientId || normalizedClientId.length > 200) {
    throw new HttpsError("invalid-argument", "A valid clientId is required.");
  }
  return normalizedClientId;
}

function sanitizeEmail(email) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedEmail || normalizedEmail.length > 320) {
    throw new HttpsError("invalid-argument", "A valid email is required.");
  }

  // Very light validation to avoid obviously bad values
  const basicEmailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!basicEmailPattern.test(normalizedEmail)) {
    throw new HttpsError("invalid-argument", "A valid email is required.");
  }

  return normalizedEmail;
}

function sanitizeOptionalEmail(email) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedEmail) {
    return null;
  }
  return sanitizeEmail(normalizedEmail);
}

function sanitizeCaptchaToken(captchaToken) {
  const normalizedCaptchaToken = String(captchaToken || "").trim();
  if (!normalizedCaptchaToken) {
    throw new HttpsError("invalid-argument", "Complete the CAPTCHA challenge and try again.");
  }
  return normalizedCaptchaToken;
}

function movieDocId(movieTitle) {
  return String(movieTitle || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
}

function getRequesterIp(request) {
  const forwardedFor = request.rawRequest.headers["x-forwarded-for"];
  if (typeof forwardedFor === "string" && forwardedFor.length > 0) {
    return forwardedFor.split(",")[0].trim();
  }
  return request.rawRequest.ip || "unknown";
}

async function verifyCaptchaToken(request, captchaToken) {
  if (!TURNSTILE_SECRET_KEY) {
    return;
  }

  const verificationResponse = await fetch(TURNSTILE_VERIFY_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      secret: TURNSTILE_SECRET_KEY,
      response: sanitizeCaptchaToken(captchaToken),
      remoteip: getRequesterIp(request),
    }).toString(),
  });

  if (!verificationResponse.ok) {
    logger.error("Turnstile verification request failed", {status: verificationResponse.status});
    throw new HttpsError("unavailable", "CAPTCHA verification is temporarily unavailable.");
  }

  const verificationResult = await verificationResponse.json();
  if (!verificationResult.success) {
    logger.warn("Turnstile verification rejected a submission", {
      errorCodes: verificationResult["error-codes"] || [],
    });
    throw new HttpsError("permission-denied", "CAPTCHA verification failed. Please try again.");
  }
}

function buildVoteLookup(eventId, clientId) {
  const clientIdHash = hashValue(clientId);
  const voteKeyRef = db.collection("events").doc(eventId).collection("voter_keys").doc(clientIdHash);
  return {clientIdHash, voteKeyRef};
}

function getRevoteCredits(voteKeyData, emailKeyData) {
  const voteKeyCredits = Number(voteKeyData?.reVoteCredits || 0);
  const emailKeyCredits = Number(emailKeyData?.reVoteCredits || 0);
  return Math.max(voteKeyCredits, emailKeyCredits, 0);
}

async function queueEliminationEmails(eventId, eliminatedTitles, emailSet) {
  if (!emailSet || emailSet.size === 0) {
    return;
  }

  const batch = db.batch();
  const titleList = eliminatedTitles.join(", ");

  // Extract event date from eventId (expects format like 'np-2026-06-01-1830')
  let eventDate = "";
  const match = eventId.match(/(\d{4}-\d{2}-\d{2})/);
  if (match) {
    eventDate = match[1];
  }
  const voteUrl = eventDate ? `https://reelvotes.com/?event=${eventDate}` : "https://reelvotes.com/";

  emailSet.forEach((email) => {
    const mailRef = db.collection("mail").doc();
    batch.set(mailRef, {
      to: [email],
      message: {
        subject: "Your voted movie was eliminated",
        text:
          `Your vote (${titleList}) was eliminated for event ${eventId}.\n` +
          `You can now vote again.\n\n` +
          `Vote again here: ${voteUrl}`,
      },
      event_id: eventId,
      type: "movie-eliminated",
      created_at: admin.firestore.FieldValue.serverTimestamp(),
    });
  });

  await batch.commit();
}

async function queueTransactionalEmail({
  to,
  subject,
  text,
  html = "",
  type = "transactional",
  eventId = "unknown",
  meta = {},
}) {
  const recipient = String(to || "").trim().toLowerCase();
  if (!recipient || !subject || !text) {
    return false;
  }

  // Skip invalid addresses silently for non-critical notifications.
  try {
    sanitizeEmail(recipient);
  } catch {
    return false;
  }

  await db.collection("mail").add({
    to: [recipient],
    message: {
      subject,
      text,
      ...(html ? {html} : {}),
    },
    event_id: eventId,
    type,
    created_at: admin.firestore.FieldValue.serverTimestamp(),
    ...meta,
  });

  return true;
}

async function processCampaignNotificationsOnce() {
  const queueSnap = await db.collection("campaign_notifications")
    .where("status", "==", "queued")
    .orderBy("created_at", "asc")
    .limit(20)
    .get();

  if (queueSnap.empty) {
    return {
      scanned: 0,
      sent: 0,
      failed: 0,
    };
  }

  let sent = 0;
  let failed = 0;

  for (const notifDoc of queueSnap.docs) {
    const notifRef = notifDoc.ref;
    const notifData = notifDoc.data() || {};
    const campaignId = sanitizeTextField(notifData.campaignId, {required: false, maxLength: 120});

    try {
      const claimed = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(notifRef);
        const freshData = fresh.exists ? (fresh.data() || {}) : {};
        if (!fresh.exists || freshData.status !== "queued") {
          return false;
        }
        tx.set(notifRef, {
          status: "processing",
          processing_started_at: admin.firestore.FieldValue.serverTimestamp(),
        }, {merge: true});
        return true;
      });

      if (!claimed) {
        continue;
      }

      if (!campaignId) {
        throw new Error("Missing campaignId on notification.");
      }

      const campaignRef = db.collection("campaigns").doc(campaignId);
      const campaignSnap = await campaignRef.get();
      if (!campaignSnap.exists) {
        throw new Error(`Campaign not found for notification: ${campaignId}`);
      }

      const campaign = campaignSnap.data() || {};
      const organizerEmail = normalizeEmail(campaign?.organizer?.email);
      const title = String(campaign.title || "Untitled campaign");
      const market = String(campaign.market || "Unknown market");
      const preferredTheaters = Array.isArray(campaign.preferredTheaters)
        ? campaign.preferredTheaters.map((value) => String(value || "").trim()).filter(Boolean)
        : [];
      const theatersLabel = preferredTheaters.length > 0
        ? preferredTheaters.join(", ")
        : "No preferred theaters specified";
      const status = String(campaign.status || "active");
      const counts = campaign.counts && typeof campaign.counts === "object" ? campaign.counts : {};
      const thresholds = campaign.thresholds && typeof campaign.thresholds === "object" ? campaign.thresholds : {};

      const recipients = new Set([...ADMIN_EMAILS]);
      if (organizerEmail) recipients.add(organizerEmail);

      const sentEmails = [];
      for (const recipient of recipients) {
        const queued = await queueTransactionalEmail({
          to: recipient,
          subject: `Campaign reached theater-check: ${title}`,
          text: [
            "A community campaign reached the theater-check threshold.",
            "",
            `Campaign: ${title}`,
            `Campaign ID: ${campaignId}`,
            `Market: ${market}`,
            `Preferred theaters: ${theatersLabel}`,
            `Status: ${status}`,
            `Interested: ${toNonNegativeInt(counts.interested, 0)}`,
            `Backing: ${toNonNegativeInt(counts.backing, 0)}`,
            `Trigger backing: ${toNonNegativeInt(thresholds.licensingTriggerBacking, 0)}`,
            `Trigger interested: ${toNonNegativeInt(thresholds.licensingTriggerInterested, 0)}`,
            "",
            "Please review licensing availability and update campaign status.",
            "Admin: https://reelvotes.com/admin",
            "Campaigns: https://reelvotes.com/campaigns",
          ].join("\n"),
          type: "campaign-theater-check-trigger",
          eventId: campaignId,
          meta: {
            campaign_id: campaignId,
          },
        });
        if (queued) {
          sentEmails.push(recipient);
        }
      }

      await notifRef.set({
        status: "sent",
        sent_at: admin.firestore.FieldValue.serverTimestamp(),
        recipients: sentEmails,
        updated_at: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});

      sent += 1;
    } catch (error) {
      failed += 1;
      logger.error("Failed to process campaign notification", {
        notificationId: notifDoc.id,
        campaignId,
        error: error?.message || String(error),
      });
      await notifRef.set({
        status: "failed",
        error_message: String(error?.message || error || "unknown-error").slice(0, 500),
        failed_at: admin.firestore.FieldValue.serverTimestamp(),
        updated_at: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
    }
  }

  return {
    scanned: queueSnap.size,
    sent,
    failed,
  };
}

async function runNightlyEliminationForEvent(eventId, {manual = false} = {}) {
  const eventRef = db.collection("events").doc(eventId);

  const eliminationResult = await db.runTransaction(async (transaction) => {
    // 1. All reads first
    const eventDoc = await transaction.get(eventRef);
    const eventData = eventDoc.exists ? (eventDoc.data() || {}) : {};
    // Auto/nightly eliminations are disabled. Only manual button-triggered rounds should run.
    if (!manual) {
      return {
        status: "auto-disabled",
        eventId,
      };
    }

    if (!manual && !isEliminationEnabledForEvent(eventId, eventData)) {
      return {
        status: "disabled",
        eventId,
      };
    }

    const moviesRef = eventRef.collection("movies");
    const voteKeysRef = eventRef.collection("voter_keys");
    const emailKeysRef = eventRef.collection("email_keys");

    // Read all required data before any writes
    const [moviesSnapshot, voteKeysSnapshot, emailKeysSnapshot] = await Promise.all([
      transaction.get(moviesRef),
      transaction.get(voteKeysRef),
      transaction.get(emailKeysRef),
    ]);

    const movies = moviesSnapshot.docs.map((doc) => ({
      ref: doc.ref,
      id: doc.id,
      data: doc.data() || {},
    }));

    const activeMovies = movies.filter((movie) => movie.data.eliminated !== true);
    if (activeMovies.length <= 1) {
      if (activeMovies.length === 1) {
        const winner = activeMovies[0].data.movie_title || activeMovies[0].id;
        transaction.set(eventRef, {
          winningMovie: winner,
          eliminationCompletedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, {merge: true});
        return {
          status: "winner",
          eventId,
          winner,
        };
      }
      return {
        status: "no-active-movies",
        eventId,
      };
    }

    const eliminateCount = Math.min(getEliminationsPerNight(eventData), activeMovies.length - 1);
    if (eliminateCount <= 0) {
      return {
        status: "no-op",
        eventId,
      };
    }

    activeMovies.sort((a, b) => {
      const voteA = Number(a.data.vote_count || 0);
      const voteB = Number(b.data.vote_count || 0);
      if (voteA !== voteB) {
        return voteA - voteB;
      }
      const titleA = String(a.data.movie_title || a.id).toLowerCase();
      const titleB = String(b.data.movie_title || b.id).toLowerCase();
      return titleA.localeCompare(titleB);
    });

    const roundNumber = Number(eventData.currentEliminationRound || 0) + 1;
    const eliminatedMovies = activeMovies.slice(0, eliminateCount);
    const eliminatedTitles = eliminatedMovies.map((movie) => String(movie.data.movie_title || movie.id));

    // 2. All writes after reads
    eliminatedMovies.forEach((movie) => {
      transaction.set(movie.ref, {
        eliminated: true,
        eliminated_round: roundNumber,
        eliminated_at: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
    });

    const emailsToNotify = new Set();

    voteKeysSnapshot.docs.forEach((doc) => {
      const keyData = doc.data() || {};
      const keyMovieTitle = String(keyData.movie_title || "");
      if (!eliminatedTitles.includes(keyMovieTitle)) {
        return;
      }

      const keyEmail = String(keyData.email || "").trim().toLowerCase();
      if (isLikelyRealEmail(keyEmail)) {
        emailsToNotify.add(keyEmail);
      }
    });

    emailKeysSnapshot.docs.forEach((doc) => {
      const keyData = doc.data() || {};
      const keyMovieTitle = String(keyData.movie_title || "");
      if (!eliminatedTitles.includes(keyMovieTitle)) {
        return;
      }

      const keyEmail = String(keyData.email || "").trim().toLowerCase();
      if (isLikelyRealEmail(keyEmail)) {
        emailsToNotify.add(keyEmail);
      }
    });

    transaction.set(eventRef.collection("elimination_rounds").doc(`round_${roundNumber}`), {
      round: roundNumber,
      eliminated_titles: eliminatedTitles,
      eliminated_count: eliminatedTitles.length,
      created_at: admin.firestore.FieldValue.serverTimestamp(),
    }, {merge: true});

    transaction.set(eventRef, {
      currentEliminationRound: roundNumber,
      lastEliminatedTitles: eliminatedTitles,
      lastEliminationAt: admin.firestore.FieldValue.serverTimestamp(),
    }, {merge: true});

    return {
      status: "eliminated",
      eventId,
      round: roundNumber,
      eliminatedTitles,
      notifyEmails: Array.from(emailsToNotify),
    };
  });

  if (eliminationResult?.status === "eliminated") {
    const emailsToNotify = new Set(eliminationResult.notifyEmails || []);
    await queueEliminationEmails(eventId, eliminationResult.eliminatedTitles || [], emailsToNotify);
    logger.info("Nightly elimination completed", {
      eventId,
      round: eliminationResult.round,
      eliminatedTitles: eliminationResult.eliminatedTitles || [],
      notifiedEmailCount: emailsToNotify.size,
    });
    return {
      ...eliminationResult,
      notifiedEmailCount: emailsToNotify.size,
    };
  }

  return eliminationResult;
}

// Keep this export so an older deployed scheduled function with the same name is overwritten.
// It intentionally performs no eliminations.
exports.runNightlyElimination = onSchedule({
  schedule: ELIMINATION_SCHEDULE,
  timeZone: ELIMINATION_TIMEZONE,
}, async () => {
  logger.info("runNightlyElimination skipped: automatic eliminations are disabled.");
});

exports.processScreeningTransitions = onSchedule({
  schedule: SCREENING_WORKFLOW_SWEEP_SCHEDULE,
  timeZone: SCREENING_WORKFLOW_TIMEZONE,
  secrets: [STRIPE_SECRET_KEY],
}, async () => {
  const summary = await processScreeningTransitionsOnce();
  const campaignCompletions = await processCampaignScreeningCompletionsOnce();
  const campaignArchives = await processCampaignArchivesOnce();
  const reservationCharges = await processReservationChargesOnce();
  logger.info("processScreeningTransitions completed", {...summary, campaignCompletions, campaignArchives, reservationCharges});
  return {...summary, campaignCompletions, campaignArchives, reservationCharges};
});

exports.adminTransitionCampaignsToScreenings = onCall({secrets: [STRIPE_SECRET_KEY]}, async (request) => {
  const uid = request.auth?.uid || "";
  const authEmail = normalizeEmail(request.auth?.token?.email);
  const adminEmail = normalizeEmail(request.data?.adminEmail);

  if (!uid || !authEmail) {
    throw new HttpsError("unauthenticated", "Sign in is required.");
  }

  if (authEmail !== TRANSITION_SWEEP_EMAIL || adminEmail !== TRANSITION_SWEEP_EMAIL) {
    throw new HttpsError("permission-denied", `Only ${TRANSITION_SWEEP_EMAIL} can run this transition sweep.`);
  }

  const summary = await processCampaignVoteTransitionsOnce();
  const completionSummary = await processCampaignScreeningCompletionsOnce();
  const archiveSummary = await processCampaignArchivesOnce();
  const chargeSummary = await processReservationChargesOnce();
  logger.info("adminTransitionCampaignsToScreenings completed", {
    adminEmail,
    ...summary,
    completions: completionSummary,
    archives: archiveSummary,
    reservationCharges: chargeSummary,
  });
  return {
    ok: true,
    ...summary,
    transitioned: summary.transitioned + completionSummary.transitioned + archiveSummary.archived,
    summaries: [...summary.summaries, ...completionSummary.summaries, ...archiveSummary.summaries],
    completions: completionSummary,
    archives: archiveSummary,
    reservationCharges: chargeSummary,
  };
});

exports.processCampaignNotifications = onSchedule({
  schedule: CAMPAIGN_NOTIFICATION_SWEEP_SCHEDULE,
  timeZone: CAMPAIGN_NOTIFICATION_TIMEZONE,
}, async () => {
  const startedAt = Date.now();
  try {
    const summary = await processCampaignNotificationsOnce();
    logger.info("Campaign notifications sweep completed", {
      ...summary,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    logger.error("Campaign notifications sweep failed", {
      durationMs: Date.now() - startedAt,
      error: error?.message || String(error),
    });
  }
});

exports.runEliminationRound = onCall(async (request) => {
  const eventId = sanitizeEventId(request.data?.eventId);
  const adminEmail = assertPrivilegedAdminEmail(request.data?.adminEmail, "run elimination rounds");

  const result = await runNightlyEliminationForEvent(eventId, {manual: true});

  logger.info("Manual elimination round requested", {
    eventId,
    adminEmail,
    status: result?.status || "unknown",
  });

  return {
    ok: true,
    eventId,
    ...result,
  };
});

exports.revertLatestEliminationRound = onCall(async (request) => {
  const eventId = sanitizeEventId(request.data?.eventId);
  const adminEmail = assertPrivilegedAdminEmail(request.data?.adminEmail, "revert elimination rounds");

  const eventRef = db.collection("events").doc(eventId);
  const moviesRef = eventRef.collection("movies");
  const votesRef = eventRef.collection("votes");
  const voteKeysRef = eventRef.collection("voter_keys");
  const emailKeysRef = eventRef.collection("email_keys");

  const eventDoc = await eventRef.get();
  const eventData = eventDoc.exists ? (eventDoc.data() || {}) : {};
  const currentRound = Number(eventData.currentEliminationRound || 0);
  if (!Number.isFinite(currentRound) || currentRound <= 0) {
    throw new HttpsError("failed-precondition", "No elimination round exists to revert.");
  }

  const roundRef = eventRef.collection("elimination_rounds").doc(`round_${currentRound}`);
  const roundDoc = await roundRef.get();
  if (!roundDoc.exists) {
    throw new HttpsError("failed-precondition", `Elimination round ${currentRound} record was not found.`);
  }

  const roundData = roundDoc.data() || {};
  const eliminatedTitlesRaw = Array.isArray(roundData.eliminated_titles)
    ? roundData.eliminated_titles
    : [];
  const eliminatedTitles = Array.from(new Set(
    eliminatedTitlesRaw
      .map((title) => String(title || "").trim())
      .filter((title) => title.length > 0),
  ));

  if (eliminatedTitles.length === 0) {
    throw new HttpsError("failed-precondition", `Elimination round ${currentRound} has no movies to restore.`);
  }

  const normalizedEliminatedTitles = new Set(eliminatedTitles.map((title) => normalizeMovieTitle(title)));

  const [moviesSnapshot, votesSnapshot, voteKeysSnapshot, emailKeysSnapshot] = await Promise.all([
    moviesRef.get(),
    votesRef.get(),
    voteKeysRef.get(),
    emailKeysRef.get(),
  ]);

  const now = admin.firestore.FieldValue.serverTimestamp();
  const writer = db.bulkWriter();
  const writes = [];

  let restoredMovieCount = 0;
  moviesSnapshot.forEach((movieDoc) => {
    const movieData = movieDoc.data() || {};
    const movieTitle = String(movieData.movie_title || movieDoc.id || "").trim();
    const normalizedMovieTitle = normalizeMovieTitle(movieTitle);
    const wasEliminatedInRound = Number(movieData.eliminated_round || 0) === currentRound;
    if (!wasEliminatedInRound && !normalizedEliminatedTitles.has(normalizedMovieTitle)) {
      return;
    }

    restoredMovieCount += 1;
    writes.push(
      writer.set(movieDoc.ref, {
        eliminated: false,
        eliminated_round: admin.firestore.FieldValue.delete(),
        eliminated_at: admin.firestore.FieldValue.delete(),
        restored_at: now,
        updated_at: now,
      }, {merge: true}),
    );
  });

  let reactivatedVotes = 0;
  const normalizedVoteTitles = new Set();
  votesSnapshot.forEach((voteDoc) => {
    const voteData = voteDoc.data() || {};
    const normalizedPrimaryTitle = normalizeMovieTitle(voteData.movie_title || "");
    const normalizedBallotTitles = Array.isArray(voteData.movie_titles)
      ? voteData.movie_titles.map((title) => normalizeMovieTitle(title))
      : [];
    const matchedEliminatedTitle = normalizedEliminatedTitles.has(normalizedPrimaryTitle)
      || normalizedBallotTitles.some((title) => normalizedEliminatedTitles.has(title));

    if (!matchedEliminatedTitle || voteData.is_active !== false) {
      return;
    }

    reactivatedVotes += 1;
    writes.push(
      writer.set(voteDoc.ref, {
        is_active: true,
        eliminated: false,
        eliminated_at: admin.firestore.FieldValue.delete(),
        reactivated_at: now,
        updated_at: now,
      }, {merge: true}),
    );
  });

  let revertedVoteKeyCredits = 0;
  voteKeysSnapshot.forEach((voteKeyDoc) => {
    const voteKeyData = voteKeyDoc.data() || {};
    const keyTitle = normalizeMovieTitle(voteKeyData.lastEliminatedMovie || voteKeyData.movie_title || "");
    const currentCredits = Number(voteKeyData.reVoteCredits || 0);
    if (!normalizedEliminatedTitles.has(keyTitle) || currentCredits <= 0) {
      return;
    }

    revertedVoteKeyCredits += 1;
    writes.push(
      writer.set(voteKeyDoc.ref, {
        reVoteCredits: Math.max(0, currentCredits - 1),
        lastEliminatedMovie: admin.firestore.FieldValue.delete(),
        reVoteGrantedAt: admin.firestore.FieldValue.delete(),
        updated_at: now,
      }, {merge: true}),
    );
  });

  let revertedEmailKeyCredits = 0;
  emailKeysSnapshot.forEach((emailKeyDoc) => {
    const emailKeyData = emailKeyDoc.data() || {};
    const keyTitle = normalizeMovieTitle(emailKeyData.lastEliminatedMovie || emailKeyData.movie_title || "");
    const currentCredits = Number(emailKeyData.reVoteCredits || 0);
    if (!normalizedEliminatedTitles.has(keyTitle) || currentCredits <= 0) {
      return;
    }

    revertedEmailKeyCredits += 1;
    writes.push(
      writer.set(emailKeyDoc.ref, {
        reVoteCredits: Math.max(0, currentCredits - 1),
        lastEliminatedMovie: admin.firestore.FieldValue.delete(),
        reVoteGrantedAt: admin.firestore.FieldValue.delete(),
        updated_at: now,
      }, {merge: true}),
    );
  });

  const normalizedMovieToDocId = new Map();
  const normalizedLooseMovieToDocId = new Map();
  const normalizedCompactMovieToDocId = new Map();
  const countsByDocId = new Map();

  moviesSnapshot.forEach((movieDoc) => {
    const movieData = movieDoc.data() || {};
    const movieTitle = String(movieData.movie_title || movieDoc.id || "").trim();
    const normalizedMovie = normalizeMovieTitle(movieTitle);
    const normalizedLooseMovie = normalizeMovieTitleLoose(movieTitle);
    const normalizedCompactMovie = normalizeMovieTitleCompact(movieTitle);
    if (!normalizedMovieToDocId.has(normalizedMovie)) {
      normalizedMovieToDocId.set(normalizedMovie, movieDoc.id);
    }
    if (normalizedLooseMovie && !normalizedLooseMovieToDocId.has(normalizedLooseMovie)) {
      normalizedLooseMovieToDocId.set(normalizedLooseMovie, movieDoc.id);
    }
    if (normalizedCompactMovie && !normalizedCompactMovieToDocId.has(normalizedCompactMovie)) {
      normalizedCompactMovieToDocId.set(normalizedCompactMovie, movieDoc.id);
    }
    countsByDocId.set(movieDoc.id, 0);
  });

  let activeVoteCount = 0;
  let matchedVoteCount = 0;
  const unmatchedTitles = new Set();

  votesSnapshot.forEach((voteDoc) => {
    const voteData = voteDoc.data() || {};
    const isInactiveBeforeRevert = voteData.is_active === false;
    const normalizedPrimaryTitle = normalizeMovieTitle(voteData.movie_title || "");
    const normalizedBallotTitles = Array.isArray(voteData.movie_titles)
      ? voteData.movie_titles.map((title) => normalizeMovieTitle(title))
      : [];
    const becameActiveBecauseOfRevert = isInactiveBeforeRevert && (
      normalizedEliminatedTitles.has(normalizedPrimaryTitle)
      || normalizedBallotTitles.some((title) => normalizedEliminatedTitles.has(title))
    );
    const isActiveAfterRevert = voteData.is_active !== false || becameActiveBecauseOfRevert;
    if (!isActiveAfterRevert) {
      return;
    }

    activeVoteCount += 1;

    const votedTitle = String(
      voteData.movie_title ||
      (Array.isArray(voteData.movie_titles) && voteData.movie_titles.length ? voteData.movie_titles[0] : ""),
    ).trim();
    if (!votedTitle) {
      return;
    }

    const normalizedVoteTitle = normalizeMovieTitle(votedTitle);
    const normalizedLooseVoteTitle = normalizeMovieTitleLoose(votedTitle);
    const normalizedCompactVoteTitle = normalizeMovieTitleCompact(votedTitle);
    const movieDocId = normalizedMovieToDocId.get(normalizedVoteTitle)
      || normalizedLooseMovieToDocId.get(normalizedLooseVoteTitle)
      || normalizedCompactMovieToDocId.get(normalizedCompactVoteTitle);

    if (!movieDocId) {
      unmatchedTitles.add(votedTitle);
      return;
    }

    countsByDocId.set(movieDocId, Number(countsByDocId.get(movieDocId) || 0) + 1);
    matchedVoteCount += 1;
  });

  countsByDocId.forEach((voteCount, movieDocId) => {
    writes.push(
      writer.set(moviesRef.doc(movieDocId), {
        vote_count: voteCount,
        updated_at: now,
      }, {merge: true}),
    );
  });

  writes.push(
    writer.set(eventRef, {
      currentEliminationRound: Math.max(0, currentRound - 1),
      lastEliminatedTitles: admin.firestore.FieldValue.delete(),
      lastEliminationAt: admin.firestore.FieldValue.delete(),
      updated_at: now,
      updated_by: adminEmail,
    }, {merge: true}),
  );

  writes.push(writer.delete(roundRef));

  await Promise.all(writes);
  await writer.close();

  logger.info("Admin reverted latest elimination round", {
    eventId,
    adminEmail,
    revertedRound: currentRound,
    restoredMovieCount,
    reactivatedVotes,
    revertedVoteKeyCredits,
    revertedEmailKeyCredits,
    activeVoteCount,
    matchedVoteCount,
    unmatchedTitleCount: unmatchedTitles.size,
  });

  return {
    ok: true,
    eventId,
    revertedRound: currentRound,
    restoredMovieCount,
    reactivatedVotes,
    revertedVoteKeyCredits,
    revertedEmailKeyCredits,
    activeVoteCount,
    matchedVoteCount,
    unmatchedTitleCount: unmatchedTitles.size,
    unmatchedTitles: Array.from(unmatchedTitles).slice(0, 20),
  };
});

exports.saveEventAdminSettings = onCall(async (request) => {
  const eventId = sanitizeEventId(request.data?.eventId);
  const adminEmail = assertAdminEmail(request.data?.adminEmail);
  const movieTitles = sanitizeMovieTitles(request.data?.movieTitles);

  if (typeof request.data?.requireEmail !== "boolean") {
    throw new HttpsError("invalid-argument", "requireEmail must be a boolean.");
  }
  const requireEmail = request.data.requireEmail;

  const eventRef = db.collection("events").doc(eventId);
  const moviesRef = eventRef.collection("movies");
  const snapshot = await moviesRef.get();

  const existingById = new Map();
  snapshot.forEach((movieDoc) => {
    existingById.set(movieDoc.id, movieDoc.data() || {});
  });

  const batch = db.batch();
  const now = admin.firestore.FieldValue.serverTimestamp();

  batch.set(eventRef, {
    requireEmail,
    updated_at: now,
    updated_by: adminEmail,
  }, {merge: true});

  const newIds = new Set();
  movieTitles.forEach((title) => {
    const docId = movieDocId(title);
    newIds.add(docId);
    const existing = existingById.get(docId) || {};

    batch.set(moviesRef.doc(docId), {
      event_id: eventId,
      movie_title: title,
      vote_count: Number(existing.vote_count || 0),
      created_at: existing.created_at || now,
      updated_at: now,
    });
  });

  let deletedMovieCount = 0;
  existingById.forEach((_, oldId) => {
    if (!newIds.has(oldId)) {
      deletedMovieCount += 1;
      batch.delete(moviesRef.doc(oldId));
    }
  });

  await batch.commit();

  logger.info("Admin event settings saved", {
    eventId,
    adminEmail,
    movieCount: movieTitles.length,
    deletedMovieCount,
    requireEmail,
  });

  return {
    ok: true,
    eventId,
    movieCount: movieTitles.length,
    deletedMovieCount,
    requireEmail,
  };
});

exports.createEventShowtime = onCall(async (request) => {
  const adminEmail = assertAdminEmail(request.data?.adminEmail);
  const screeningDateTime = sanitizeScreeningDateTime(request.data?.screeningDateTime);
  const voteStatus = sanitizeVoteStatus(request.data?.voteStatus);
  const requireEmail = request.data?.requireEmail !== false;
  const movieTitles = sanitizeOptionalMovieTitles(request.data?.movieTitles);

  const eventId = buildShowtimeFirestoreId(screeningDateTime);
  const screeningLabel = buildScreeningLabel(screeningDateTime);
  const voteWindowLabel = buildVoteWindowLabel(voteStatus);
  const eventRef = db.collection("events").doc(eventId);
  const eventDoc = await eventRef.get();
  const initialWorkflowFields = buildInitialWorkflowFields(voteStatus);

  if (eventDoc.exists) {
    throw new HttpsError("already-exists", `A showtime already exists for ${screeningLabel}.`);
  }

  const batch = db.batch();
  const now = admin.firestore.FieldValue.serverTimestamp();

  batch.set(eventRef, {
    screeningLabel,
    screeningDateTime,
    voteStatus,
    voteWindowLabel,
    ...initialWorkflowFields,
    requireEmail,
    updated_at: now,
    updated_by: adminEmail,
    created_at: now,
    created_by: adminEmail,
  }, {merge: true});

  movieTitles.forEach((title) => {
    const movieRef = eventRef.collection("movies").doc(movieDocId(title));
    batch.set(movieRef, {
      event_id: eventId,
      movie_title: title,
      vote_count: 0,
      created_at: now,
      updated_at: now,
    });
  });

  await batch.commit();

  logger.info("Admin created showtime", {
    eventId,
    adminEmail,
    screeningDateTime,
    voteStatus,
    requireEmail,
    movieCount: movieTitles.length,
  });

  return {
    ok: true,
    eventId,
    event: {
      id: eventId,
      firestoreEventId: eventId,
      screeningLabel,
      screeningDateTime,
      voteStatus,
      voteWindowLabel,
      requireEmail,
      allowedMovies: movieTitles,
    },
  };
});

exports.deleteEventShowtime = onCall(async (request) => {
  const eventId = sanitizeEventId(request.data?.eventId);
  const adminEmail = assertAdminEmail(request.data?.adminEmail);

  const eventRef = db.collection("events").doc(eventId);
  const eventDoc = await eventRef.get();
  if (!eventDoc.exists) {
    throw new HttpsError("not-found", "That showtime no longer exists.");
  }

  const subcollections = await eventRef.listCollections();
  let deletedSubcollectionDocCount = 0;

  for (const subcollectionRef of subcollections) {
    const deletedCount = await deleteCollectionDocuments(subcollectionRef);
    deletedSubcollectionDocCount += deletedCount;
  }

  await eventRef.delete();

  logger.info("Admin deleted showtime", {
    eventId,
    adminEmail,
    deletedSubcollectionCount: subcollections.length,
    deletedSubcollectionDocCount,
  });

  return {
    ok: true,
    eventId,
    deletedSubcollectionCount: subcollections.length,
    deletedSubcollectionDocCount,
  };
});

exports.setEventVoteStatus = onCall(async (request) => {
  const eventId = sanitizeEventId(request.data?.eventId);
  const adminEmail = assertAdminEmail(request.data?.adminEmail);
  const voteStatus = String(request.data?.voteStatus || "").trim().toLowerCase();

  if (!["live", "ended"].includes(voteStatus)) {
    throw new HttpsError("invalid-argument", "voteStatus must be 'live' or 'ended'.");
  }

  const eventRef = db.collection("events").doc(eventId);
  const eventDoc = await eventRef.get();
  const currentVoteStatus = sanitizeVoteStatus(eventDoc.data()?.voteStatus);
  const isReopenRequest = currentVoteStatus === "ended" && voteStatus === "live";
  if (isReopenRequest && adminEmail !== PRIVILEGED_ADMIN_EMAIL) {
    throw new HttpsError("permission-denied", `Only ${PRIVILEGED_ADMIN_EMAIL} can reopen votes.`);
  }

  const now = admin.firestore.FieldValue.serverTimestamp();

  await eventRef.set({
    voteStatus,
    workflowStatus: voteStatus === "ended" ? WORKFLOW_STATUS.LICENSING : WORKFLOW_STATUS.VOTING,
    workflowUpdatedAt: now,
    [`stateTimestamps.${voteStatus === "ended" ? WORKFLOW_STATUS.LICENSING : WORKFLOW_STATUS.VOTING}`]: now,
    voteWindowLabel: buildVoteWindowLabel(voteStatus),
    ...(voteStatus === "live" ? {voteStartedAt: new Date(), voteEndsAt: addDays(new Date(), 7)} : {}),
    updated_at: now,
    updated_by: adminEmail,
  }, {merge: true});

  logger.info("Admin updated vote status", {
    eventId,
    adminEmail,
    voteStatus,
  });

  return {
    ok: true,
    eventId,
    voteStatus,
  };
});

exports.getEventVoteStats = onCall(async (request) => {
  const eventId = sanitizeEventId(request.data?.eventId);
  const adminEmail = assertAdminEmail(request.data?.adminEmail);

  const votesSnapshot = await db.collection("events").doc(eventId).collection("votes").get();
  let totalVotes = 0;
  const uniquePeople = new Set();

  votesSnapshot.forEach((voteDoc) => {
    const voteData = voteDoc.data() || {};
    if (voteData.is_active === false) {
      return;
    }

    totalVotes += 1;

    const normalizedEmail = normalizeEmail(voteData.email || "");
    const clientHash = String(voteData.client_id_hash || "").trim();
    const ipHash = String(voteData.ip_hash || "").trim();
    const ballotId = String(voteData.ballot_id || "").trim();
    const personKey = normalizedEmail || clientHash || ipHash || ballotId || voteDoc.id;

    uniquePeople.add(personKey);
  });

  logger.info("Admin requested event vote stats", {
    eventId,
    adminEmail,
    totalVotes,
    totalPeople: uniquePeople.size,
  });

  return {
    ok: true,
    eventId,
    totalVotes,
    totalPeople: uniquePeople.size,
  };
});

exports.rebuildEventMovieVoteCounts = onCall(async (request) => {
  const eventId = sanitizeEventId(request.data?.eventId);
  const adminEmail = assertPrivilegedAdminEmail(request.data?.adminEmail, "rebuild vote counts");

  const eventRef = db.collection("events").doc(eventId);
  const moviesRef = eventRef.collection("movies");
  const votesRef = eventRef.collection("votes");

  const [moviesSnapshot, votesSnapshot] = await Promise.all([
    moviesRef.get(),
    votesRef.get(),
  ]);

  if (moviesSnapshot.empty) {
    throw new HttpsError("failed-precondition", "No movies exist for this event.");
  }

  const normalizedMovieToDocId = new Map();
  const normalizedLooseMovieToDocId = new Map();
  const normalizedCompactMovieToDocId = new Map();
  const countsByDocId = new Map();

  moviesSnapshot.forEach((movieDoc) => {
    const movieData = movieDoc.data() || {};
    const movieTitle = String(movieData.movie_title || movieDoc.id || "").trim();
    const normalizedMovie = normalizeMovieTitle(movieTitle);
    const normalizedLooseMovie = normalizeMovieTitleLoose(movieTitle);
    const normalizedCompactMovie = normalizeMovieTitleCompact(movieTitle);
    if (!normalizedMovieToDocId.has(normalizedMovie)) {
      normalizedMovieToDocId.set(normalizedMovie, movieDoc.id);
    }
    if (normalizedLooseMovie && !normalizedLooseMovieToDocId.has(normalizedLooseMovie)) {
      normalizedLooseMovieToDocId.set(normalizedLooseMovie, movieDoc.id);
    }
    if (normalizedCompactMovie && !normalizedCompactMovieToDocId.has(normalizedCompactMovie)) {
      normalizedCompactMovieToDocId.set(normalizedCompactMovie, movieDoc.id);
    }
    countsByDocId.set(movieDoc.id, 0);
  });

  let activeVoteCount = 0;
  let matchedVoteCount = 0;
  const unmatchedTitles = new Set();

  const tallyVotes = (includeInactiveVotes = false) => {
    let tallyActiveVoteCount = 0;
    let tallyMatchedVoteCount = 0;
    const tallyUnmatchedTitles = new Set();
    const localCounts = new Map();

    countsByDocId.forEach((_, movieDocId) => {
      localCounts.set(movieDocId, 0);
    });

    votesSnapshot.forEach((voteDoc) => {
      const voteData = voteDoc.data() || {};
      const isInactive = voteData.is_active === false;
      if (isInactive && !includeInactiveVotes) {
        return;
      }

      tallyActiveVoteCount += 1;

      const votedTitle = String(
        voteData.movie_title ||
        (Array.isArray(voteData.movie_titles) && voteData.movie_titles.length ? voteData.movie_titles[0] : ""),
      ).trim();

      if (!votedTitle) {
        return;
      }

      const normalizedVoteTitle = normalizeMovieTitle(votedTitle);
      const normalizedLooseVoteTitle = normalizeMovieTitleLoose(votedTitle);
      const normalizedCompactVoteTitle = normalizeMovieTitleCompact(votedTitle);
      const movieDocId = normalizedMovieToDocId.get(normalizedVoteTitle)
        || normalizedLooseMovieToDocId.get(normalizedLooseVoteTitle)
        || normalizedCompactMovieToDocId.get(normalizedCompactVoteTitle);

      if (!movieDocId) {
        tallyUnmatchedTitles.add(votedTitle);
        return;
      }

      localCounts.set(movieDocId, Number(localCounts.get(movieDocId) || 0) + 1);
      tallyMatchedVoteCount += 1;
    });

    return {
      counts: localCounts,
      activeVoteCount: tallyActiveVoteCount,
      matchedVoteCount: tallyMatchedVoteCount,
      unmatchedTitles: tallyUnmatchedTitles,
    };
  };

  let usedInactiveFallback = false;
  let tally = tallyVotes(false);
  if (tally.activeVoteCount === 0 && !votesSnapshot.empty) {
    const fallbackTally = tallyVotes(true);
    if (fallbackTally.matchedVoteCount > 0) {
      tally = fallbackTally;
      usedInactiveFallback = true;
    }
  }

  activeVoteCount = tally.activeVoteCount;
  matchedVoteCount = tally.matchedVoteCount;
  tally.unmatchedTitles.forEach((title) => unmatchedTitles.add(title));
  tally.counts.forEach((count, movieDocId) => {
    countsByDocId.set(movieDocId, count);
  });

  const batch = db.batch();
  const now = admin.firestore.FieldValue.serverTimestamp();

  countsByDocId.forEach((voteCount, movieDocId) => {
    batch.set(moviesRef.doc(movieDocId), {
      vote_count: voteCount,
      updated_at: now,
    }, {merge: true});
  });

  batch.set(eventRef, {
    updated_at: now,
    updated_by: adminEmail,
  }, {merge: true});

  await batch.commit();

  logger.info("Admin rebuilt movie vote counts", {
    eventId,
    adminEmail,
    movieCount: countsByDocId.size,
    activeVoteCount,
    matchedVoteCount,
    unmatchedTitleCount: unmatchedTitles.size,
    usedInactiveFallback,
  });

  return {
    ok: true,
    eventId,
    movieCount: countsByDocId.size,
    activeVoteCount,
    matchedVoteCount,
    unmatchedTitles: Array.from(unmatchedTitles).slice(0, 20),
    unmatchedTitleCount: unmatchedTitles.size,
    usedInactiveFallback,
  };
});

exports.getVoteStatus = onCall(async (request) => {
  const eventId = sanitizeEventId(request.data?.eventId);
  const clientId = sanitizeClientId(request.data?.clientId);
  const {voteKeyRef} = buildVoteLookup(eventId, clientId);

  const voteKeyDoc = await voteKeyRef.get();
  if (!voteKeyDoc.exists) {
    return {hasVoted: false};
  }

  const data = voteKeyDoc.data() || {};
  const reVoteCredits = Number(data.reVoteCredits || 0);
  if (reVoteCredits > 0) {
    return {
      hasVoted: false,
      canRevote: true,
      previousMovieTitle: data.movie_title || null,
      reVoteCredits,
    };
  }

  return {
    hasVoted: true,
    movieTitle: data.movie_title || null,
    movieTitles: Array.isArray(data.movie_titles)
      ? data.movie_titles
      : data.movie_title
        ? [data.movie_title]
        : [],
  };
});

exports.submitVote = onCall(async (request) => {
  const eventId = sanitizeEventId(request.data?.eventId);
  const clientId = sanitizeClientId(request.data?.clientId);
  const requestedMovieTitles = sanitizeMovieTitles(
    Array.isArray(request.data?.movieTitles) && request.data.movieTitles.length > 0
      ? request.data.movieTitles
      : request.data?.movieTitle,
  );
  const email = sanitizeOptionalEmail(request.data?.email);
  await verifyCaptchaToken(request, request.data?.captchaToken);
  const {clientIdHash, voteKeyRef} = buildVoteLookup(eventId, clientId);
  const emailHash = email ? hashValue(email) : null;
  const ipHash = hashValue(`${eventId}:${getRequesterIp(request)}`);
  const eventRef = db.collection("events").doc(eventId);
  const votesRef = eventRef.collection("votes");
  const rateLimitRef = eventRef.collection("rate_limits").doc(ipHash);
  const emailKeyRef = email ? eventRef.collection("email_keys").doc(email) : null;
  const legacyEmailKeyRef = emailHash ? eventRef.collection("email_keys").doc(emailHash) : null;
  const allowedMovieLookup = getAllowedMovieLookupForEvent(eventId);
  const requestedMovieRefs = requestedMovieTitles.map((requestedMovieTitle) => ({
    requestedMovieTitle,
    movieRef: eventRef.collection("movies").doc(movieDocId(requestedMovieTitle)),
    legacyMovieRef: eventRef.collection("movies").doc(requestedMovieTitle),
  }));

  const voteResult = await db.runTransaction(async (transaction) => {
    const eventDoc = await transaction.get(eventRef);
    const eventData = eventDoc.exists ? (eventDoc.data() || {}) : {};
    const eventVoteStatus = String(eventData.voteStatus || "").trim().toLowerCase();

    if (eventVoteStatus === "ended") {
      throw new HttpsError("failed-precondition", "Voting has ended for this event.");
    }

    const requiresEmail = requiresEmailForEvent(eventId, eventData);
    if (requiresEmail && !email) {
      throw new HttpsError("invalid-argument", "A valid email is required.");
    }

    const rateLimitDoc = await transaction.get(rateLimitRef);
    const voteKeyDoc = await transaction.get(voteKeyRef);
    const emailKeyDoc = emailKeyRef ? await transaction.get(emailKeyRef) : null;
    const legacyEmailKeyDoc = legacyEmailKeyRef ? await transaction.get(legacyEmailKeyRef) : null;
    const requestedMovieDocs = [];
    for (const requested of requestedMovieRefs) {
      const movieDoc = await transaction.get(requested.movieRef);
      const legacyMovieDoc = await transaction.get(requested.legacyMovieRef);
      requestedMovieDocs.push({
        ...requested,
        movieDoc,
        legacyMovieDoc,
      });
    }

    const lastAttemptAt = rateLimitDoc.exists ? rateLimitDoc.data()?.last_attempt_at : null;
    if (lastAttemptAt && Date.now() - lastAttemptAt.toMillis() < RATE_LIMIT_WINDOW_MS) {
      throw new HttpsError("resource-exhausted", "Please wait a few seconds before trying again.");
    }

    const existingVoteKeyData = voteKeyDoc.exists ? (voteKeyDoc.data() || {}) : null;
    const existingEmailKeyData = emailKeyDoc?.exists
      ? (emailKeyDoc.data() || {})
      : legacyEmailKeyDoc?.exists
        ? (legacyEmailKeyDoc.data() || {})
        : null;
    const reVoteCredits = getRevoteCredits(existingVoteKeyData, existingEmailKeyData);

    if (voteKeyDoc.exists && reVoteCredits <= 0) {
      const existingVote = voteKeyDoc.data() || {};
      return {
        status: "already-voted",
        movieTitle: existingVote.movie_title || null,
        movieTitles: Array.isArray(existingVote.movie_titles)
          ? existingVote.movie_titles
          : existingVote.movie_title
            ? [existingVote.movie_title]
            : [],
      };
    }

    if (emailKeyDoc?.exists && reVoteCredits <= 0) {
      const existingEmailVote = emailKeyDoc.data() || {};
      return {
        status: "already-voted",
        movieTitle: existingEmailVote.movie_title || null,
        movieTitles: Array.isArray(existingEmailVote.movie_titles)
          ? existingEmailVote.movie_titles
          : existingEmailVote.movie_title
            ? [existingEmailVote.movie_title]
            : [],
      };
    }

    if (legacyEmailKeyDoc?.exists && reVoteCredits <= 0) {
      const existingEmailVote = legacyEmailKeyDoc.data() || {};
      return {
        status: "already-voted",
        movieTitle: existingEmailVote.movie_title || null,
        movieTitles: Array.isArray(existingEmailVote.movie_titles)
          ? existingEmailVote.movie_titles
          : existingEmailVote.movie_title
            ? [existingEmailVote.movie_title]
            : [],
      };
    }

    if (emailHash) {
      const existingPlainEmailVoteQuery = votesRef.where("email", "==", email).limit(1);
      const existingPlainEmailVoteSnapshot = await transaction.get(existingPlainEmailVoteQuery);
      if (!existingPlainEmailVoteSnapshot.empty) {
        const existingEmailVoteDoc = existingPlainEmailVoteSnapshot.docs[0]?.data() || {};
        return {
          status: "already-voted",
          movieTitle: existingEmailVoteDoc.movie_title || null,
          movieTitles: existingEmailVoteDoc.movie_title
            ? [existingEmailVoteDoc.movie_title]
            : [],
        };
      }

      // Legacy fallback: if old records exist without plain-email keys, still enforce one vote per email.
      const existingHashedEmailVoteQuery = votesRef.where("email_hash", "==", emailHash).limit(1);
      const existingHashedEmailVoteSnapshot = await transaction.get(existingHashedEmailVoteQuery);
      if (!existingHashedEmailVoteSnapshot.empty) {
        const existingEmailVoteDoc = existingHashedEmailVoteSnapshot.docs[0]?.data() || {};
        return {
          status: "already-voted",
          movieTitle: existingEmailVoteDoc.movie_title || null,
          movieTitles: existingEmailVoteDoc.movie_title
            ? [existingEmailVoteDoc.movie_title]
            : [],
        };
      }
    }

    const canonicalMovieMeta = [];
    const seenCanonicalTitles = new Set();

    requestedMovieDocs.forEach((requested) => {
      const canonicalMovieTitleFromEvent = requested.movieDoc.exists
        ? String(requested.movieDoc.data()?.movie_title || "").trim()
        : requested.legacyMovieDoc.exists
          ? String(requested.legacyMovieDoc.data()?.movie_title || "").trim()
          : "";

      const canonicalMovieTitleFromAllowList = allowedMovieLookup.get(normalizeMovieTitle(requested.requestedMovieTitle)) || "";
      const movieTitle = canonicalMovieTitleFromEvent || canonicalMovieTitleFromAllowList;

      if (!movieTitle) {
        throw new HttpsError("invalid-argument", `That movie cannot be voted for: ${requested.requestedMovieTitle}`);
      }

      const isMovieEliminated = requested.movieDoc.exists
        ? requested.movieDoc.data()?.eliminated === true
        : requested.legacyMovieDoc.exists
          ? requested.legacyMovieDoc.data()?.eliminated === true
          : false;
      if (isMovieEliminated) {
        throw new HttpsError("invalid-argument", `That movie has been eliminated: ${movieTitle}`);
      }

      const canonicalKey = normalizeMovieTitle(movieTitle);
      if (seenCanonicalTitles.has(canonicalKey)) {
        return;
      }
      seenCanonicalTitles.add(canonicalKey);

      canonicalMovieMeta.push({
        movieTitle,
        movieRef: requested.movieRef,
        legacyMovieRef: requested.legacyMovieRef,
        movieDoc: requested.movieDoc,
        legacyMovieDoc: requested.legacyMovieDoc,
      });
    });

    if (canonicalMovieMeta.length === 0) {
      throw new HttpsError("invalid-argument", "Select at least one valid movie before submitting.");
    }

    const movieTitles = canonicalMovieMeta.map((item) => item.movieTitle);
    const primaryMovieTitle = movieTitles[0];

    transaction.set(rateLimitRef, {
      last_attempt_at: admin.firestore.FieldValue.serverTimestamp(),
    }, {merge: true});

    const updatedRevoteCredits = reVoteCredits > 0 ? reVoteCredits - 1 : 0;

    const ballotId = votesRef.doc().id;
    const voteRefs = canonicalMovieMeta.map(() => votesRef.doc());

    voteRefs.forEach((voteRef, index) => {
      const voteRecord = {
        ballot_id: ballotId,
        client_id_hash: clientIdHash,
        movie_title: movieTitles[index],
        movie_titles: movieTitles,
        created_at: admin.firestore.FieldValue.serverTimestamp(),
        ip_hash: ipHash,
        is_active: true,
      };

      if (email) {
        voteRecord.email = email;
      }

      transaction.set(voteRef, voteRecord);
    });

    const voteKeyRecord = {
      client_id_hash: clientIdHash,
      movie_title: primaryMovieTitle,
      movie_titles: movieTitles,
      vote_id: voteRefs[0].id,
      vote_ids: voteRefs.map((ref) => ref.id),
      created_at: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (emailHash) {
      voteKeyRecord.email = email;
    }
    voteKeyRecord.reVoteCredits = updatedRevoteCredits;

    transaction.set(voteKeyRef, voteKeyRecord);

    if (existingVoteKeyData?.vote_id) {
      const previousVoteRef = votesRef.doc(String(existingVoteKeyData.vote_id));
      transaction.set(previousVoteRef, {
        is_active: false,
        superseded_at: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
    }

    if (Array.isArray(existingVoteKeyData?.vote_ids)) {
      existingVoteKeyData.vote_ids.forEach((voteId) => {
        if (!voteId) {
          return;
        }
        const previousVoteRef = votesRef.doc(String(voteId));
        transaction.set(previousVoteRef, {
          is_active: false,
          superseded_at: admin.firestore.FieldValue.serverTimestamp(),
        }, {merge: true});
      });
    }

    if (emailKeyRef && email) {
      transaction.set(emailKeyRef, {
        email,
        client_id_hash: clientIdHash,
        movie_title: primaryMovieTitle,
        movie_titles: movieTitles,
        vote_id: voteRefs[0].id,
        vote_ids: voteRefs.map((ref) => ref.id),
        reVoteCredits: updatedRevoteCredits,
        created_at: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    if (email) {
      const screeningLabel = String(eventData.screeningLabel || eventId).trim();
      const voteUrl = `https://reelvotes.com/?event=${encodeURIComponent(eventId)}`;
      const detailsUrl = "https://reelvotes.com/showtimes";
      const movieLine = movieTitles.map((title) => `• ${title}`).join("\n");
      const voteWindowLabel = String(eventData.voteWindowLabel || "").trim();

      const subject = `Vote confirmed: ${screeningLabel}`;
      const text = [
        `Thanks for voting in ReelVotes! Your ballot was received for ${screeningLabel}.`,
        "",
        "Your selections:",
        movieLine,
        "",
        voteWindowLabel ? `Current status: ${voteWindowLabel}` : "Current status: Vote recorded.",
        "",
        "Next steps:",
        "1) Voting continues until this ballot closes.",
        "2) Winning title moves to licensing + theater approval.",
        "3) Early tickets open to validate demand before final scheduling.",
        "",
        `Track this event: ${voteUrl}`,
        `Browse showtimes: ${detailsUrl}`,
      ].join("\n");

      const mailRef = db.collection("mail").doc();
      transaction.set(mailRef, {
        to: [email],
        message: {subject, text},
        event_id: eventId,
        type: "vote-confirmation",
        created_at: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    canonicalMovieMeta.forEach((movieMeta) => {
      if (movieMeta.movieDoc.exists) {
        transaction.update(movieMeta.movieRef, {
          vote_count: admin.firestore.FieldValue.increment(1),
          updated_at: admin.firestore.FieldValue.serverTimestamp(),
        });
      } else if (movieMeta.legacyMovieDoc.exists) {
        transaction.update(movieMeta.legacyMovieRef, {
          vote_count: admin.firestore.FieldValue.increment(1),
          updated_at: admin.firestore.FieldValue.serverTimestamp(),
        });
      } else {
        transaction.set(movieMeta.movieRef, {
          movie_title: movieMeta.movieTitle,
          vote_count: 1,
          event_id: eventId,
          created_at: admin.firestore.FieldValue.serverTimestamp(),
          updated_at: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    });

    logger.info("Vote recorded", {eventId, movieTitles, clientIdHash});

    return {
      status: "recorded",
      movieTitle: primaryMovieTitle,
      movieTitles,
      voteCount: movieTitles.length,
    };
  });

  return voteResult;
});

async function handleEmailSignup(request) {
  const email = sanitizeEmail(request.data?.email);

  let eventId = "unknown";
  try {
    eventId = sanitizeEventId(request.data?.eventId || "unknown");
  } catch (error) {
    // Fallback to a generic event id if the provided one is invalid
    eventId = "unknown";
  }

  const ipHash = hashValue(`email:${getRequesterIp(request)}`);

  const signupRef = db.collection("email_signups").doc(email);
  const existingSignupDoc = await signupRef.get();

  const lastConfirmationSentAt = existingSignupDoc.exists
    ? existingSignupDoc.data()?.last_confirmation_sent_at
    : null;
  const shouldSendConfirmation = !lastConfirmationSentAt
    || (Date.now() - lastConfirmationSentAt.toMillis()) > 1000 * 60 * 60 * 12;

  await signupRef.set({
    email,
    event_id: eventId,
    ip_hash: ipHash,
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
  }, {merge: true});

  if (shouldSendConfirmation) {
    await queueTransactionalEmail({
      to: email,
      subject: "You're in 🎬 ReelVotes alerts enabled",
      text: [
        "Thanks for joining ReelVotes alerts.",
        "",
        "You'll now get updates when:",
        "• A new voting event opens",
        "• A winning film is confirmed",
        "• Tickets go live for a confirmed screening",
        "",
        "No filler. Just useful movie-night updates.",
        "",
        "See current showtimes: https://reelvotes.com/showtimes",
      ].join("\n"),
      type: "email-signup-confirmation",
      eventId,
    });

    await signupRef.set({
      last_confirmation_sent_at: admin.firestore.FieldValue.serverTimestamp(),
    }, {merge: true});
  }

  logger.info("Email signup recorded", {eventId, email});

  return {
    status: "ok",
  };
}

exports.addEmailSignup = onCall(async (request) => handleEmailSignup(request));

// Backward-compatible alias for older clients.
exports.submitEmailSignup = onCall(async (request) => handleEmailSignup(request));

function sanitizeTextField(value, {required = false, maxLength = 500} = {}) {
  const text = String(value || "").trim();
  if (!text) {
    if (required) {
      throw new HttpsError("invalid-argument", "Missing required field.");
    }
    return "";
  }
  return text.slice(0, maxLength);
}

function normalizeCampaignKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildCampaignSlug(title) {
  const slug = normalizeCampaignKey(title).slice(0, 80);
  if (!slug) {
    throw new HttpsError("invalid-argument", "A campaign title is required.");
  }
  return slug;
}

function sanitizeCampaignChoices(rawChoices) {
  if (!Array.isArray(rawChoices) || rawChoices.length !== 3) {
    throw new HttpsError("invalid-argument", "Exactly three ranked movie choices are required.");
  }

  const seen = new Set();
  const parsed = rawChoices.map((raw, index) => {
    const title = sanitizeTextField(raw, {required: true, maxLength: 200});
    const key = normalizeMovieTitle(title);
    if (seen.has(key)) {
      throw new HttpsError("invalid-argument", "Movie choices must be unique.");
    }
    seen.add(key);
    return {
      rank: index + 1,
      title,
      licensing: "unconfirmed",
    };
  });

  return parsed;
}

function sanitizeCampaignMovieAvailabilityStatus(value) {
  const status = String(value || "").trim().toLowerCase();
  if (
    status === "not-checked" ||
    status === "awaiting-theater-check" ||
    status === "available" ||
    status === "unavailable"
  ) {
    return status;
  }
  return "not-checked";
}

function buildCampaignMovieId(title, originalPosition) {
  const base = movieDocId(title) || `choice_${Number(originalPosition) || 1}`;
  return `cm_${Number(originalPosition) || 1}_${base}`.slice(0, 120);
}

function normalizeCampaignMovieRecord(campaignId, raw, fallbackPosition) {
  if (!raw || typeof raw !== "object") return null;
  const row = raw;
  const title = sanitizeTextField(row.title, {required: true, maxLength: 200});
  const originalPosition = Number(row.originalPosition || row.rank || fallbackPosition || 1);
  if (![1, 2, 3].includes(originalPosition)) {
    return null;
  }
  const campaignMovieId = sanitizeTextField(
    row.campaignMovieId || row.id || buildCampaignMovieId(title, originalPosition),
    {required: true, maxLength: 120},
  );
  const movieId = sanitizeTextField(row.movieId || movieDocId(title), {required: true, maxLength: 120});
  const voteCount = toNonNegativeInt(row.voteCount ?? row.vote_count, 0);
  const availabilityStatus = sanitizeCampaignMovieAvailabilityStatus(
    row.availabilityStatus || row.availability || row.licensing,
  );

  return {
    campaignMovieId,
    campaignId,
    movieId,
    title,
    voteCount,
    originalPosition,
    availabilityStatus,
    createdAt: row.createdAt || null,
    updatedAt: row.updatedAt || null,
    posterUrl: row.posterUrl || row.posterURL || row.poster_path || row.posterPath || null,
  };
}

function rankCampaignMovies(campaignMovies) {
  return [...campaignMovies].sort((a, b) => {
    const voteDiff = toNonNegativeInt(b.voteCount, 0) - toNonNegativeInt(a.voteCount, 0);
    if (voteDiff !== 0) return voteDiff;
    return toNonNegativeInt(a.originalPosition, 0) - toNonNegativeInt(b.originalPosition, 0);
  });
}

function coerceCampaignMoviesFromData(campaignId, campaignData) {
  const fromCampaignMovies = Array.isArray(campaignData?.campaignMovies) ? campaignData.campaignMovies : null;
  const source = fromCampaignMovies || (Array.isArray(campaignData?.choices) ? campaignData.choices : []);

  const parsed = source
    .map((row, index) => normalizeCampaignMovieRecord(campaignId, row || {}, index + 1))
    .filter(Boolean);

  if (parsed.length !== 3) {
    throw new HttpsError("failed-precondition", "Campaign must contain exactly three campaign movies.");
  }

  const byPosition = new Map(parsed.map((row) => [row.originalPosition, row]));
  if (byPosition.size !== 3 || !byPosition.has(1) || !byPosition.has(2) || !byPosition.has(3)) {
    throw new HttpsError("failed-precondition", "Campaign movies must have original positions 1, 2, and 3.");
  }

  const byId = new Set(parsed.map((row) => row.campaignMovieId));
  if (byId.size !== 3) {
    throw new HttpsError("failed-precondition", "Campaign movie ids must be unique.");
  }

  return parsed.sort((a, b) => a.originalPosition - b.originalPosition);
}

function resolveCampaignMovieIndex(campaignMovies, requestedCampaignMovieId) {
  const requestedId = sanitizeTextField(requestedCampaignMovieId, {required: true, maxLength: 120});
  const directIndex = campaignMovies.findIndex((movie) => movie.campaignMovieId === requestedId);
  if (directIndex >= 0) return directIndex;

  // Backward compatibility: older clients sent ids like "movie_title_2".
  const legacySuffixMatch = requestedId.match(/_(\d)$/);
  const legacyPosition = legacySuffixMatch ? Number(legacySuffixMatch[1]) : null;
  const legacyMoviePart = legacySuffixMatch ? requestedId.slice(0, requestedId.lastIndexOf("_")) : "";
  const legacyMovieCompact = normalizeMovieTitleCompact(legacyMoviePart.replace(/_/g, " "));

  return campaignMovies.findIndex((movie) => {
    if (movie.movieId === requestedId) return true;
    if (legacyPosition && Number(movie.originalPosition) !== legacyPosition) return false;
    if (!legacyMovieCompact) return false;
    const movieIdCompact = normalizeMovieTitleCompact(String(movie.movieId || "").replace(/_/g, " "));
    const titleCompact = normalizeMovieTitleCompact(movie.title || "");
    return movieIdCompact === legacyMovieCompact || titleCompact === legacyMovieCompact;
  });
}

function toLegacyChoiceFromCampaignMovie(campaignMovie) {
  return {
    rank: campaignMovie.originalPosition,
    title: campaignMovie.title,
    licensing:
      campaignMovie.availabilityStatus === "available"
        ? "available"
        : campaignMovie.availabilityStatus === "unavailable"
          ? "unavailable"
          : "unconfirmed",
    voteCount: toNonNegativeInt(campaignMovie.voteCount, 0),
  };
}

function sanitizePreferredTheaters(rawTheaters) {
  if (!Array.isArray(rawTheaters)) {
    return [];
  }

  const deduped = [];
  const seen = new Set();
  rawTheaters.forEach((raw) => {
    const name = sanitizeTextField(raw, {required: false, maxLength: 160});
    if (!name) return;
    const key = normalizeCampaignKey(name);
    if (seen.has(key)) return;
    seen.add(key);
    deduped.push(name);
  });

  return deduped.slice(0, 10);
}

function buildDeadTimeSlotId(rawValue) {
  const normalized = String(rawValue || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 160);
  return normalized;
}

function sanitizeDeadTimeSlotId(value) {
  const slotId = buildDeadTimeSlotId(value);
  if (!slotId) {
    throw new HttpsError("invalid-argument", "A dead-time slot selection is required.");
  }
  return slotId;
}

function sanitizeCampaignDate(value, fieldName) {
  const normalized = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    throw new HttpsError("invalid-argument", `${fieldName} must be YYYY-MM-DD.`);
  }
  const parsed = new Date(`${normalized}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new HttpsError("invalid-argument", `${fieldName} is invalid.`);
  }
  return normalized;
}

function assertMinimumTwoWeekDateRange(startDate, endDate) {
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    throw new HttpsError("invalid-argument", "Campaign date range is invalid.");
  }
  const dayCount = Math.floor((endMs - startMs) / 86400000) + 1;
  if (dayCount < 14) {
    throw new HttpsError("invalid-argument", "Campaign date range must be at least 2 weeks.");
  }
}

function buildDateRangeWindowLabel(startDate, endDate) {
  return `${startDate} - ${endDate}`;
}

function normalizeDeadTimeLabel({theaterName, dayOfWeek, timeLabel, screeningDateTime}) {
  const parts = [];
  if (theaterName) parts.push(String(theaterName).trim());

  const dayTime = [String(dayOfWeek || "").trim(), String(timeLabel || "").trim()].filter(Boolean).join(" ");
  if (dayTime) {
    parts.push(dayTime);
  } else if (screeningDateTime) {
    parts.push(String(screeningDateTime).trim());
  }

  return parts.join(" • ").slice(0, 220);
}

function sanitizeCurrencyField(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Number(n.toFixed(2));
}

function deriveBackingThresholdFromEconomics({ticketPrice, licensingFee}) {
  const ticket = sanitizeCurrencyField(ticketPrice);
  const licensing = sanitizeCurrencyField(licensingFee);
  if (!ticket || !licensing) {
    return null;
  }
  return sanitizeBackingThreshold(Math.ceil(licensing / ticket));
}

function normalizeDeadTimeSlotRecord(rawSlot, defaults = {}) {
  if (!rawSlot || typeof rawSlot !== "object") {
    return null;
  }

  const theaterKey = sanitizeTextField(rawSlot.theaterKey || rawSlot.theater_key || defaults.theaterKey, {
    required: false,
    maxLength: 200,
  });
  const theaterName = sanitizeTextField(rawSlot.theaterName || rawSlot.theater_name || defaults.theaterName, {
    required: false,
    maxLength: 200,
  });
  const market = sanitizeTextField(
    rawSlot.market || rawSlot.theater_city_state || rawSlot.city || defaults.market,
    {required: false, maxLength: 160},
  );
  const dayOfWeek = sanitizeTextField(rawSlot.dayOfWeek || rawSlot.day || defaults.dayOfWeek, {
    required: false,
    maxLength: 24,
  });
  const timeLabel = sanitizeTextField(rawSlot.timeLabel || rawSlot.time || rawSlot.startTime || defaults.timeLabel, {
    required: false,
    maxLength: 40,
  });
  const screeningDateTime = sanitizeTextField(rawSlot.screeningDateTime || defaults.screeningDateTime, {
    required: false,
    maxLength: 40,
  });
  const ticketPrice = sanitizeCurrencyField(
    rawSlot.ticketPrice || rawSlot.ticket_price || rawSlot.avgTicketPrice || defaults.ticketPrice,
  );
  const licensingFee = sanitizeCurrencyField(
    rawSlot.licensingFee || rawSlot.licenseFee || rawSlot.licensing_fee || rawSlot.license_fee || defaults.licensingFee,
  );

  const hasDayOrTime = Boolean(dayOfWeek || timeLabel || screeningDateTime);
  if (!hasDayOrTime) {
    return null;
  }

  const providedSlotId = rawSlot.slotId || rawSlot.slot_id || rawSlot.id || "";
  const fallbackIdSeed = [
    theaterKey,
    theaterName,
    market,
    dayOfWeek,
    timeLabel,
    screeningDateTime,
  ]
    .filter(Boolean)
    .join("-");
  const slotId = buildDeadTimeSlotId(providedSlotId || fallbackIdSeed);
  if (!slotId) {
    return null;
  }

  const generatedLabel = normalizeDeadTimeLabel({
    theaterName,
    dayOfWeek,
    timeLabel,
    screeningDateTime,
  });
  const label = sanitizeTextField(rawSlot.label || generatedLabel, {required: false, maxLength: 220}) || generatedLabel;

  return {
    slotId,
    theaterKey,
    theaterName,
    market,
    dayOfWeek,
    timeLabel,
    screeningDateTime,
    label,
    ticketPrice,
    licensingFee,
  };
}

async function listPublicDeadTimeSlots({marketQuery = "", limit = 120} = {}) {
  const snapshot = await db.collection("theater_dead_times").limit(600).get();
  const rows = [];
  const seen = new Set();

  snapshot.forEach((docSnap) => {
    const data = docSnap.data() || {};
    const docEnabled = data.enabled !== false && data.active !== false;
    if (!docEnabled) {
      return;
    }

    const defaults = {
      theaterKey: data.theaterKey || data.theater_key || "",
      theaterName: data.theaterName || data.theater_name || "",
      market: data.market || data.theater_city_state || data.city || "",
      dayOfWeek: data.dayOfWeek || data.day || "",
      timeLabel: data.timeLabel || data.time || data.startTime || "",
      screeningDateTime: data.screeningDateTime || "",
      ticketPrice: data.ticketPrice || data.ticket_price || data.avgTicketPrice || null,
      licensingFee: data.licensingFee || data.licenseFee || data.licensing_fee || data.license_fee || null,
    };

    const sourceSlots = Array.isArray(data.slots) && data.slots.length > 0
      ? data.slots
      : [data];

    sourceSlots.forEach((slot, index) => {
      const slotEnabled = slot?.enabled !== false && slot?.active !== false;
      if (!slotEnabled) return;
      const normalized = normalizeDeadTimeSlotRecord(slot, {
        ...defaults,
        slotId: `${docSnap.id}-${index + 1}`,
      });
      if (!normalized) return;
      if (seen.has(normalized.slotId)) return;
      seen.add(normalized.slotId);
      rows.push(normalized);
    });
  });

  const normalizedMarketQuery = normalizeSearchQuery(marketQuery);
  const filtered = normalizedMarketQuery
    ? rows.filter((row) => {
      const haystack = [row.market, row.theaterName, row.theaterKey, row.label]
        .join(" ")
        .toLowerCase();
      return haystack.includes(normalizedMarketQuery);
    })
    : rows;

  filtered.sort((a, b) => {
    const marketSort = String(a.market || "").localeCompare(String(b.market || ""));
    if (marketSort !== 0) return marketSort;
    const theaterSort = String(a.theaterName || "").localeCompare(String(b.theaterName || ""));
    if (theaterSort !== 0) return theaterSort;
    return String(a.label || "").localeCompare(String(b.label || ""));
  });

  return filtered.slice(0, limit);
}

function sanitizeBackingThreshold(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    // Default: 20 reservations × $15 min pledge = $300 licensing fee.
    return CAMPAIGN_DEFAULT_BACKING_THRESHOLD;
  }
  return Math.max(10, Math.min(1000, Math.ceil(n)));
}

function toMillisSafe(value) {
  if (!value) return 0;
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (value && typeof value.toMillis === "function") {
    return value.toMillis();
  }
  if (typeof value?.seconds === "number") {
    return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1000000);
  }
  return 0;
}

function sanitizeCampaignSupportLevel(value) {
  const level = String(value || "").trim().toLowerCase();
  if (level === "interested" || level === "backing" || level === "none") {
    return level;
  }
  throw new HttpsError("invalid-argument", "Support level must be interested, backing, or none.");
}

function levelToSupportFlags(level) {
  return {
    interested: level === "interested" || level === "backing",
    backing: level === "backing",
  };
}

function toNonNegativeInt(value, fallback = 0) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.floor(parsed));
}

function computeCampaignStatusAfterSupport(currentStatus, counts, thresholds) {
  const current = String(currentStatus || "active");
  const triggerBacking = toNonNegativeInt(thresholds?.licensingTriggerBacking, 0);
  const triggerInterested = toNonNegativeInt(thresholds?.licensingTriggerInterested, 0);
  const backingReady = triggerBacking > 0 && counts.backing >= triggerBacking;
  const interestedReady = triggerInterested > 0 && counts.interested >= triggerInterested;

  if ((current === "active" || current === "licensing-pending") && (backingReady || interestedReady)) {
    return "theater-check";
  }

  return current;
}

function sanitizeCampaignStatus(value) {
  const status = String(value || "").trim().toLowerCase();
  const allowed = new Set([
    "draft",
    "active",
    "licensing-pending",
    "theater-check",
    "movie-available",
    "tipped",
    "scheduled",
    "confirmed",
    "screening",
    "completed",
    "suspended",
    "expired",
    "cancelled",
    "archived",
  ]);
  if (!allowed.has(status)) {
    throw new HttpsError("invalid-argument", "Invalid campaign status.");
  }
  return status;
}

function sanitizeMovieAvailabilityPatch(raw) {
  if (!raw || typeof raw !== "object") return {};
  const patch = {};
  Object.entries(raw).forEach(([campaignMovieId, status]) => {
    const key = sanitizeTextField(campaignMovieId, {required: true, maxLength: 120});
    patch[key] = sanitizeCampaignMovieAvailabilityStatus(status);
  });
  return patch;
}

function sanitizeCampaignLicensingStatus(value) {
  const status = String(value || "").trim().toLowerCase();
  if (!status) return "";
  if (status === "not-confirmed" || status === "checking" || status === "available" || status === "unavailable") {
    return status;
  }
  throw new HttpsError("invalid-argument", "Invalid licensing status.");
}

exports.createCampaign = onCall(async (request) => {
  const uid = request.auth?.uid || "";
  const authEmail = normalizeEmail(request.auth?.token?.email);
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in is required to create a campaign.");
  }

  const title = sanitizeTextField(request.data?.title, {required: true, maxLength: 160});
  const market = sanitizeTextField(request.data?.market, {required: true, maxLength: 120});
  const deadTimeSlotIdRaw = sanitizeTextField(request.data?.deadTimeSlotId, {required: false, maxLength: 160});
  const requestedBackingThreshold = sanitizeBackingThreshold(request.data?.backingThreshold);

  const choices = sanitizeCampaignChoices(request.data?.choices);
  const preferredTheatersInput = sanitizePreferredTheaters(request.data?.preferredTheaters);
  const replacedCampaignId = sanitizeTextField(request.data?.replacedCampaignId, {required: false, maxLength: 120});
  const notifyPreviousSupporters = request.data?.notifyPreviousSupporters !== false;

  let dateRangeStart = "";
  let dateRangeEnd = "";
  let screeningDateTime = null;
  let deadTimeSlotPayload = null;
  let preferredTheaters = preferredTheatersInput;
  let backingThreshold = requestedBackingThreshold;

  if (deadTimeSlotIdRaw) {
    const deadTimeSlotId = sanitizeDeadTimeSlotId(deadTimeSlotIdRaw);
    const availableDeadTimeSlots = await listPublicDeadTimeSlots({
      marketQuery: market,
      limit: 600,
    });
    const selectedDeadTimeSlot = availableDeadTimeSlots.find((slot) => slot.slotId === deadTimeSlotId);
    if (!selectedDeadTimeSlot) {
      throw new HttpsError(
        "invalid-argument",
        "Choose a valid day/time dead-time slot from theaters in your selected local market.",
      );
    }

    screeningDateTime = sanitizeScreeningDateTime(selectedDeadTimeSlot.screeningDateTime);
    backingThreshold = deriveBackingThresholdFromEconomics(selectedDeadTimeSlot) || requestedBackingThreshold;

    const [datePart] = String(screeningDateTime).split("T");
    dateRangeStart = datePart;
    dateRangeEnd = datePart;

    preferredTheaters = sanitizePreferredTheaters([
      selectedDeadTimeSlot.theaterName,
      ...preferredTheatersInput,
    ]);

    deadTimeSlotPayload = {
      slotId: selectedDeadTimeSlot.slotId,
      theaterKey: selectedDeadTimeSlot.theaterKey || null,
      theaterName: selectedDeadTimeSlot.theaterName || null,
      market: selectedDeadTimeSlot.market || null,
      dayOfWeek: selectedDeadTimeSlot.dayOfWeek || null,
      timeLabel: selectedDeadTimeSlot.timeLabel || null,
      screeningDateTime,
      label: selectedDeadTimeSlot.label || null,
      ticketPrice: sanitizeCurrencyField(selectedDeadTimeSlot.ticketPrice),
      licensingFee: sanitizeCurrencyField(selectedDeadTimeSlot.licensingFee),
      dateRangeStart,
      dateRangeEnd,
    };
  } else {
    dateRangeStart = sanitizeCampaignDate(request.data?.dateRangeStart, "dateRangeStart");
    dateRangeEnd = sanitizeCampaignDate(request.data?.dateRangeEnd, "dateRangeEnd");
    assertMinimumTwoWeekDateRange(dateRangeStart, dateRangeEnd);

    deadTimeSlotPayload = {
      slotId: null,
      theaterKey: null,
      theaterName: null,
      market,
      dayOfWeek: null,
      timeLabel: null,
      screeningDateTime: null,
      label: null,
      ticketPrice: null,
      licensingFee: null,
      dateRangeStart,
      dateRangeEnd,
    };
  }

  const dateWindowLabel = sanitizeTextField(
    request.data?.dateWindowLabel || buildDateRangeWindowLabel(dateRangeStart, dateRangeEnd),
    {required: true, maxLength: 120},
  );
  const interestedThreshold = backingThreshold * CAMPAIGN_INTEREST_MULTIPLIER;
  const licensingTriggerPercentage = 70;
  const licensingTriggerBacking = Math.ceil((backingThreshold * licensingTriggerPercentage) / 100);
  const licensingTriggerInterested = Math.ceil((interestedThreshold * licensingTriggerPercentage) / 100);

  const slugBase = buildCampaignSlug(title);
  const campaignRef = db.collection("campaigns").doc();
  const campaignId = campaignRef.id;
  const slug = `${slugBase}-${campaignId.slice(0, 6)}`;
  const now = admin.firestore.FieldValue.serverTimestamp();
  const campaignMovies = choices.map((choice) => ({
    campaignMovieId: buildCampaignMovieId(choice.title, choice.rank),
    campaignId,
    movieId: movieDocId(choice.title),
    title: choice.title,
    voteCount: 0,
    originalPosition: choice.rank,
    availabilityStatus: "not-checked",
    createdAt: now,
    updatedAt: now,
    posterUrl: null,
  }));
  let replacementSupportersCarried = 0;
  const replacementSupporterEmails = new Set();
  let replacedCampaignTitle = "";

  const payload = {
    slug,
    title,
    market,
    dateWindowLabel,
    preferredTheaters,
    screeningDateTime: screeningDateTime || null,
    campaignWindow: {
      startDate: dateRangeStart,
      endDate: dateRangeEnd,
      requiredDays: deadTimeSlotIdRaw ? 1 : 14,
    },
    deadTimeSlot: deadTimeSlotPayload,
    // Pledge target: slot licensing fee when known, else the assumed default.
    licensingFeeCents: (() => {
      const slotFee = sanitizeCurrencyField(deadTimeSlotPayload?.licensingFee);
      return slotFee ? Math.round(slotFee * 100) : DEFAULT_LICENSING_FEE_CENTS;
    })(),
    minPledgeCents: DEFAULT_MIN_PLEDGE_CENTS,
    status: "active",
    selectedMovieTitle: null,
    choices,
    campaignMovies,
    counts: {
      interested: 0,
      backing: 0,
    },
    thresholds: {
      backing: backingThreshold,
      interested: interestedThreshold,
      licensingTriggerPercentage,
      licensingTriggerBacking,
      licensingTriggerInterested,
    },
    licensing: {
      status: "not-confirmed",
      checkedAt: null,
      checkedByTheater: null,
    },
    organizer: {
      uid,
      email: authEmail,
    },
    createdByUid: uid,
    createdByEmail: authEmail,
    replacement: {
      replacedCampaignId: replacedCampaignId || null,
      notifyPreviousSupporters,
      carriedInterestedCount: 0,
    },
    created_at: now,
    updated_at: now,
  };

  const batch = db.batch();

  if (replacedCampaignId) {
    const replacedRef = db.collection("campaigns").doc(replacedCampaignId);
    const replacedDoc = await replacedRef.get();
    if (!replacedDoc.exists) {
      throw new HttpsError("not-found", "replacedCampaignId does not exist.");
    }

    const replacedData = replacedDoc.data() || {};
    replacedCampaignTitle = String(replacedData.title || "").trim();

    const shouldReadSupporters = CAMPAIGN_REPLACEMENT_POLICY.autoCarryInterestOnReplacement || notifyPreviousSupporters;
    const supportersSnapshot = shouldReadSupporters
      ? await replacedRef.collection("supporters")
        .where("interested", "==", true)
        .limit(CAMPAIGN_REPLACEMENT_POLICY.maxSupportersToCarry)
        .get()
      : null;

    if (CAMPAIGN_REPLACEMENT_POLICY.autoCarryInterestOnReplacement && supportersSnapshot) {
      supportersSnapshot.forEach((supporterDoc) => {
        const supporterData = supporterDoc.data() || {};
        const supporterUid = String(supporterData.uid || supporterDoc.id || "").trim();
        if (!supporterUid) return;

        const supporterEmail = normalizeEmail(supporterData.email || "");
        if (supporterEmail) replacementSupporterEmails.add(supporterEmail);
        batch.set(campaignRef.collection("supporters").doc(supporterDoc.id), {
          uid: supporterUid,
          email: supporterEmail || null,
          level: "interested",
          interested: true,
          backing: false,
          carriedFromCampaignId: replacedCampaignId,
          created_at: now,
          updated_at: now,
        }, {merge: true});
        replacementSupportersCarried += 1;
      });
    } else if (notifyPreviousSupporters && supportersSnapshot) {
      supportersSnapshot.forEach((supporterDoc) => {
        const supporterData = supporterDoc.data() || {};
        const supporterEmail = normalizeEmail(supporterData.email || "");
        if (supporterEmail) replacementSupporterEmails.add(supporterEmail);
      });
    }

    payload.counts.interested = replacementSupportersCarried;
    payload.replacement.carriedInterestedCount = replacementSupportersCarried;

    batch.set(replacedRef, {
      replacement: {
        replacedByCampaignId: campaignId,
      },
      updated_at: now,
    }, {merge: true});
  }

  batch.set(campaignRef, payload);

  campaignMovies.forEach((campaignMovie) => {
    batch.set(campaignRef.collection("campaign_movies").doc(campaignMovie.campaignMovieId), {
      ...campaignMovie,
      created_at: now,
      updated_at: now,
    }, {merge: true});
  });

  await batch.commit();

  let replacementNotificationsQueued = 0;
  if (replacedCampaignId && notifyPreviousSupporters && replacementSupporterEmails.size > 0) {
    const oldLabel = replacedCampaignTitle || replacedCampaignId;
    const subject = `New replacement campaign is live: ${title}`;

    for (const email of replacementSupporterEmails) {
      const queued = await queueTransactionalEmail({
        to: email,
        subject,
        text: [
          "A new replacement campaign is now live on ReelVotes.",
          "",
          `Previous campaign: ${oldLabel}`,
          `New campaign: ${title}`,
          `Market: ${market}`,
          `Window: ${dateWindowLabel}`,
          "",
          "You were carried as an interested supporter.",
          "Review and update your support:",
          `https://reelvotes.com/campaigns`,
          "",
          `Campaign ID: ${campaignId}`,
        ].join("\n"),
        type: "campaign-replacement-announcement",
        eventId: campaignId,
        meta: {
          campaign_id: campaignId,
          replaced_campaign_id: replacedCampaignId,
        },
      });

      if (queued) {
        replacementNotificationsQueued += 1;
      }
    }

    await campaignRef.set({
      replacement: {
        notifiedPreviousSupporterCount: replacementNotificationsQueued,
        notifiedPreviousSupportersAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      updated_at: admin.firestore.FieldValue.serverTimestamp(),
    }, {merge: true});
  }

  logger.info("Campaign created", {
    campaignId,
    slug,
    organizerUid: uid,
    organizerEmail: authEmail,
    market,
    backingThreshold,
    replacementSupportersCarried,
    replacementNotificationsQueued,
    deadTimeSlotId: selectedDeadTimeSlot.slotId,
  });

  return {
    ok: true,
    campaign: {
      id: campaignId,
      ...payload,
    },
    replacement: {
      supportersCarried: replacementSupportersCarried,
      notificationsQueued: replacementNotificationsQueued,
    },
  };
});

exports.publicListDeadTimeSlots = onCall(async (request) => {
  const market = sanitizeTextField(request.data?.market, {required: false, maxLength: 120});
  const query = sanitizeTextField(request.data?.query, {required: false, maxLength: 120});
  const limit = sanitizePositiveInt(request.data?.limit, 120, 600);

  const slots = await listPublicDeadTimeSlots({
    marketQuery: market || query,
    limit,
  });

  return {
    ok: true,
    total: slots.length,
    slots,
  };
});

function assertCampaignOwner(campaignData, uid, email) {
  const organizerUid = String(campaignData?.organizer?.uid || campaignData?.createdByUid || "").trim();
  const organizerEmail = normalizeEmail(
    campaignData?.organizer?.email || campaignData?.createdByEmail || campaignData?.created_by || "",
  );
  if (!((organizerUid && organizerUid === uid) || (organizerEmail && email && organizerEmail === email))) {
    throw new HttpsError("permission-denied", "Only the campaign creator can manage this campaign.");
  }
}

exports.archiveOwnCampaign = onCall(async (request) => {
  const uid = request.auth?.uid || "";
  const email = normalizeEmail(request.auth?.token?.email);
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in is required.");
  }

  const campaignId = sanitizeTextField(request.data?.campaignId, {required: true, maxLength: 120});
  const campaignRef = db.collection("campaigns").doc(campaignId);
  return db.runTransaction(async (tx) => {
    const campaignSnap = await tx.get(campaignRef);
    if (!campaignSnap.exists) {
      throw new HttpsError("not-found", "Campaign not found.");
    }

    const campaignData = campaignSnap.data() || {};
    assertCampaignOwner(campaignData, uid, email);
    const status = String(campaignData.status || "active").trim().toLowerCase();
    if (status === "archived") {
      return {ok: true, status};
    }
    if (!["active", "licensing-pending", "theater-check", "movie-available", "tipped", "suspended", "expired", "cancelled"].includes(status)) {
      throw new HttpsError(
        "failed-precondition",
        "This campaign can no longer be removed because its screening is scheduled or complete.",
      );
    }

    const now = admin.firestore.FieldValue.serverTimestamp();
    tx.update(campaignRef, {
      status: "archived",
      archivedAt: now,
      archivedByUid: uid,
      archivedByEmail: email || null,
      updated_at: now,
    });
    return {ok: true, status: "archived"};
  });
});

exports.extendOwnCampaign = onCall(async (request) => {
  const uid = request.auth?.uid || "";
  const email = normalizeEmail(request.auth?.token?.email);
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in is required.");
  }

  const campaignId = sanitizeTextField(request.data?.campaignId, {required: true, maxLength: 120});
  const campaignRef = db.collection("campaigns").doc(campaignId);
  return db.runTransaction(async (tx) => {
    const campaignSnap = await tx.get(campaignRef);
    if (!campaignSnap.exists) {
      throw new HttpsError("not-found", "Campaign not found.");
    }

    const campaignData = campaignSnap.data() || {};
    assertCampaignOwner(campaignData, uid, email);
    const status = String(campaignData.status || "active").trim().toLowerCase();
    if (!["active", "licensing-pending"].includes(status)) {
      throw new HttpsError("failed-precondition", "Only campaigns still collecting support can be extended.");
    }

    const campaignWindow = campaignData.campaignWindow && typeof campaignData.campaignWindow === "object"
      ? campaignData.campaignWindow
      : {};
    const deadTimeSlot = campaignData.deadTimeSlot && typeof campaignData.deadTimeSlot === "object"
      ? campaignData.deadTimeSlot
      : {};
    if (deadTimeSlot.slotId) {
      throw new HttpsError("failed-precondition", "A fixed theater date cannot be extended.");
    }
    if (toNonNegativeInt(campaignWindow.extensionCount, 0) >= 1) {
      throw new HttpsError("failed-precondition", "This campaign has already used its one deadline extension.");
    }

    const startDate = sanitizeCampaignDate(campaignWindow.startDate, "campaignWindow.startDate");
    const endDate = sanitizeCampaignDate(campaignWindow.endDate, "campaignWindow.endDate");
    const startMs = Date.parse(`${startDate}T00:00:00Z`);
    const endMs = Date.parse(`${endDate}T00:00:00Z`);
    if (endMs < startMs || endMs - startMs < 13 * 86400000) {
      throw new HttpsError("failed-precondition", "Only campaigns with a date range can be extended.");
    }

    const nowDate = new Date();
    const todayUtcMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
    const daysRemaining = Math.floor((endMs - todayUtcMs) / 86400000);
    if (daysRemaining < 0 || daysRemaining > 7) {
      throw new HttpsError("failed-precondition", "Campaigns can be extended during their final 7 days.");
    }

    const nextEndDate = new Date(endMs + 14 * 86400000).toISOString().slice(0, 10);
    const now = admin.firestore.FieldValue.serverTimestamp();
    tx.update(campaignRef, {
      "campaignWindow.endDate": nextEndDate,
      "campaignWindow.extensionCount": 1,
      "campaignWindow.lastExtendedAt": now,
      "campaignWindow.lastExtendedByUid": uid,
      dateWindowLabel: buildDateRangeWindowLabel(startDate, nextEndDate),
      updated_at: now,
    });

    return {ok: true, startDate, endDate: nextEndDate, extensionCount: 1};
  });
});

exports.publicListCampaigns = onCall(async (request) => {
  const query = normalizeSearchQuery(request.data?.query);
  const limit = sanitizePositiveInt(request.data?.limit, 50, 200);
  const uid = request.auth?.uid || "";

  const resolveTicketUrl = (root) => {
    const candidateKeys = new Set([
      "ticketurl",
      "ticket_url",
      "ticketlink",
      "ticketsurl",
      "tickets_url",
      "ticketslink",
      "presaleurl",
      "presale_url",
      "presalelink",
      "bookingurl",
      "booking_url",
      "bookinglink",
      "purchaseurl",
      "purchase_url",
      "purchaselink",
    ]);

    const ticketContextKey = /ticket|presale|booking|purchase/i;
    const looksLikeDirectUrlOrLinkKey = (normalizedKey) =>
      normalizedKey === "url" ||
      normalizedKey === "link" ||
      normalizedKey.endsWith("url") ||
      normalizedKey.endsWith("link");

    const queue = [{value: root, inTicketContext: false}];
    const visited = new Set();

    while (queue.length > 0) {
      const entry = queue.shift();
      const current = entry?.value;
      const inTicketContext = Boolean(entry?.inTicketContext);
      if (!current || visited.has(current)) continue;
      visited.add(current);

      if (Array.isArray(current)) {
        current.forEach((item) => queue.push({value: item, inTicketContext}));
        continue;
      }

      if (typeof current !== "object") continue;

      for (const [key, rawValue] of Object.entries(current)) {
        const normalizedKey = String(key || "")
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "");
        const value = String(rawValue || "").trim();
        const nextInTicketContext = inTicketContext || ticketContextKey.test(normalizedKey);

        if (candidateKeys.has(normalizedKey) && value) {
          return value;
        }

        if (nextInTicketContext && looksLikeDirectUrlOrLinkKey(normalizedKey) && value) {
          return value;
        }

        if (rawValue && typeof rawValue === "object") {
          queue.push({value: rawValue, inTicketContext: nextInTicketContext});
        }
      }
    }

    return null;
  };

  const includeArchived = request.data?.includeArchived === true;
  const snapshot = await db.collection("campaigns").get();
  // Archived campaigns are hidden from the website unless explicitly requested
  // (admin "show archived" view).
  const visibleDocs = snapshot.docs.filter((docSnap) =>
    includeArchived || String((docSnap.data() || {}).status || "").trim().toLowerCase() !== "archived");
  const rows = visibleDocs.map((docSnap) => {
    const data = docSnap.data() || {};
    const ticketUrl = resolveTicketUrl(data);
    let campaignMovies = [];
    try {
      campaignMovies = coerceCampaignMoviesFromData(docSnap.id, data);
    } catch {
      campaignMovies = [];
    }
    const rankedMovies = campaignMovies.length === 3 ? rankCampaignMovies(campaignMovies) : [];
    const replacement = data.replacement && typeof data.replacement === "object"
      ? data.replacement
      : {};
    const organizer = data.organizer && typeof data.organizer === "object"
      ? data.organizer
      : {};
    const createdByEmail = normalizeEmail(
      data.createdByEmail ||
      data.organizerEmail ||
      organizer.email ||
      data.created_by ||
      "",
    ) || null;
    return {
      id: docSnap.id,
      slug: data.slug || docSnap.id,
      title: data.title || "",
      market: data.market || "",
      dateWindowLabel: data.dateWindowLabel || "",
      screeningDateTime: data.screeningDateTime || "",
      ticketUrl,
      ticketPriceCents: resolveCampaignTicketPriceCents(data),
      licensingFeeCents: resolveCampaignLicensingFeeCents(data),
      minPledgeCents: resolveCampaignMinPledgeCents(data),
      totalPledgedCents: toNonNegativeInt(data?.pledges?.totalPledgedCents, 0),
      campaignWindow: data.campaignWindow || null,
      deadTimeSlot: data.deadTimeSlot || null,
      status: data.status || "active",
      createdByEmail,
      selectedMovieTitle: data.selectedMovieTitle || rankedMovies[0]?.title || null,
      preferredTheaters: Array.isArray(data.preferredTheaters) ? data.preferredTheaters : [],
      choices: campaignMovies.map((movie) => toLegacyChoiceFromCampaignMovie(movie)),
      campaignMovies,
      counts: data.counts || {interested: 0, backing: 0},
      thresholds: data.thresholds || {},
      replacement: {
        replacedCampaignId: replacement.replacedCampaignId || null,
        replacedByCampaignId: replacement.replacedByCampaignId || null,
        notifyPreviousSupporters: replacement.notifyPreviousSupporters !== false,
        carriedInterestedCount: toNonNegativeInt(replacement.carriedInterestedCount, 0),
        notifiedPreviousSupporterCount: toNonNegativeInt(replacement.notifiedPreviousSupporterCount, 0),
        notifiedPreviousSupportersAt: replacement.notifiedPreviousSupportersAt || null,
      },
      createdAtMillis: toMillisSafe(data.created_at),
    };
  });

  const filtered = rows.filter((row) => {
    if (!query) return true;
    const haystack = [
      row.title,
      row.market,
      row.dateWindowLabel,
      ...(Array.isArray(row.choices) ? row.choices.map((choice) => String(choice?.title || "")) : []),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });

  filtered.sort((a, b) => b.createdAtMillis - a.createdAtMillis);

  const page = filtered.slice(0, limit);
  const latestVoteSnapshots = await Promise.all(
    page.map((row) =>
      db
        .collection("campaigns")
        .doc(row.id)
        .collection("movie_votes")
        .orderBy("updatedAt", "desc")
        .limit(1)
        .get()
        .catch(async () =>
          db
            .collection("campaigns")
            .doc(row.id)
            .collection("movie_votes")
            .orderBy("createdAt", "desc")
            .limit(1)
            .get(),
        ),
    ),
  );

  for (let i = 0; i < page.length; i += 1) {
    const latestVoteSnap = latestVoteSnapshots[i];
    const latestVoteData = latestVoteSnap && !latestVoteSnap.empty ? latestVoteSnap.docs[0].data() || {} : {};
    const likedByEmailRaw = normalizeEmail(latestVoteData.userEmail || latestVoteData.email || "");
    page[i].likedByEmail = isLikelyRealEmail(likedByEmailRaw) ? likedByEmailRaw : null;
  }

  if (uid) {
    const supportDocs = await Promise.all(
      page.map((row) => db.collection("campaigns").doc(row.id).collection("supporters").doc(uid).get()),
    );
    const voteDocs = await Promise.all(
      page.map((row) => db.collection("campaigns").doc(row.id).collection("movie_votes").doc(uid).get()),
    );
    for (let i = 0; i < page.length; i += 1) {
      const supportData = supportDocs[i].exists ? supportDocs[i].data() || {} : {};
      const level = String(supportData.level || "").trim().toLowerCase();
      page[i].viewerSupport = level === "backing" || level === "interested" ? level : null;

      const voteData = voteDocs[i].exists ? voteDocs[i].data() || {} : {};
      page[i].viewerMovieVoteCampaignMovieId = sanitizeTextField(voteData.campaignMovieId, {
        required: false,
        maxLength: 120,
      }) || null;
    }
  }

  return {
    ok: true,
    total: filtered.length,
    campaigns: page,
  };
});

function normalizeMarketCity(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .split(",")[0]
    .trim();
}

function deriveTheaterNameFromKey(theaterKey) {
  const key = String(theaterKey || "").trim();
  if (!key) return "";
  const parts = key.split("|").map((part) => String(part || "").trim()).filter(Boolean);
  if (parts.length >= 2) return parts[1];
  return "";
}

exports.claimCampaignToHost = onCall(async (request) => {
  const uid = request.auth?.uid || "";
  const token = request.auth?.token || {};
  const email = normalizeEmail(token.email || "");
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in is required to claim hosting.");
  }

  const role = normalizeAccessRole(token.role);
  const isAdmin = token.admin === true || role === "super_admin" || ADMIN_EMAILS.has(email);
  const isTheaterUser = role === "theater_user" || role === "theater";
  if (!isAdmin && !isTheaterUser) {
    throw new HttpsError("permission-denied", "Only theater users can claim hosting.");
  }

  const campaignId = sanitizeTextField(request.data?.campaignId, {required: true, maxLength: 120});
  const requestedTheaterName = sanitizeTextField(request.data?.theaterName, {required: false, maxLength: 200});
  const requestedMarket = sanitizeTextField(request.data?.market, {required: false, maxLength: 160});
  const theaterKey = sanitizeTextField(token.theaterKey || token.theater_key || request.data?.theaterKey, {
    required: false,
    maxLength: 240,
  });

  const theaterName = requestedTheaterName || deriveTheaterNameFromKey(theaterKey);
  if (!theaterName) {
    throw new HttpsError("failed-precondition", "No theater is associated with this account yet.");
  }

  const campaignRef = db.collection("campaigns").doc(campaignId);
  const result = await db.runTransaction(async (tx) => {
    const campaignSnap = await tx.get(campaignRef);
    if (!campaignSnap.exists) {
      throw new HttpsError("not-found", "Campaign not found.");
    }

    const campaign = campaignSnap.data() || {};
    const campaignStatus = String(campaign.status || "active").trim().toLowerCase();
    if (["completed", "archived", "cancelled", "expired"].includes(campaignStatus)) {
      throw new HttpsError("failed-precondition", "This campaign can no longer be claimed.");
    }

    const campaignMarket = sanitizeTextField(campaign.market, {required: false, maxLength: 160});
    const claimCity = normalizeMarketCity(requestedMarket);
    const campaignCity = normalizeMarketCity(campaignMarket);
    if (claimCity && campaignCity && claimCity !== campaignCity) {
      throw new HttpsError("failed-precondition", "Campaign is outside your theater city.");
    }

    const preferredTheaters = Array.isArray(campaign.preferredTheaters)
      ? campaign.preferredTheaters.map((value) => String(value || "").trim()).filter(Boolean)
      : [];
    const alreadyPreferred = preferredTheaters.some((name) =>
      normalizeSearchQuery(name) === normalizeSearchQuery(theaterName),
    );

    const hostClaims = campaign.hostClaims && typeof campaign.hostClaims === "object"
      ? campaign.hostClaims
      : {};
    const hostClaimKey = theaterKey || normalizeCampaignKey(theaterName) || uid;
    const hadHostClaim = Boolean(hostClaims[hostClaimKey]);

    const nextPreferredTheaters = alreadyPreferred
      ? preferredTheaters
      : [theaterName, ...preferredTheaters].slice(0, 10);

    const now = admin.firestore.FieldValue.serverTimestamp();
    tx.set(campaignRef, {
      preferredTheaters: nextPreferredTheaters,
      hostClaims: {
        ...hostClaims,
        [hostClaimKey]: {
          theaterName,
          theaterKey: theaterKey || null,
          claimedByUid: uid,
          claimedByEmail: email || null,
          claimedAt: now,
        },
      },
      updated_at: now,
    }, {merge: true});

    return {
      alreadyClaimed: hadHostClaim || alreadyPreferred,
      preferredTheaters: nextPreferredTheaters,
    };
  });

  return {
    ok: true,
    campaignId,
    theaterName,
    theaterKey: theaterKey || null,
    ...result,
  };
});

// Stores a voter's screening date/time availability, collected right after a
// movie vote. One doc per user per campaign at
// campaigns/{campaignId}/availability/{uid}; resubmitting overwrites.
exports.submitScreeningAvailability = onCall(async (request) => {
  const uid = request.auth?.uid || "";
  const email = normalizeEmail(request.auth?.token?.email);
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in is required to share availability.");
  }

  const campaignId = sanitizeTextField(request.data?.campaignId, {required: true, maxLength: 120});
  const rawAvailability = Array.isArray(request.data?.availability) ? request.data.availability : [];
  if (rawAvailability.length === 0) {
    throw new HttpsError("invalid-argument", "At least one availability date is required.");
  }
  if (rawAvailability.length > 31) {
    throw new HttpsError("invalid-argument", "Too many availability dates.");
  }

  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
  const availability = rawAvailability.map((row) => {
    const date = String(row?.date || "").trim();
    if (!datePattern.test(date)) {
      throw new HttpsError("invalid-argument", "Availability dates must look like YYYY-MM-DD.");
    }
    const rawSlots = Array.isArray(row?.timeSlots) ? row.timeSlots : [];
    if (rawSlots.length === 0 || rawSlots.length > 10) {
      throw new HttpsError("invalid-argument", "Each date needs between 1 and 10 time slots.");
    }
    const timeSlots = rawSlots.map((slot) => {
      const start = String(slot?.start || "").trim();
      const end = String(slot?.end || "").trim();
      if (!timePattern.test(start) || !timePattern.test(end) || start >= end) {
        throw new HttpsError("invalid-argument", "Each time slot needs a valid start time before its end time.");
      }
      return {start, end};
    });
    return {date, timeSlots};
  });

  const campaignRef = db.collection("campaigns").doc(campaignId);
  const campaignSnap = await campaignRef.get();
  if (!campaignSnap.exists) {
    throw new HttpsError("not-found", "Campaign not found.");
  }

  const availabilityRef = campaignRef.collection("availability").doc(uid);
  const existingSnap = await availabilityRef.get();
  const now = admin.firestore.FieldValue.serverTimestamp();
  await availabilityRef.set({
    uid,
    email,
    campaignId,
    voteId: uid,
    availability,
    created_at: existingSnap.exists ? (existingSnap.data() || {}).created_at || now : now,
    updated_at: now,
  }, {merge: true});

  logger.info("Screening availability saved", {campaignId, uid, dates: availability.length});
  return {ok: true, savedDates: availability.length};
});

// Admin-only aggregate of voter availability for a campaign: per-date voter
// counts bucketed into afternoon/evening/night windows for a quick heatmap.
exports.adminGetCampaignAvailability = onCall(async (request) => {
  const uid = request.auth?.uid || "";
  const authEmail = normalizeEmail(request.auth?.token?.email);
  if (!uid || !authEmail) {
    throw new HttpsError("unauthenticated", "Sign in is required.");
  }
  if (authEmail !== CAMPAIGN_EDITOR_EMAIL) {
    throw new HttpsError("permission-denied", `Only ${CAMPAIGN_EDITOR_EMAIL} can view campaign availability.`);
  }

  const campaignId = sanitizeTextField(request.data?.campaignId, {required: true, maxLength: 120});
  const availabilitySnapshot = await db
    .collection("campaigns").doc(campaignId)
    .collection("availability")
    .limit(500)
    .get();

  const BUCKETS = [
    {key: "afternoon", start: "12:00", end: "17:00"},
    {key: "evening", start: "17:00", end: "21:00"},
    {key: "night", start: "21:00", end: "24:00"},
  ];
  const overlaps = (slot, bucket) => slot.start < bucket.end && slot.end > bucket.start;

  const byDate = new Map();
  availabilitySnapshot.docs.forEach((docSnap) => {
    const rows = Array.isArray((docSnap.data() || {}).availability) ? docSnap.data().availability : [];
    rows.forEach((row) => {
      const date = String(row?.date || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
      const slots = (Array.isArray(row?.timeSlots) ? row.timeSlots : [])
        .map((slot) => ({start: String(slot?.start || ""), end: String(slot?.end || "")}))
        .filter((slot) => slot.start && slot.end);
      if (slots.length === 0) return;

      const entry = byDate.get(date) || {date, voters: 0, afternoon: 0, evening: 0, night: 0};
      entry.voters += 1;
      BUCKETS.forEach((bucket) => {
        if (slots.some((slot) => overlaps(slot, bucket))) {
          entry[bucket.key] += 1;
        }
      });
      byDate.set(date, entry);
    });
  });

  return {
    ok: true,
    totalRespondents: availabilitySnapshot.size,
    dates: Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date)),
  };
});

// Lets the campaign organizer (or admin) swap the three movies on their own
// campaign while it is still collecting support. Kept titles retain their
// votes and availability; replaced slots start fresh with zero votes.
exports.updateCampaignMovies = onCall(async (request) => {
  const uid = request.auth?.uid || "";
  const email = normalizeEmail(request.auth?.token?.email);
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in is required to edit a campaign.");
  }

  const campaignId = sanitizeTextField(request.data?.campaignId, {required: true, maxLength: 120});
  const choices = sanitizeCampaignChoices(request.data?.choices);

  const campaignRef = db.collection("campaigns").doc(campaignId);
  const campaignSnap = await campaignRef.get();
  if (!campaignSnap.exists) {
    throw new HttpsError("not-found", "Campaign not found.");
  }
  const campaignData = campaignSnap.data() || {};

  const organizerUid = String(campaignData?.organizer?.uid || campaignData.createdByUid || "").trim();
  const organizerEmail = normalizeEmail(
    campaignData?.organizer?.email || campaignData.createdByEmail || campaignData.created_by || "",
  );
  const isOwner = (organizerUid && organizerUid === uid) || (organizerEmail && email && organizerEmail === email);
  const isAdmin = Boolean(email) && email === CAMPAIGN_EDITOR_EMAIL;
  if (!isOwner && !isAdmin) {
    throw new HttpsError("permission-denied", "Only the campaign creator can edit its movies.");
  }

  const currentStatus = String(campaignData.status || "active").trim().toLowerCase();
  if (!["active", "licensing-pending"].includes(currentStatus)) {
    throw new HttpsError(
      "failed-precondition",
      "Movies can only be edited while the campaign is still collecting support.",
    );
  }

  const existingMovies = coerceCampaignMoviesFromData(campaignId, campaignData);
  const existingByTitle = new Map(existingMovies.map((movie) => [normalizeMovieTitle(movie.title), movie]));
  const now = admin.firestore.FieldValue.serverTimestamp();
  const nowIso = new Date().toISOString();

  const nextCampaignMovies = choices.map((choice) => {
    const existing = existingByTitle.get(normalizeMovieTitle(choice.title));
    if (existing) {
      return {
        ...existing,
        originalPosition: choice.rank,
        updatedAt: nowIso,
      };
    }
    return {
      campaignMovieId: buildCampaignMovieId(choice.title, choice.rank),
      campaignId,
      movieId: movieDocId(choice.title),
      title: choice.title,
      voteCount: 0,
      originalPosition: choice.rank,
      availabilityStatus: "not-checked",
      createdAt: nowIso,
      updatedAt: nowIso,
      posterUrl: null,
    };
  });

  const nextTitleKeys = new Set(nextCampaignMovies.map((movie) => normalizeMovieTitle(movie.title)));
  const selectedMovieTitle = String(campaignData.selectedMovieTitle || "").trim();
  const selectedStillExists = Boolean(selectedMovieTitle) && nextTitleKeys.has(normalizeMovieTitle(selectedMovieTitle));

  const nextChoices = nextCampaignMovies.map((movie) => toLegacyChoiceFromCampaignMovie(movie));
  const batch = db.batch();
  batch.set(campaignRef, {
    campaignMovies: nextCampaignMovies,
    choices: nextChoices,
    ...(selectedMovieTitle && !selectedStillExists ? {selectedMovieTitle: null} : {}),
    updated_at: now,
    updated_by: email || uid,
  }, {merge: true});

  const nextIds = new Set(nextCampaignMovies.map((movie) => movie.campaignMovieId));
  existingMovies
    .filter((movie) => !nextIds.has(movie.campaignMovieId))
    .forEach((movie) => batch.delete(campaignRef.collection("campaign_movies").doc(movie.campaignMovieId)));
  nextCampaignMovies.forEach((movie) => {
    batch.set(campaignRef.collection("campaign_movies").doc(movie.campaignMovieId), {
      ...movie,
      updated_at: now,
    }, {merge: true});
  });
  await batch.commit();

  logger.info("Campaign movies updated", {campaignId, by: email || uid, titles: choices.map((c) => c.title)});
  return {
    ok: true,
    campaignId,
    campaignMovies: nextCampaignMovies,
    choices: nextChoices,
    selectedMovieTitle: selectedStillExists ? selectedMovieTitle : null,
  };
});

exports.upsertCampaignMovieVote = onCall(async (request) => {
  const uid = request.auth?.uid || "";
  const email = normalizeEmail(request.auth?.token?.email);
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in is required to vote.");
  }

  const campaignId = sanitizeTextField(request.data?.campaignId, {required: true, maxLength: 120});
  const campaignMovieId = sanitizeTextField(request.data?.campaignMovieId, {required: true, maxLength: 120});

  const campaignRef = db.collection("campaigns").doc(campaignId);
  const voteRef = campaignRef.collection("movie_votes").doc(uid);

  const txResult = await db.runTransaction(async (tx) => {
    const [campaignSnap, voteSnap] = await Promise.all([
      tx.get(campaignRef),
      tx.get(voteRef),
    ]);

    if (!campaignSnap.exists) {
      throw new HttpsError("not-found", "Campaign not found.");
    }

    const campaignData = campaignSnap.data() || {};
    const status = String(campaignData.status || "active").trim().toLowerCase();
    if (["completed", "expired", "cancelled", "confirmed", "screening"].includes(status)) {
      throw new HttpsError("failed-precondition", "Voting is closed for this campaign.");
    }

    const campaignMovies = coerceCampaignMoviesFromData(campaignId, campaignData);
    const targetIndex = resolveCampaignMovieIndex(campaignMovies, campaignMovieId);
    if (targetIndex < 0) {
      throw new HttpsError("invalid-argument", "Invalid campaign movie id.");
    }
    const canonicalCampaignMovieId = campaignMovies[targetIndex].campaignMovieId;

    const now = admin.firestore.FieldValue.serverTimestamp();
    const nowIso = new Date().toISOString();
    const existingVote = voteSnap.exists ? voteSnap.data() || {} : {};
    const previousCampaignMovieId = sanitizeTextField(existingVote.campaignMovieId, {required: false, maxLength: 120});
    const previousIndex = previousCampaignMovieId
      ? resolveCampaignMovieIndex(campaignMovies, previousCampaignMovieId)
      : -1;
    const previousCanonicalCampaignMovieId = previousIndex >= 0
      ? campaignMovies[previousIndex].campaignMovieId
      : (previousCampaignMovieId || null);

    if (previousCanonicalCampaignMovieId === canonicalCampaignMovieId) {
      campaignMovies[targetIndex] = {
        ...campaignMovies[targetIndex],
        voteCount: Math.max(0, toNonNegativeInt(campaignMovies[targetIndex].voteCount, 0) - 1),
        updatedAt: nowIso,
      };
      tx.set(
        campaignRef.collection("campaign_movies").doc(campaignMovies[targetIndex].campaignMovieId),
        {
          voteCount: campaignMovies[targetIndex].voteCount,
          updatedAt: now,
          updated_at: now,
        },
        {merge: true},
      );
      tx.delete(voteRef);
    } else {
      if (previousIndex >= 0) {
        campaignMovies[previousIndex] = {
          ...campaignMovies[previousIndex],
          voteCount: Math.max(0, toNonNegativeInt(campaignMovies[previousIndex].voteCount, 0) - 1),
          updatedAt: nowIso,
        };
        tx.set(
          campaignRef.collection("campaign_movies").doc(campaignMovies[previousIndex].campaignMovieId),
          {
            voteCount: campaignMovies[previousIndex].voteCount,
            updatedAt: now,
            updated_at: now,
          },
          {merge: true},
        );
      }

      campaignMovies[targetIndex] = {
        ...campaignMovies[targetIndex],
        voteCount: toNonNegativeInt(campaignMovies[targetIndex].voteCount, 0) + 1,
        updatedAt: nowIso,
      };
      tx.set(
        campaignRef.collection("campaign_movies").doc(campaignMovies[targetIndex].campaignMovieId),
        {
          voteCount: campaignMovies[targetIndex].voteCount,
          updatedAt: now,
          updated_at: now,
        },
        {merge: true},
      );
    }

    const ranked = rankCampaignMovies(campaignMovies);
    const leaderTitle = ranked[0]?.title || null;

    tx.set(campaignRef, {
      campaignMovies,
      choices: campaignMovies.map((movie) => toLegacyChoiceFromCampaignMovie(movie)),
      selectedMovieTitle: leaderTitle,
      updated_at: now,
    }, {merge: true});

    if (previousCanonicalCampaignMovieId !== canonicalCampaignMovieId) {
      const createdAt = voteSnap.exists ? (voteSnap.data() || {}).createdAt || now : now;
      tx.set(voteRef, {
        voteId: voteRef.id,
        userId: uid,
        userEmail: email || null,
        campaignId,
        campaignMovieId: canonicalCampaignMovieId,
        createdAt,
        updatedAt: now,
      }, {merge: true});
    }

    return {
      campaignId,
      campaignMovieId: previousCanonicalCampaignMovieId === canonicalCampaignMovieId ? null : canonicalCampaignMovieId,
      previousCampaignMovieId: previousCanonicalCampaignMovieId,
      selectedMovieTitle: leaderTitle,
      campaignMovies,
    };
  });

  return {
    ok: true,
    ...txResult,
  };
});

exports.upsertCampaignSupport = onCall({secrets: [STRIPE_SECRET_KEY]}, async (request) => {
  const uid = request.auth?.uid || "";
  const email = normalizeEmail(request.auth?.token?.email);
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in is required to support a campaign.");
  }

  const campaignId = sanitizeTextField(request.data?.campaignId, {required: true, maxLength: 120});
  const level = sanitizeCampaignSupportLevel(request.data?.level);
  const setupIntentId = sanitizeTextField(request.data?.setupIntentId, {required: false, maxLength: 200});

  const campaignRef = db.collection("campaigns").doc(campaignId);
  const supporterRef = campaignRef.collection("supporters").doc(uid);
  const triggerLogRef = db.collection("campaign_notifications").doc(`${campaignId}_theater_check`);

  // Stripe verification happens before the Firestore transaction (network
  // calls are not allowed inside transactions, which can retry).
  let reservationPayment = null;
  if (level === "backing") {
    const preSnap = await campaignRef.get();
    if (!preSnap.exists) {
      throw new HttpsError("not-found", "Campaign not found.");
    }
    const preData = preSnap.data() || {};
    const stripe = getStripeClient();

    if (stripe && campaignRequiresPledge(preData)) {
      const existingSupporterSnap = await supporterRef.get();
      const existingPayment = existingSupporterSnap.exists
        ? (existingSupporterSnap.data() || {}).payment || null
        : null;
      const existingStatus = existingPayment ? String(existingPayment.status || "") : "";

      if (existingStatus === "card-saved" || existingStatus === "charged") {
        reservationPayment = existingPayment;
      } else if (setupIntentId) {
        const minPledgeCents = resolveCampaignMinPledgeCents(preData);
        const pledgeAmountCents = Math.round(Number(request.data?.pledgeAmountCents));
        if (
          !Number.isInteger(pledgeAmountCents) ||
          pledgeAmountCents < minPledgeCents ||
          pledgeAmountCents > MAX_PLEDGE_CENTS
        ) {
          throw new HttpsError(
            "invalid-argument",
            `Pledge must be between $${(minPledgeCents / 100).toFixed(2)} and $${(MAX_PLEDGE_CENTS / 100).toFixed(0)}.`,
          );
        }
        const verified = await verifyReservationSetupIntent({setupIntentId, uid, campaignId});
        reservationPayment = {
          status: "card-saved",
          setupIntentId: verified.setupIntentId,
          customerId: verified.customerId,
          paymentMethodId: verified.paymentMethodId,
          amountCents: pledgeAmountCents,
          currency: RESERVATION_CURRENCY,
          savedAt: new Date().toISOString(),
        };
      } else {
        throw new HttpsError(
          "failed-precondition",
          "This reservation requires a pledge. Please complete the payment form.",
        );
      }
    }
  }

  const txResult = await db.runTransaction(async (tx) => {
    const [campaignSnap, supporterSnap, triggerLogSnap] = await Promise.all([
      tx.get(campaignRef),
      tx.get(supporterRef),
      tx.get(triggerLogRef),
    ]);

    if (!campaignSnap.exists) {
      throw new HttpsError("not-found", "Campaign not found.");
    }

    const campaignData = campaignSnap.data() || {};
    const currentStatus = String(campaignData.status || "active");
    const thresholds = campaignData.thresholds && typeof campaignData.thresholds === "object"
      ? campaignData.thresholds
      : {};
    const counts = campaignData.counts && typeof campaignData.counts === "object"
      ? campaignData.counts
      : {};

    const oldLevelRaw = supporterSnap.exists ? String((supporterSnap.data() || {}).level || "none") : "none";
    const oldLevel = oldLevelRaw === "backing" || oldLevelRaw === "interested" ? oldLevelRaw : "none";
    const existingPaymentData = supporterSnap.exists
      ? ((supporterSnap.data() || {}).payment || {})
      : {};
    const existingPaymentStatus = String(existingPaymentData.status || "");
    if (level !== "backing" && existingPaymentStatus === "charged") {
      throw new HttpsError(
        "failed-precondition",
        "Your pledge was already charged for this confirmed screening. Contact support to request a refund.",
      );
    }
    const oldFlags = levelToSupportFlags(oldLevel);
    const newFlags = levelToSupportFlags(level);

    const currentInterested = toNonNegativeInt(counts.interested, 0);
    const currentBacking = toNonNegativeInt(counts.backing, 0);

    const nextCounts = {
      interested: Math.max(0, currentInterested + Number(newFlags.interested) - Number(oldFlags.interested)),
      backing: Math.max(0, currentBacking + Number(newFlags.backing) - Number(oldFlags.backing)),
    };

    let nextStatus = computeCampaignStatusAfterSupport(currentStatus, nextCounts, thresholds);

    // Crowd-pledge accounting: track total pledged toward the licensing fee
    // target and auto-confirm the campaign the moment it's covered. The
    // reservation charge sweep then charges all saved cards.
    let pledgeDeltaCents = 0;
    let pledgeCountDelta = 0;
    if (
      level === "backing" &&
      reservationPayment &&
      existingPaymentStatus !== "card-saved" &&
      existingPaymentStatus !== "charged"
    ) {
      pledgeDeltaCents = toNonNegativeInt(reservationPayment.amountCents, 0);
      pledgeCountDelta = 1;
    } else if (level !== "backing" && existingPaymentStatus === "card-saved") {
      pledgeDeltaCents = -toNonNegativeInt(existingPaymentData.amountCents, 0);
      pledgeCountDelta = -1;
    }
    const currentPledgedCents = toNonNegativeInt(campaignData?.pledges?.totalPledgedCents, 0);
    const currentPledgeCount = toNonNegativeInt(campaignData?.pledges?.count, 0);
    const nextPledgedCents = Math.max(0, currentPledgedCents + pledgeDeltaCents);
    const nextPledgeCount = Math.max(0, currentPledgeCount + pledgeCountDelta);
    const licensingFeeCents = resolveCampaignLicensingFeeCents(campaignData);
    const pledgeTargetReached = Boolean(licensingFeeCents) && nextPledgedCents >= licensingFeeCents;
    const confirmableStatuses = new Set(["active", "licensing-pending", "theater-check", "movie-available", "tipped"]);
    const justReachedPledgeTarget = pledgeTargetReached && confirmableStatuses.has(nextStatus);
    if (justReachedPledgeTarget) {
      nextStatus = "confirmed";
    }

    const justTriggeredTheaterCheck = nextStatus === "theater-check" && currentStatus !== "theater-check";
    const now = admin.firestore.FieldValue.serverTimestamp();
    let campaignMoviesOnTrigger = null;
    if (justTriggeredTheaterCheck) {
      try {
        const campaignMovies = coerceCampaignMoviesFromData(campaignId, campaignData);
        campaignMoviesOnTrigger = campaignMovies.map((movie) => ({
          ...movie,
          availabilityStatus:
            movie.availabilityStatus === "not-checked" ? "awaiting-theater-check" : movie.availabilityStatus,
          updatedAt: now,
        }));
      } catch (error) {
        logger.warn("Could not update campaign movie availability statuses on trigger", {
          campaignId,
          error: error?.message || String(error),
        });
      }
    }

    tx.set(campaignRef, {
      counts: nextCounts,
      status: nextStatus,
      pledges: {
        totalPledgedCents: nextPledgedCents,
        count: nextPledgeCount,
        ...(licensingFeeCents ? {licensingFeeCents} : {}),
      },
      updated_at: now,
      ...(campaignMoviesOnTrigger
        ? {
          campaignMovies: campaignMoviesOnTrigger,
          choices: campaignMoviesOnTrigger.map((movie) => toLegacyChoiceFromCampaignMovie(movie)),
        }
        : {}),
      workflow: {
        ...(campaignData.workflow && typeof campaignData.workflow === "object" ? campaignData.workflow : {}),
        ...(justTriggeredTheaterCheck ? {theaterCheckTriggeredAt: now} : {}),
        ...(justReachedPledgeTarget ? {pledgeTargetReachedAt: now} : {}),
      },
    }, {merge: true});

    if (campaignMoviesOnTrigger) {
      campaignMoviesOnTrigger.forEach((movie) => {
        tx.set(campaignRef.collection("campaign_movies").doc(movie.campaignMovieId), {
          availabilityStatus: movie.availabilityStatus,
          updatedAt: now,
          updated_at: now,
        }, {merge: true});
      });
    }

    if (level === "none") {
      if (supporterSnap.exists) {
        tx.delete(supporterRef);
      }
    } else {
      const supporterCreatedAt = supporterSnap.exists
        ? (supporterSnap.data() || {}).created_at || now
        : now;
      tx.set(supporterRef, {
        uid,
        email,
        level,
        interested: newFlags.interested,
        backing: newFlags.backing,
        ...(level === "backing" && reservationPayment ? {payment: reservationPayment} : {}),
        // Downgrading from backing releases the pledge: drop the saved card.
        ...(level === "interested" && existingPaymentStatus === "card-saved"
          ? {payment: admin.firestore.FieldValue.delete()}
          : {}),
        created_at: supporterCreatedAt,
        updated_at: now,
      }, {merge: true});
    }

    if (justTriggeredTheaterCheck && !triggerLogSnap.exists) {
      tx.set(triggerLogRef, {
        campaignId,
        type: "theater-check-trigger",
        status: "queued",
        created_at: now,
        payload: {
          market: String(campaignData.market || ""),
          title: String(campaignData.title || ""),
          preferredTheaters: Array.isArray(campaignData.preferredTheaters) ? campaignData.preferredTheaters : [],
        },
      });
    }

    return {
      campaignId,
      status: nextStatus,
      counts: nextCounts,
      pledges: {
        totalPledgedCents: nextPledgedCents,
        count: nextPledgeCount,
        licensingFeeCents: licensingFeeCents || null,
      },
      viewerSupport: level === "none" ? null : level,
      justTriggeredTheaterCheck,
      justReachedPledgeTarget,
    };
  });

  logger.info("Campaign support updated", {
    campaignId,
    uid,
    level,
    status: txResult.status,
    counts: txResult.counts,
    justTriggeredTheaterCheck: txResult.justTriggeredTheaterCheck,
  });

  return {
    ok: true,
    ...txResult,
  };
});

exports.adminSetCampaignStatus = onCall({secrets: [STRIPE_SECRET_KEY]}, async (request) => {
  const uid = request.auth?.uid || "";
  const authEmail = normalizeEmail(request.auth?.token?.email);
  if (!uid || !authEmail) {
    throw new HttpsError("unauthenticated", "Sign in is required.");
  }
  if (authEmail !== CAMPAIGN_EDITOR_EMAIL) {
    throw new HttpsError("permission-denied", `Only ${CAMPAIGN_EDITOR_EMAIL} can edit campaign status and availability.`);
  }

  const campaignId = sanitizeTextField(request.data?.campaignId, {required: true, maxLength: 120});
  const status = sanitizeCampaignStatus(request.data?.status);
  const selectedMovieTitle = sanitizeTextField(request.data?.selectedMovieTitle, {required: false, maxLength: 200});
  const hasTicketUrlField = Object.prototype.hasOwnProperty.call(request.data || {}, "ticketUrl");
  const ticketUrlInput = hasTicketUrlField
    ? sanitizeTextField(request.data?.ticketUrl, {required: false, maxLength: 500})
    : null;
  const ticketUrlCandidate = hasTicketUrlField ? String(ticketUrlInput || "").trim().replace(/\/+$/g, "") : "";
  if (ticketUrlCandidate && !/^https?:\/\/.+/i.test(ticketUrlCandidate)) {
    throw new HttpsError("invalid-argument", "Ticket URL must begin with http:// or https://.");
  }
  const ticketUrl = hasTicketUrlField ? (ticketUrlCandidate || null) : null;
  const hasTicketPriceField = Object.prototype.hasOwnProperty.call(request.data || {}, "ticketPrice");
  let ticketPriceCents;
  if (hasTicketPriceField) {
    const ticketPrice = sanitizeCurrencyField(request.data?.ticketPrice);
    ticketPriceCents = ticketPrice ? Math.round(ticketPrice * 100) : null;
    if (ticketPriceCents !== null && ticketPriceCents < MIN_CHARGEABLE_CENTS) {
      throw new HttpsError("invalid-argument", "Ticket price must be at least $0.50.");
    }
  }
  const hasLicensingFeeField = Object.prototype.hasOwnProperty.call(request.data || {}, "licensingFee");
  let licensingFeeCents;
  if (hasLicensingFeeField) {
    const licensingFee = sanitizeCurrencyField(request.data?.licensingFee);
    licensingFeeCents = licensingFee ? Math.round(licensingFee * 100) : null;
  }
  const hasDateStartField = Object.prototype.hasOwnProperty.call(request.data || {}, "dateRangeStart");
  const hasDateEndField = Object.prototype.hasOwnProperty.call(request.data || {}, "dateRangeEnd");
  let dateRangeStart = null;
  let dateRangeEnd = null;
  if (hasDateStartField || hasDateEndField) {
    const startRaw = String(request.data?.dateRangeStart || request.data?.dateRangeEnd || "").trim();
    const endRaw = String(request.data?.dateRangeEnd || request.data?.dateRangeStart || "").trim();
    if (startRaw || endRaw) {
      dateRangeStart = sanitizeCampaignDate(startRaw, "dateRangeStart");
      dateRangeEnd = sanitizeCampaignDate(endRaw, "dateRangeEnd");
      if (dateRangeEnd < dateRangeStart) {
        throw new HttpsError("invalid-argument", "dateRangeEnd must be on or after dateRangeStart.");
      }
    }
  }
  const hasDateRangePatch = Boolean(dateRangeStart && dateRangeEnd);
  const licensingStatus = sanitizeCampaignLicensingStatus(request.data?.licensingStatus);
  const movieAvailabilityPatch = sanitizeMovieAvailabilityPatch(request.data?.movieAvailabilityByCampaignMovieId);
  const note = sanitizeTextField(request.data?.note, {required: false, maxLength: 800});

  const campaignRef = db.collection("campaigns").doc(campaignId);
  const campaignDoc = await campaignRef.get();
  if (!campaignDoc.exists) {
    throw new HttpsError("not-found", "Campaign not found.");
  }

  const now = admin.firestore.FieldValue.serverTimestamp();
  const nowIso = new Date().toISOString();
  const campaignData = campaignDoc.data() || {};
  const existingCampaignMovies = coerceCampaignMoviesFromData(campaignId, campaignData);
  let campaignMoviesPatch = null;
  if (Object.keys(movieAvailabilityPatch).length > 0) {
    campaignMoviesPatch = existingCampaignMovies.map((movie) => {
      const nextStatus = movieAvailabilityPatch[movie.campaignMovieId];
      if (!nextStatus) return movie;
      return {
        ...movie,
        availabilityStatus: nextStatus,
        updatedAt: nowIso,
      };
    });
  }

  const moviesForStatusEvaluation = campaignMoviesPatch || existingCampaignMovies;
  const rankedMovies = rankCampaignMovies(moviesForStatusEvaluation);
  const fallbackSelectedMovieTitle = rankedMovies[0]?.title || "";
  const effectiveSelectedMovieTitle =
    selectedMovieTitle ||
    String(campaignData.selectedMovieTitle || "").trim() ||
    fallbackSelectedMovieTitle;

  const selectedMovie = moviesForStatusEvaluation.find(
    (movie) => normalizeMovieTitle(movie.title) === normalizeMovieTitle(effectiveSelectedMovieTitle),
  ) || null;
  const selectedMovieAvailable = selectedMovie?.availabilityStatus === "available";
  const hasScreeningDate = Boolean(
    String(campaignData.screeningDateTime || "").trim() ||
    String(campaignData?.deadTimeSlot?.screeningDateTime || "").trim(),
  );

  let nextStatus = status;
  if (
    selectedMovieAvailable &&
    hasScreeningDate &&
    (status === "active" || status === "licensing-pending" || status === "theater-check" || status === "movie-available")
  ) {
    nextStatus = "scheduled";
  }

  // Scheduling/confirming triggers pledge charges, so a funding target
  // (licensing fee) or legacy ticket price must exist first (only enforced
  // while Stripe payments are configured).
  if ((nextStatus === "scheduled" || nextStatus === "confirmed") && getStripeClient()) {
    const effectiveCampaign = {
      ...campaignData,
      ...(hasTicketPriceField ? {ticketPriceCents} : {}),
      ...(hasLicensingFeeField ? {licensingFeeCents} : {}),
    };
    if (!campaignRequiresPledge(effectiveCampaign)) {
      throw new HttpsError(
        "failed-precondition",
        "Set a licensing fee (or ticket price) before confirming/scheduling this campaign so pledges can be charged.",
      );
    }
  }

  // Admin date change: update the campaign window, regenerate the label, and
  // shift any concrete screening datetime to the new end date (keeping time).
  let dateRangePatch = {};
  if (hasDateRangePatch) {
    const shiftDateTime = (value) => {
      const raw = String(value || "").trim();
      if (!raw) return null;
      const timePart = raw.includes("T") ? raw.split("T")[1] : "19:00:00";
      return `${dateRangeEnd}T${timePart}`;
    };
    const existingScreeningDateTime = String(campaignData.screeningDateTime || "").trim();
    const slot = campaignData.deadTimeSlot && typeof campaignData.deadTimeSlot === "object"
      ? campaignData.deadTimeSlot
      : null;
    dateRangePatch = {
      campaignWindow: {startDate: dateRangeStart, endDate: dateRangeEnd},
      dateWindowLabel: dateRangeStart === dateRangeEnd
        ? dateRangeStart
        : buildDateRangeWindowLabel(dateRangeStart, dateRangeEnd),
      ...(existingScreeningDateTime ? {screeningDateTime: shiftDateTime(existingScreeningDateTime)} : {}),
      ...(slot
        ? {
          deadTimeSlot: {
            dateRangeStart,
            dateRangeEnd,
            ...(String(slot.screeningDateTime || "").trim()
              ? {screeningDateTime: shiftDateTime(slot.screeningDateTime)}
              : {}),
          },
        }
        : {}),
    };
  }

  const patch = {
    status: nextStatus,
    updated_at: now,
    updated_by: authEmail,
    ...dateRangePatch,
    ...(effectiveSelectedMovieTitle ? {selectedMovieTitle: effectiveSelectedMovieTitle} : {}),
    ...(hasTicketUrlField ? {ticketUrl} : {}),
    ...(hasTicketPriceField ? {ticketPriceCents} : {}),
    ...(hasLicensingFeeField ? {licensingFeeCents} : {}),
    ...(campaignMoviesPatch
      ? {
        campaignMovies: campaignMoviesPatch,
        choices: campaignMoviesPatch.map((movie) => toLegacyChoiceFromCampaignMovie(movie)),
      }
      : {}),
    ...(licensingStatus ? {licensing: {status: licensingStatus, checkedAt: now, checkedByTheater: authEmail}} : {}),
  };

  await campaignRef.set(patch, {merge: true});

  if (campaignMoviesPatch) {
    const batch = db.batch();
    campaignMoviesPatch.forEach((movie) => {
      batch.set(campaignRef.collection("campaign_movies").doc(movie.campaignMovieId), {
        availabilityStatus: movie.availabilityStatus,
        updatedAt: now,
        updated_at: now,
      }, {merge: true});
    });
    await batch.commit();
  }

  if (note) {
    await campaignRef.collection("admin_updates").add({
      note,
      status: nextStatus,
      selectedMovieTitle: effectiveSelectedMovieTitle || null,
      ticketUrl: hasTicketUrlField ? ticketUrl : null,
      licensingStatus: licensingStatus || null,
      movieAvailabilityByCampaignMovieId: Object.keys(movieAvailabilityPatch).length > 0 ? movieAvailabilityPatch : null,
      created_at: now,
      created_by: authEmail,
    });
  }

  logger.info("Admin set campaign status", {
    campaignId,
    status: nextStatus,
    selectedMovieTitle: effectiveSelectedMovieTitle || null,
    ticketUrl: hasTicketUrlField ? ticketUrl : null,
    licensingStatus: licensingStatus || null,
    adminEmail: authEmail,
  });

  return {
    ok: true,
    campaignId,
    status: nextStatus,
    selectedMovieTitle: effectiveSelectedMovieTitle || null,
    ticketUrl: hasTicketUrlField ? ticketUrl : null,
    licensingStatus: licensingStatus || null,
    ...(hasDateRangePatch
      ? {
        dateWindowLabel: dateRangePatch.dateWindowLabel,
        campaignWindow: {startDate: dateRangeStart, endDate: dateRangeEnd},
      }
      : {}),
    updatedBy: authEmail,
  };
});

exports.submitMovieSuggestion = onCall(async (request) => {
  const title = sanitizeTextField(request.data?.title, {required: true, maxLength: 200});
  const yearRaw = sanitizeTextField(request.data?.year, {maxLength: 4});
  const genre = sanitizeTextField(request.data?.genre, {maxLength: 80});
  const why = sanitizeTextField(request.data?.why, {required: true, maxLength: 1200});
  const link = sanitizeTextField(request.data?.link, {maxLength: 500});

  const year = yearRaw && /^\d{4}$/.test(yearRaw) ? yearRaw : "";

  await db.collection("movie_suggestions").add({
    title,
    year,
    genre,
    why,
    link,
    status: "new",
    source: "web",
    created_at: admin.firestore.FieldValue.serverTimestamp(),
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
  });

  logger.info("Movie suggestion submitted", {title, genre});
  return {ok: true};
});

exports.submitTheaterPetition = onCall(async (request) => {
  const name = sanitizeTextField(request.data?.name, {required: true, maxLength: 120});
  const email = sanitizeEmail(request.data?.email);
  const theaterName = sanitizeTextField(request.data?.theaterName, {required: true, maxLength: 200});
  const city = sanitizeTextField(request.data?.city, {required: true, maxLength: 120});
  const message = sanitizeTextField(request.data?.message, {maxLength: 1200});

  const theaterEmail = sanitizeTextField(request.data?.theaterEmail, {maxLength: 320});
  const normalizedTheaterEmail = theaterEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(theaterEmail)
    ? theaterEmail.toLowerCase()
    : "";

  const payload = {
    name,
    email,
    theater_name: theaterName,
    city,
    message,
    status: "new",
    source: "web",
    admin_follow_up: {
      queued: true,
      owner: "",
    },
    theater_email: normalizedTheaterEmail,
    theater_email_status: normalizedTheaterEmail ? "pending" : "not-available",
    created_at: admin.firestore.FieldValue.serverTimestamp(),
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
  };

  const docRef = await db.collection("theater_petitions").add(payload);

  logger.info("Theater petition submitted", {
    petitionId: docRef.id,
    theaterName,
    city,
    theaterEmailStatus: payload.theater_email_status,
  });

  return {
    ok: true,
    petitionId: docRef.id,
    emailedTheater: payload.theater_email_status === "pending",
  };
});

exports.submitTheaterRegistration = onCall(async (request) => {
  const contactName = sanitizeTextField(request.data?.contactName, {required: true, maxLength: 120});
  const contactRole = sanitizeTextField(request.data?.contactRole, {required: false, maxLength: 120});
  const contactEmail = sanitizeEmail(request.data?.contactEmail);
  const contactPhone = sanitizeTextField(request.data?.contactPhone, {required: false, maxLength: 40});

  const theaterName = sanitizeTextField(request.data?.theaterName, {required: true, maxLength: 200});
  const theaterPlaceId = sanitizeTextField(request.data?.theaterPlaceId || request.data?.placeId, {required: false, maxLength: 200});
  const theaterKey = sanitizeTextField(request.data?.theaterKey, {required: false, maxLength: 240});
  const theaterCityStateInput = sanitizeTextField(request.data?.theaterCityState, {required: false, maxLength: 160});
  const ticketingEmailInput = sanitizeTextField(request.data?.ticketingEmail, {required: false, maxLength: 240});
  const ticketingEmail = ticketingEmailInput ? sanitizeEmail(ticketingEmailInput) : "";
  const addressLine1 = sanitizeTextField(request.data?.addressLine1, {required: false, maxLength: 200});
  const addressLine2 = sanitizeTextField(request.data?.addressLine2, {required: false, maxLength: 200});
  const city = sanitizeTextField(request.data?.city, {required: false, maxLength: 120});
  const state = sanitizeTextField(request.data?.state, {required: false, maxLength: 120});
  const postalCode = sanitizeTextField(request.data?.postalCode, {required: false, maxLength: 24});
  const country = sanitizeTextField(request.data?.country, {required: false, maxLength: 80}) || "USA";

  const websiteInput = sanitizeTextField(request.data?.website, {required: false, maxLength: 240});
  const website = websiteInput ? websiteInput.replace(/\/+$/g, "") : "";
  if (website && !/^https?:\/\/.+/i.test(website)) {
    throw new HttpsError("invalid-argument", "Website must begin with http:// or https://.");
  }

  function sanitizeOptionalInt(value, maxValue = 100000) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      throw new HttpsError("invalid-argument", "Numeric fields must be positive numbers.");
    }
    return Math.min(Math.floor(n), maxValue);
  }

  const numberOfScreens = sanitizeOptionalInt(request.data?.numberOfScreens, 1000);
  const seatingCapacity = sanitizeOptionalInt(request.data?.seatingCapacity, 1000000);
  const averageTicketPrice = sanitizeCurrencyField(request.data?.averageTicketPrice);
  const typicalLicensingFee = sanitizeCurrencyField(request.data?.typicalLicensingFee);
  const programmingNotes = sanitizeTextField(request.data?.programmingNotes, {required: false, maxLength: 2000});
  const consentToContact = request.data?.consentToContact === true;

  if (!consentToContact) {
    throw new HttpsError("invalid-argument", "Consent to contact is required.");
  }

  const ipHash = hashValue(`theater-registration:${getRequesterIp(request)}`);
  const rateLimitRef = db.collection("theater_partner_registration_rate_limits").doc(ipHash);

  await db.runTransaction(async (transaction) => {
    const rateLimitDoc = await transaction.get(rateLimitRef);
    const lastAttemptAt = rateLimitDoc.exists ? rateLimitDoc.data()?.last_attempt_at : null;
    if (lastAttemptAt && Date.now() - lastAttemptAt.toMillis() < 60 * 1000) {
      throw new HttpsError("resource-exhausted", "Please wait about a minute before submitting again.");
    }

    transaction.set(rateLimitRef, {
      last_attempt_at: admin.firestore.FieldValue.serverTimestamp(),
      updated_at: admin.firestore.FieldValue.serverTimestamp(),
    }, {merge: true});
  });

  const market = theaterCityStateInput || [city, state].filter(Boolean).join(", ") || "Unspecified market";
  const rawSlotRows = Array.isArray(request.data?.communityScreeningSlots)
    ? request.data.communityScreeningSlots.slice(0, 40)
    : [];
  const communityScreeningSlots = [];

  rawSlotRows.forEach((rawSlot, index) => {
    if (!rawSlot || typeof rawSlot !== "object") return;

    const hasInput = Boolean(
      String(rawSlot.dayOfWeek || "").trim() ||
      String(rawSlot.timeLabel || "").trim() ||
      String(rawSlot.screeningDateTime || "").trim() ||
      String(rawSlot.label || "").trim(),
    );
    if (!hasInput) return;

    const normalized = normalizeDeadTimeSlotRecord(
      {
        ...rawSlot,
        slotId: rawSlot.slotId || `partner-${index + 1}`,
      },
      {
        theaterName,
        market,
      },
    );

    if (!normalized) return;

    const notes = sanitizeTextField(rawSlot.notes, {required: false, maxLength: 300});
    communityScreeningSlots.push({
      ...normalized,
      notes: notes || null,
    });
  });

  const rawStudioRows = Array.isArray(request.data?.licensingByStudio)
    ? request.data.licensingByStudio.slice(0, 30)
    : [];
  const licensingByStudio = [];

  rawStudioRows.forEach((rawStudio) => {
    if (!rawStudio || typeof rawStudio !== "object") return;
    const studio = sanitizeTextField(rawStudio.studio || rawStudio.distributor, {
      required: false,
      maxLength: 160,
    });
    const licensingFee = sanitizeCurrencyField(rawStudio.licensingFee || rawStudio.fee);
    const notes = sanitizeTextField(rawStudio.notes, {required: false, maxLength: 300});

    if (!studio && !licensingFee && !notes) {
      return;
    }
    if (!studio) {
      throw new HttpsError("invalid-argument", "Each licensing row needs a studio/distributor name.");
    }

    licensingByStudio.push({
      studio,
      licensingFee,
      notes: notes || null,
    });
  });

  const docRef = await db.collection("theater_partner_registrations").add({
    status: "new",
    source: "web",
    contact: {
      name: contactName,
      role: contactRole || null,
      email: contactEmail,
      phone: contactPhone || null,
    },
    theater: {
      name: theaterName,
      placeId: theaterPlaceId || null,
      theaterKey: theaterKey || null,
      ticketingEmail: ticketingEmail || null,
      website: website || null,
      addressLine1: addressLine1 || null,
      addressLine2: addressLine2 || null,
      city: city || null,
      state: state || null,
      postalCode: postalCode || null,
      country,
      market,
      numberOfScreens,
      seatingCapacity,
    },
    economics: {
      averageTicketPrice,
      typicalLicensingFee,
      licensingByStudio,
    },
    communityScreeningSlots,
    notes: programmingNotes || null,
    consentToContact,
    ip_hash: ipHash,
    created_at: admin.firestore.FieldValue.serverTimestamp(),
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
  });

  const canonicalTheaterKey = theaterPlaceId
    ? `place_${toTheaterId(theaterPlaceId)}`
    : theaterKey
      ? toTheaterId(theaterKey)
      : toTheaterId(`${theaterName}|${market}`);

  await db.collection("reelsuccess_theaters").doc(canonicalTheaterKey).set({
    canonicalKey: canonicalTheaterKey,
    placeId: theaterPlaceId || null,
    theaterKey: theaterKey || null,
    theaterName,
    theaterCityState: market,
    city: city || null,
    state: state || null,
    source: "partner-registration",
    latestRegistrationId: docRef.id,
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
    created_at: admin.firestore.FieldValue.serverTimestamp(),
  }, {merge: true});

  let provisionedAccess = false;
  let mappedTheaterKey = "";
  let mappedTheaterName = "";

  const uid = request.auth?.uid || "";
  const authEmail = normalizeEmail(request.auth?.token?.email);
  if (uid && authEmail && authEmail === contactEmail) {
    const {theaterIndex} = loadReelSuccessIndexData();
    const matchedTheater = findBestTheaterMatch({
      theaterIndex,
      theaterName,
      city,
      state,
      cityState: market,
    }) || inferTheaterFromEmail(contactEmail, theaterIndex);

    mappedTheaterKey = String(matchedTheater?.theater_key || "").trim();
    mappedTheaterName = String(matchedTheater?.theater_name || theaterName).trim();
    const theaterId = mappedTheaterKey
      ? toTheaterId(mappedTheaterKey)
      : toTheaterId(`custom|${theaterName}|${market}`);

    const accessRef = db.collection("reelsuccess_access").doc("users").collection("allowed").doc(contactEmail);
    const accessPayload = {
      email: contactEmail,
      enabled: true,
      active: true,
      role: "theater_user",
      theater_id: theaterId,
      theater_name: mappedTheaterName,
      theater_city_state: market,
      source: "self_registration",
      updated_by: "self_registration",
      updated_at: admin.firestore.FieldValue.serverTimestamp(),
    };
    if (mappedTheaterKey) {
      accessPayload.theater_key = mappedTheaterKey;
    }
    await accessRef.set(accessPayload, {merge: true});

    const theaterUsersPayload = {
      email: contactEmail,
      role: "theater_user",
      active: true,
      enabled: true,
      theaterId,
      theater_id: theaterId,
      theaterName: mappedTheaterName,
      theater_name: mappedTheaterName,
      theaterCityState: market,
      theater_city_state: market,
      source: "self_registration",
      updated_at: admin.firestore.FieldValue.serverTimestamp(),
    };
    if (mappedTheaterKey) {
      theaterUsersPayload.theaterKey = mappedTheaterKey;
      theaterUsersPayload.theater_key = mappedTheaterKey;
    }
    await db.collection("theaterUsers").doc(contactEmail).set(theaterUsersPayload, {merge: true});

    const userRecord = await admin.auth().getUser(uid);
    const nextClaims = buildReelSuccessClaims({
      email: contactEmail,
      accessData: {
        role: "theater_user",
        theater_id: theaterId,
        theater_key: mappedTheaterKey,
      },
      existingClaims: userRecord.customClaims || {},
    });
    await admin.auth().setCustomUserClaims(uid, nextClaims);
    provisionedAccess = true;
  }

  logger.info("Theater registration submitted", {
    registrationId: docRef.id,
    theaterName,
    market,
    slotCount: communityScreeningSlots.length,
  });

  return {
    ok: true,
    registrationId: docRef.id,
    provisionedAccess,
    theaterKey: mappedTheaterKey || null,
    theaterName: mappedTheaterName || theaterName,
  };
});

exports.joinMovieChatRoom = onCall(async (request) => {
  const movieTitle = sanitizeMovieTitle(request.data?.movieTitle);
  const roomCode = sanitizeRoomCode(request.data?.roomCode);
  const displayName = sanitizeTextField(request.data?.displayName, {maxLength: 40});
  const participantId = sanitizeParticipantId(request.data?.participantId);
  const threadId = buildMovieChatThreadId(movieTitle);

  const threadRef = db.collection("threads").doc(threadId);
  const memberRef = threadRef.collection("members").doc(participantId);

  await db.runTransaction(async (transaction) => {
    const threadDoc = await transaction.get(threadRef);
    const now = admin.firestore.FieldValue.serverTimestamp();
    const roomCodeHash = hashValue(roomCode);

    if (!threadDoc.exists) {
      transaction.set(threadRef, {
        threadId,
        movieTitle,
        movieKey: buildMovieChatKey(movieTitle),
        roomCodeHash,
        codeRequired: true,
        messageCount: 0,
        createdAt: now,
        updatedAt: now,
        createdBy: participantId,
      });
    } else {
      const threadData = threadDoc.data() || {};
      const configuredRoomCodeHash = String(threadData.roomCodeHash || "").trim();

      if (!configuredRoomCodeHash) {
        throw new HttpsError(
          "failed-precondition",
          "Room code is not configured for this movie chat yet.",
        );
      }

      if (configuredRoomCodeHash !== roomCodeHash) {
        throw new HttpsError("permission-denied", "Incorrect room code.");
      }

      transaction.set(threadRef, {
        updatedAt: now,
      }, {merge: true});
    }

    transaction.set(memberRef, {
      participantId,
      movieTitle,
      displayName,
      joinedAt: now,
      updatedAt: now,
      verifiedByRoomCode: true,
    }, {merge: true});
  });

  return {
    ok: true,
    threadId,
    movieTitle,
  };
});

exports.sendMovieChatMessage = onCall(async (request) => {
  const threadId = sanitizeMovieChatThreadId(request.data?.threadId);
  const roomCode = sanitizeRoomCode(request.data?.roomCode);
  const participantId = sanitizeParticipantId(request.data?.participantId);
  const text = sanitizeTextField(request.data?.text, {required: true, maxLength: 500});

  const threadRef = db.collection("threads").doc(threadId);
  const memberRef = threadRef.collection("members").doc(participantId);
  const messageRef = threadRef.collection("messages").doc();

  await db.runTransaction(async (transaction) => {
    const [threadDoc, memberDoc] = await Promise.all([
      transaction.get(threadRef),
      transaction.get(memberRef),
    ]);

    if (!threadDoc.exists) {
      throw new HttpsError("not-found", "Movie chat room not found.");
    }

    const threadData = threadDoc.data() || {};
    const configuredRoomCodeHash = String(threadData.roomCodeHash || "").trim();
    if (!configuredRoomCodeHash) {
      throw new HttpsError("failed-precondition", "Room code is not configured for this movie chat.");
    }
    if (configuredRoomCodeHash !== hashValue(roomCode)) {
      throw new HttpsError("permission-denied", "Incorrect room code.");
    }

    if (!memberDoc.exists) {
      throw new HttpsError("permission-denied", "Join the room with a valid code first.");
    }

    const memberData = memberDoc.data() || {};
    const nowMillis = Date.now();
    const lastSentAt = memberData.lastSentAt;
    if (
      lastSentAt &&
      typeof lastSentAt.toMillis === "function" &&
      nowMillis - lastSentAt.toMillis() < 1200
    ) {
      throw new HttpsError("resource-exhausted", "You are sending messages too quickly.");
    }

    const movieTitle = String(threadData.movieTitle || "").trim() || "Untitled movie";
    const movieKey = String(threadData.movieKey || "").trim() || buildMovieChatKey(movieTitle);
    const displayName = sanitizeTextField(memberData.displayName, {maxLength: 40}) || "Guest";
    const now = admin.firestore.FieldValue.serverTimestamp();

    transaction.set(messageRef, {
      threadId,
      movieTitle,
      movieKey,
      participantId,
      displayName,
      text,
      createdAt: now,
      createdAtClient: nowMillis,
    });

    transaction.set(threadRef, {
      updatedAt: now,
      lastMessageAt: now,
      lastMessagePreview: text.slice(0, 120),
      messageCount: Number(threadData.messageCount || 0) + 1,
    }, {merge: true});

    transaction.set(memberRef, {
      updatedAt: now,
      lastSentAt: now,
    }, {merge: true});
  });

  return {
    ok: true,
    threadId,
    messageId: messageRef.id,
  };
});

exports.joinCampaignDiscussion = onCall(async (request) => {
  const uid = request.auth?.uid || "";
  const authEmail = normalizeEmail(request.auth?.token?.email);
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in is required to join campaign discussion.");
  }

  const campaignId = sanitizeCampaignId(request.data?.campaignId);
  const campaignRef = db.collection("campaigns").doc(campaignId);
  const campaignDoc = await campaignRef.get();
  if (!campaignDoc.exists) {
    throw new HttpsError("not-found", "Campaign not found.");
  }

  const campaignData = campaignDoc.data() || {};
  const threadId = buildCampaignDiscussionThreadId(campaignId);
  const threadRef = db.collection("threads").doc(threadId);
  const memberRef = threadRef.collection("members").doc(uid);
  const displayName = sanitizeTextField(
    request.auth?.token?.name || request.auth?.token?.email || "",
    {required: false, maxLength: 40},
  ) || "Member";

  await db.runTransaction(async (transaction) => {
    const threadDoc = await transaction.get(threadRef);
    const now = admin.firestore.FieldValue.serverTimestamp();

    if (!threadDoc.exists) {
      transaction.set(threadRef, {
        threadId,
        threadType: "campaign-discussion",
        campaignId,
        campaignTitle: String(campaignData.title || "Untitled campaign").slice(0, 200),
        codeRequired: false,
        messageCount: 0,
        createdAt: now,
        updatedAt: now,
        createdBy: uid,
      });
    } else {
      transaction.set(threadRef, {
        updatedAt: now,
      }, {merge: true});
    }

    transaction.set(memberRef, {
      participantId: uid,
      userId: uid,
      email: authEmail || null,
      displayName,
      joinedAt: now,
      updatedAt: now,
      verifiedByAuth: true,
    }, {merge: true});
  });

  return {
    ok: true,
    threadId,
    campaignId,
  };
});

exports.sendCampaignDiscussionMessage = onCall(async (request) => {
  const uid = request.auth?.uid || "";
  const authEmail = normalizeEmail(request.auth?.token?.email);
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in is required to comment.");
  }

  const campaignId = sanitizeCampaignId(request.data?.campaignId);
  const campaignMovieId = sanitizeOptionalCampaignMovieId(request.data?.campaignMovieId);
  const text = sanitizeTextField(request.data?.body || request.data?.text, {required: true, maxLength: 500});

  const campaignRef = db.collection("campaigns").doc(campaignId);
  const threadId = buildCampaignDiscussionThreadId(campaignId);
  const threadRef = db.collection("threads").doc(threadId);
  const memberRef = threadRef.collection("members").doc(uid);
  const messageRef = threadRef.collection("messages").doc();

  await db.runTransaction(async (transaction) => {
    const [campaignDoc, threadDoc, memberDoc] = await Promise.all([
      transaction.get(campaignRef),
      transaction.get(threadRef),
      transaction.get(memberRef),
    ]);

    if (!campaignDoc.exists) {
      throw new HttpsError("not-found", "Campaign not found.");
    }

    const campaignData = campaignDoc.data() || {};
    const campaignMovies = coerceCampaignMoviesFromData(campaignId, campaignData);
    if (campaignMovieId && !campaignMovies.some((movie) => movie.campaignMovieId === campaignMovieId)) {
      throw new HttpsError("invalid-argument", "Invalid campaignMovieId.");
    }

    const now = admin.firestore.FieldValue.serverTimestamp();
    const nowMillis = Date.now();
    const displayName = sanitizeTextField(
      request.auth?.token?.name || request.auth?.token?.email || "",
      {required: false, maxLength: 40},
    ) || "Member";

    if (memberDoc.exists) {
      const memberData = memberDoc.data() || {};
      const lastSentAt = memberData.lastSentAt;
      if (
        lastSentAt &&
        typeof lastSentAt.toMillis === "function" &&
        nowMillis - lastSentAt.toMillis() < 1200
      ) {
        throw new HttpsError("resource-exhausted", "You are sending messages too quickly.");
      }
    }

    if (!threadDoc.exists) {
      transaction.set(threadRef, {
        threadId,
        threadType: "campaign-discussion",
        campaignId,
        campaignTitle: String(campaignData.title || "Untitled campaign").slice(0, 200),
        codeRequired: false,
        messageCount: 0,
        createdAt: now,
        updatedAt: now,
        createdBy: uid,
      });
    }

    transaction.set(messageRef, {
      threadId,
      threadType: "campaign-discussion",
      campaignId,
      campaignMovieId: campaignMovieId || null,
      participantId: uid,
      userId: uid,
      userEmail: authEmail || null,
      displayName,
      text,
      body: text,
      createdAt: now,
      createdAtClient: nowMillis,
      updatedAt: now,
    });

    const existingCount = threadDoc.exists ? Number((threadDoc.data() || {}).messageCount || 0) : 0;
    transaction.set(threadRef, {
      updatedAt: now,
      lastMessageAt: now,
      lastMessagePreview: text.slice(0, 120),
      messageCount: existingCount + 1,
    }, {merge: true});

    transaction.set(memberRef, {
      participantId: uid,
      userId: uid,
      email: authEmail || null,
      displayName,
      joinedAt: memberDoc.exists ? (memberDoc.data() || {}).joinedAt || now : now,
      updatedAt: now,
      lastSentAt: now,
      verifiedByAuth: true,
    }, {merge: true});
  });

  return {
    ok: true,
    campaignId,
    threadId,
    commentId: messageRef.id,
  };
});

exports.reelSuccessListTheaters = onCall(REELSUCCESS_CALL_OPTIONS, async (request) => {
  await assertReelSuccessRequester(request);
  const {theaterIndex, metadata} = loadReelSuccessIndexData();

  const query = normalizeSearchQuery(request.data?.query);
  const limit = sanitizePositiveInt(request.data?.limit, 5000, 10000);

  let filtered = theaterIndex;
  if (query) {
    filtered = theaterIndex
      .map((row) => ({row, score: scoreTheaterQueryMatch(row, query)}))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.row);
  }

  return {
    ok: true,
    total: filtered.length,
    limit,
    dataVersion: metadata?.created_at || null,
    theaters: filtered.slice(0, limit),
  };
});

exports.publicListTheaters = onCall(async (request) => {
  const {theaterIndex, metadata} = loadReelSuccessIndexData();

  const query = normalizeSearchQuery(request.data?.query);
  const limit = sanitizePositiveInt(request.data?.limit, 5000, 10000);

  let filtered = theaterIndex;
  if (query) {
    filtered = theaterIndex
      .map((row) => ({row, score: scoreTheaterQueryMatch(row, query)}))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.row);
  }

  return {
    ok: true,
    total: filtered.length,
    limit,
    dataVersion: metadata?.created_at || null,
    theaters: filtered.slice(0, limit),
  };
});

exports.reelSuccessUpsertCanonicalTheater = onCall(REELSUCCESS_CALL_OPTIONS, async (request) => {
  const requester = await assertReelSuccessRequester(request);

  const theaterName = sanitizeTextField(request.data?.theaterName || request.data?.theater_name, {
    required: true,
    maxLength: 200,
  });
  const theaterCityState = sanitizeTextField(request.data?.theaterCityState || request.data?.theater_city_state, {
    required: false,
    maxLength: 160,
  });
  const city = sanitizeTextField(request.data?.city, {required: false, maxLength: 120});
  const state = sanitizeTextField(request.data?.state, {required: false, maxLength: 120});

  const placeId = sanitizeTextField(request.data?.placeId || request.data?.place_id, {
    required: false,
    maxLength: 200,
  });
  const theaterKey = sanitizeTextField(request.data?.theaterKey || request.data?.theater_key, {
    required: false,
    maxLength: 240,
  });

  const cityState = theaterCityState || [city, state].filter(Boolean).join(", ");
  const fallbackKey = toTheaterId(`${theaterName}|${cityState || "manual"}`);
  const canonicalKey = placeId
    ? `place_${toTheaterId(placeId)}`
    : theaterKey
      ? toTheaterId(theaterKey)
      : fallbackKey;

  const docRef = db.collection("reelsuccess_theaters").doc(canonicalKey);
  await docRef.set({
    canonicalKey,
    placeId: placeId || null,
    theaterKey: theaterKey || null,
    theaterName,
    theaterCityState: cityState || null,
    city: city || null,
    state: state || null,
    source: "reelsuccess-switcher",
    updatedBy: requester.email || requester.uid,
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
    created_at: admin.firestore.FieldValue.serverTimestamp(),
  }, {merge: true});

  return {
    ok: true,
    canonicalKey,
    placeId: placeId || null,
  };
});

function extractZipFromText(value) {
  const match = String(value || "").match(/\b(\d{5})(?:-\d{4})?\b/);
  return match ? match[1] : null;
}

function parseCensusCount(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0;
}

function parseCensusApiArray(body) {
  if (!Array.isArray(body) || body.length < 2 || !Array.isArray(body[0]) || !Array.isArray(body[1])) {
    return null;
  }
  const headers = body[0];
  const values = body[1];
  return (code) => {
    const index = headers.indexOf(code);
    return index >= 0 ? parseCensusCount(values[index]) : 0;
  };
}

const CENSUS_AGE_AND_ETHNICITY_VARS = [
  "B01001_002E", "B01001_003E", "B01001_004E", "B01001_005E", "B01001_006E", "B01001_007E",
  "B01001_008E", "B01001_009E", "B01001_010E", "B01001_011E", "B01001_012E", "B01001_013E",
  "B01001_014E", "B01001_015E", "B01001_016E", "B01001_017E", "B01001_018E", "B01001_019E",
  "B01001_020E", "B01001_021E", "B01001_022E", "B01001_023E", "B01001_024E", "B01001_025E",
  "B01001_026E", "B01001_027E", "B01001_028E", "B01001_029E", "B01001_030E", "B01001_031E",
  "B01001_032E", "B01001_033E", "B01001_034E", "B01001_035E", "B01001_036E", "B01001_037E",
  "B01001_038E", "B01001_039E", "B01001_040E", "B01001_041E", "B01001_042E", "B01001_043E",
  "B01001_044E", "B01001_045E", "B01001_046E", "B01001_047E", "B01001_048E", "B01001_049E",
  "B03002_003E", "B03002_004E", "B03002_005E", "B03002_006E", "B03002_007E", "B03002_008E",
  "B03002_009E", "B03002_012E",
];

const US_STATE_ABBR_TO_FIPS = {
  AL: "01", AK: "02", AZ: "04", AR: "05", CA: "06", CO: "08", CT: "09", DE: "10", FL: "12", GA: "13",
  HI: "15", ID: "16", IL: "17", IN: "18", IA: "19", KS: "20", KY: "21", LA: "22", ME: "23", MD: "24",
  MA: "25", MI: "26", MN: "27", MS: "28", MO: "29", MT: "30", NE: "31", NV: "32", NH: "33", NJ: "34",
  NM: "35", NY: "36", NC: "37", ND: "38", OH: "39", OK: "40", OR: "41", PA: "42", RI: "44", SC: "45",
  SD: "46", TN: "47", TX: "48", UT: "49", VT: "50", VA: "51", WA: "53", WV: "54", WI: "55", WY: "56",
  DC: "11",
};

function getCensusApiKeyOrDefault() {
  let censusApiKey = "DEMO_KEY";
  try {
    censusApiKey = String(CENSUS_API_KEY.value() || "DEMO_KEY").trim() || "DEMO_KEY";
  } catch {
    censusApiKey = "DEMO_KEY";
  }
  return censusApiKey;
}

function normalizeCityForCensusMatch(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\b(city|town|village|borough|township|municipality|cdp)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildCensusBreakdown(get) {
  const age0to17 = get("B01001_003E") + get("B01001_004E") + get("B01001_005E") + get("B01001_006E")
    + get("B01001_027E") + get("B01001_028E") + get("B01001_029E") + get("B01001_030E");
  const age18to34 = get("B01001_007E") + get("B01001_008E") + get("B01001_009E") + get("B01001_010E")
    + get("B01001_011E") + get("B01001_012E") + get("B01001_031E") + get("B01001_032E")
    + get("B01001_033E") + get("B01001_034E") + get("B01001_035E") + get("B01001_036E");
  const age35to54 = get("B01001_013E") + get("B01001_014E") + get("B01001_015E") + get("B01001_016E")
    + get("B01001_037E") + get("B01001_038E") + get("B01001_039E") + get("B01001_040E");
  const age55plus = get("B01001_017E") + get("B01001_018E") + get("B01001_019E") + get("B01001_020E")
    + get("B01001_021E") + get("B01001_022E") + get("B01001_023E") + get("B01001_024E") + get("B01001_025E")
    + get("B01001_041E") + get("B01001_042E") + get("B01001_043E") + get("B01001_044E") + get("B01001_045E")
    + get("B01001_046E") + get("B01001_047E") + get("B01001_048E") + get("B01001_049E");

  const male = get("B01001_002E");
  const female = get("B01001_026E");
  const white = get("B03002_003E");
  const black = get("B03002_004E");
  const asian = get("B03002_006E");
  const hispanic = get("B03002_012E");
  const otherNonHispanic = get("B03002_005E") + get("B03002_007E") + get("B03002_008E") + get("B03002_009E");

  return {
    age: {
      "0-17": age0to17,
      "18-34": age18to34,
      "35-54": age35to54,
      "55+": age55plus,
    },
    ethnicity: {
      "White (non-Hispanic)": white,
      "Black (non-Hispanic)": black,
      "Asian": asian,
      "Hispanic": hispanic,
      "Other (non-Hispanic)": otherNonHispanic,
    },
    gender: {
      "Male": male,
      "Female": female,
    },
  };
}

async function fetchCensusGettersByZip(zipCode) {
  const endpoint = "https://api.census.gov/data/2022/acs/acs5";
  const censusApiKey = getCensusApiKeyOrDefault();

  const query = ["NAME", ...CENSUS_AGE_AND_ETHNICITY_VARS].join(",");
  const url = `${endpoint}?get=${encodeURIComponent(query)}&for=zip%20code%20tabulation%20area:${zipCode}&key=${encodeURIComponent(censusApiKey)}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Census API request failed (${response.status}).`);
  }

  const rawBody = await response.text();
  let body = null;
  try {
    body = JSON.parse(rawBody);
  } catch {
    throw new Error("Census API returned a non-JSON response.");
  }

  const getter = parseCensusApiArray(body);
  if (getter) {
    return {get: getter, source: "census-api"};
  }

  const message = typeof body?.error === "string"
    ? body.error
    : "Census API returned an unexpected response shape.";
  throw new Error(message);
}

async function fetchCensusGettersByCity(city, stateAbbr) {
  const normalizedState = String(stateAbbr || "").trim().toUpperCase();
  const stateFips = US_STATE_ABBR_TO_FIPS[normalizedState];
  if (!stateFips) {
    throw new Error(`Unsupported or missing state abbreviation: ${stateAbbr || "unknown"}`);
  }

  const endpoint = "https://api.census.gov/data/2022/acs/acs5";
  const censusApiKey = getCensusApiKeyOrDefault();
  const query = ["NAME", ...CENSUS_AGE_AND_ETHNICITY_VARS].join(",");
  const url = `${endpoint}?get=${encodeURIComponent(query)}&for=place:*&in=state:${stateFips}&key=${encodeURIComponent(censusApiKey)}`;
  const response = await fetch(url);
  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    const preview = String(bodyText || "").slice(0, 180).replace(/\s+/g, " ").trim();
    throw new Error(`Census city API request failed (${response.status})${preview ? `: ${preview}` : "."}`);
  }

  const rawBody = await response.text();
  let body = null;
  try {
    body = JSON.parse(rawBody);
  } catch {
    throw new Error("Census city API returned a non-JSON response.");
  }

  if (!Array.isArray(body) || body.length < 2 || !Array.isArray(body[0])) {
    throw new Error("Census city API returned an unexpected response shape.");
  }

  const headers = body[0];
  const cityRows = body.slice(1).filter((row) => Array.isArray(row));
  const requestedCity = normalizeCityForCensusMatch(city);
  if (!requestedCity) {
    throw new Error("A valid city value is required.");
  }

  let selectedRow = null;
  for (const row of cityRows) {
    const rawName = String(row[0] || "");
    const placeName = normalizeCityForCensusMatch(rawName.split(",")[0]);
    if (placeName === requestedCity) {
      selectedRow = row;
      break;
    }
  }

  if (!selectedRow) {
    for (const row of cityRows) {
      const rawName = String(row[0] || "");
      const placeName = normalizeCityForCensusMatch(rawName.split(",")[0]);
      if (placeName.includes(requestedCity) || requestedCity.includes(placeName)) {
        selectedRow = row;
        break;
      }
    }
  }

  if (!selectedRow) {
    throw new Error(`Could not find Census place row for ${city}, ${stateAbbr}.`);
  }

  const get = (code) => {
    const index = headers.indexOf(code);
    return index >= 0 ? parseCensusCount(selectedRow[index]) : 0;
  };

  return {
    get,
    source: "census-api-city",
    placeName: String(selectedRow[0] || `${city}, ${stateAbbr}`),
  };
}

async function fetchCensusReporterGettersByZip(zipCode) {
  const geoId = `86000US${zipCode}`;
  const url = `https://api.censusreporter.org/1.0/data/show/latest?table_ids=B01001,B03002&geo_ids=${geoId}`;
  const response = await fetch(url, {
    headers: {
      "user-agent": "ReelVotes/1.0 (contact: rohan@reelvotes.com)",
      "accept": "application/json",
    },
  });
  if (!response.ok) {
    throw new Error(`Census Reporter request failed (${response.status}).`);
  }
  const body = await response.json();
  const estimate01001 = body?.data?.[geoId]?.B01001?.estimate || {};
  const estimate03002 = body?.data?.[geoId]?.B03002?.estimate || {};
  const get = (code) => {
    const normalized = String(code || "")
      .replace(/_/g, "")
      .replace(/E$/i, "");
    const value = normalized.startsWith("B01001")
      ? estimate01001[normalized]
      : estimate03002[normalized];
    return parseCensusCount(value);
  };
  return {get, source: "census-reporter"};
}

function normalizedTheaterKey(value) {
  return String(value || "").trim().toLowerCase();
}

function getAddressHintForTheaterKey(theaterKey) {
  const direct = REELSUCCESS_THEATER_ADDRESS_HINTS.get(theaterKey);
  if (direct) return String(direct).trim();

  const normalized = normalizedTheaterKey(theaterKey);
  for (const [key, hint] of REELSUCCESS_THEATER_ADDRESS_HINTS.entries()) {
    if (normalizedTheaterKey(key) === normalized) return String(hint || "").trim();
  }
  return "";
}

function getZipFallbackForTheaterKey(theaterKey, theaterName = "") {
  const direct = REELSUCCESS_THEATER_ZIP_FALLBACKS.get(theaterKey);
  if (direct) return extractZipFromText(direct);

  const normalized = normalizedTheaterKey(theaterKey);
  for (const [key, zip] of REELSUCCESS_THEATER_ZIP_FALLBACKS.entries()) {
    if (normalizedTheaterKey(key) === normalized) return extractZipFromText(zip);
  }

  // Fuzzy fallback for known venue aliases.
  const combined = `${normalizedTheaterKey(theaterKey)} ${String(theaterName || "").toLowerCase()}`;
  if (combined.includes("new parkway")) return "94612";
  return null;
}

async function lookupZipViaNominatim(queryText) {
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&countrycodes=us&limit=1&q=${encodeURIComponent(queryText)}`;
  const response = await fetch(url, {
    headers: {
      "accept": "application/json",
      "user-agent": "ReelVotes/1.0 (ReelSuccess ZIP lookup)",
    },
  });
  if (!response.ok) return null;

  const rows = await response.json();
  if (!Array.isArray(rows) || !rows.length) return null;
  const row = rows[0] || {};
  const fromAddress = extractZipFromText(row?.address?.postcode || "");
  if (fromAddress) return fromAddress;
  return extractZipFromText(row?.display_name || "");
}

async function lookupZipViaCensus(queryText) {
  const url = `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=${encodeURIComponent(queryText)}&benchmark=Public_AR_Current&format=json`;
  const response = await fetch(url);
  if (!response.ok) return null;

  const body = await response.json();
  const matches = body?.result?.addressMatches;
  if (!Array.isArray(matches) || !matches.length) return null;

  const fromComponents = extractZipFromText(matches[0]?.addressComponents?.zip || "");
  if (fromComponents) return fromComponents;
  return extractZipFromText(matches[0]?.matchedAddress || "");
}

async function lookupZipViaZippopotam(city, stateAbbr) {
  const cleanCity = String(city || "").trim();
  const cleanState = String(stateAbbr || "").trim().toLowerCase();
  if (!cleanCity || !cleanState) return null;

  const cityPath = cleanCity.toLowerCase().replace(/\s+/g, "%20");
  const url = `https://api.zippopotam.us/us/${cleanState}/${cityPath}`;
  const response = await fetch(url, {
    headers: {
      "accept": "application/json",
      "user-agent": "ReelVotes/1.0 (city ZIP fallback)",
    },
  });
  if (!response.ok) return null;

  const body = await response.json();
  const places = Array.isArray(body?.places) ? body.places : [];
  for (const place of places) {
    const zip = extractZipFromText(place?.["post code"] || place?.["postcode"] || body?.["post code"] || "");
    if (zip) return zip;
  }

  return extractZipFromText(body?.["post code"] || "");
}

exports.reelSuccessResolveTheaterZip = onCall(REELSUCCESS_CALL_OPTIONS, async (request) => {
  await assertReelSuccessRequester(request);
  const theaterKey = sanitizeTheaterKey(request.data?.theaterKey);
  const theaterName = String(request.data?.theaterName || "").trim();
  const theaterCityState = String(request.data?.theaterCityState || "").trim();
  const addressHint = getAddressHintForTheaterKey(theaterKey);

  const zipFallback = getZipFallbackForTheaterKey(theaterKey, theaterName);
  if (zipFallback) {
    return {ok: true, zipCode: zipFallback, source: "fallback-map", query: theaterKey};
  }

  const keyParts = theaterKey.split("|");
  const nameFromKey = String(keyParts[1] || "").trim();
  const cityFromKey = String(keyParts[2] || "").trim();

  const candidates = [
    addressHint,
    `${theaterName} ${theaterCityState || cityFromKey}`.trim(),
    `${nameFromKey || theaterName} ${cityFromKey || theaterCityState}`.trim(),
    theaterCityState || cityFromKey,
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const nominatimZip = await lookupZipViaNominatim(candidate);
      if (nominatimZip) {
        return {ok: true, zipCode: nominatimZip, source: "nominatim", query: candidate};
      }
    } catch (error) {
      logger.warn("Nominatim ZIP lookup failed", {candidate, error: error?.message || String(error)});
    }

    try {
      const censusZip = await lookupZipViaCensus(candidate);
      if (censusZip) {
        return {ok: true, zipCode: censusZip, source: "census", query: candidate};
      }
    } catch (error) {
      logger.warn("Census ZIP lookup failed", {candidate, error: error?.message || String(error)});
    }
  }

  return {ok: false, zipCode: null, attemptedQueries: candidates};
});

exports.reelSuccessGetCensusDemographics = onCall(REELSUCCESS_CALL_OPTIONS, async (request) => {
  await assertReelSuccessRequester(request);
  const zipCode = extractZipFromText(request.data?.zipCode);
  if (!zipCode) {
    throw new HttpsError("invalid-argument", "A valid ZIP code is required.");
  }
  let provider = "census-api";
  let get = null;
  try {
    const result = await fetchCensusGettersByZip(zipCode);
    get = result.get;
    provider = result.source;
  } catch (primaryError) {
    logger.warn("Primary Census API lookup failed, attempting Census Reporter fallback", {
      zipCode,
      error: primaryError?.message || String(primaryError),
    });
    try {
      const fallbackResult = await fetchCensusReporterGettersByZip(zipCode);
      get = fallbackResult.get;
      provider = fallbackResult.source;
    } catch (fallbackError) {
      throw new HttpsError(
        "unavailable",
        `Census data unavailable right now. Primary error: ${primaryError?.message || String(primaryError)}. Fallback error: ${fallbackError?.message || String(fallbackError)}.`,
      );
    }
  }

  return {
    ok: true,
    zipCode,
    fetchedAt: new Date().toISOString(),
    provider,
    breakdown: buildCensusBreakdown(get),
  };
});

exports.reelSuccessGetCityDemographics = onCall(REELSUCCESS_CALL_OPTIONS, async (request) => {
  await assertReelSuccessRequester(request);
  const city = sanitizeTextField(request.data?.city, {required: true, maxLength: 120});
  const stateAbbr = sanitizeTextField(request.data?.stateAbbr || request.data?.state, {required: true, maxLength: 20});
  const normalizedState = String(stateAbbr || "").trim().toUpperCase();

  let provider = "census-api-city";
  let get = null;
  let placeName = `${city}, ${normalizedState}`;

  // 1) Preferred path: pull direct place-level demographics from Census API.
  try {
    const result = await fetchCensusGettersByCity(city, normalizedState);
    get = result.get;
    provider = result.source;
    placeName = result.placeName || placeName;
  } catch (primaryError) {
    logger.warn("Direct city-level Census lookup failed, attempting Census Reporter city fallback", {
      city,
      stateAbbr: normalizedState,
      error: primaryError?.message || String(primaryError),
    });

    // 2) Fallback path A: direct city-level Census Reporter lookup.
    try {
      const cityReporterResult = await fetchCensusReporterGettersByCity(city, normalizedState);
      get = cityReporterResult.get;
      provider = cityReporterResult.source;
      placeName = cityReporterResult.placeName || placeName;
    } catch (reporterCityError) {
      logger.warn("Census Reporter city fallback failed, attempting city->ZIP fallback", {
        city,
        stateAbbr: normalizedState,
        error: reporterCityError?.message || String(reporterCityError),
      });

      // 3) Fallback path B: resolve a representative city ZIP, then reuse ZIP-level demographics pipeline.
      const cityQuery = `${city}, ${normalizedState}`.trim();
      let resolvedZip = null;
      let zipResolutionSource = "";

      try {
        const nominatimZip = await lookupZipViaNominatim(cityQuery);
        if (nominatimZip) {
          resolvedZip = nominatimZip;
          zipResolutionSource = "nominatim";
        }
      } catch (error) {
        logger.warn("City fallback ZIP lookup via Nominatim failed", {
          cityQuery,
          error: error?.message || String(error),
        });
      }

      if (!resolvedZip) {
        try {
          const censusZip = await lookupZipViaCensus(cityQuery);
          if (censusZip) {
            resolvedZip = censusZip;
            zipResolutionSource = "census-geocoder";
          }
        } catch (error) {
          logger.warn("City fallback ZIP lookup via Census geocoder failed", {
            cityQuery,
            error: error?.message || String(error),
          });
        }
      }

      if (!resolvedZip) {
        try {
          const zippopotamZip = await lookupZipViaZippopotam(city, normalizedState);
          if (zippopotamZip) {
            resolvedZip = zippopotamZip;
            zipResolutionSource = "zippopotam";
          }
        } catch (error) {
          logger.warn("City fallback ZIP lookup via Zippopotam.us failed", {
            city,
            stateAbbr: normalizedState,
            error: error?.message || String(error),
          });
        }
      }

      if (!resolvedZip) {
        throw new HttpsError(
          "unavailable",
          `City-level Census data unavailable right now for ${city}, ${normalizedState}. Primary error: ${primaryError?.message || String(primaryError)}. Reporter city fallback error: ${reporterCityError?.message || String(reporterCityError)}. ZIP fallback resolution failed for ${cityQuery}.`,
        );
      }

      try {
        const zipResult = await fetchCensusGettersByZip(resolvedZip);
        get = zipResult.get;
        provider = `${zipResult.source}-via-city-zip-${zipResolutionSource}`;
        placeName = `${city}, ${normalizedState} (ZIP ${resolvedZip})`;
      } catch (zipPrimaryError) {
        logger.warn("City fallback ZIP->Census API failed, attempting Census Reporter fallback", {
          city,
          stateAbbr: normalizedState,
          resolvedZip,
          error: zipPrimaryError?.message || String(zipPrimaryError),
        });

        try {
          const fallbackResult = await fetchCensusReporterGettersByZip(resolvedZip);
          get = fallbackResult.get;
          provider = `${fallbackResult.source}-via-city-zip-${zipResolutionSource}`;
          placeName = `${city}, ${normalizedState} (ZIP ${resolvedZip})`;
        } catch (zipFallbackError) {
          throw new HttpsError(
            "unavailable",
            `City-level Census data unavailable right now for ${city}, ${normalizedState}. Primary error: ${primaryError?.message || String(primaryError)}. Reporter city fallback error: ${reporterCityError?.message || String(reporterCityError)}. ZIP fallback errors: ${zipPrimaryError?.message || String(zipPrimaryError)} / ${zipFallbackError?.message || String(zipFallbackError)}.`,
          );
        }
      }
    }
  }

  return {
    ok: true,
    city,
    stateAbbr: normalizedState,
    placeName,
    fetchedAt: new Date().toISOString(),
    provider,
    breakdown: buildCensusBreakdown(get),
  };
});

exports.reelSuccessGetCityAffinityEnrichment = onCall(
  {
    ...REELSUCCESS_CALL_OPTIONS,
    secrets: [GEMINI_CITY_AFFINITY_API_KEY],
  },
  async (request) => {
    await assertReelSuccessRequester(request);

    const movie = request.data?.movie || {};
    const canonicalMovieId = sanitizeTextField(request.data?.canonicalMovieId || movie.canonicalMovieId, {
      required: true,
      maxLength: 80,
    });
    const city = sanitizeTextField(request.data?.city, {required: true, maxLength: 120});
    const state = sanitizeTextField(request.data?.state, {required: true, maxLength: 40});
    const theaterName = sanitizeTextField(request.data?.theaterName, {required: false, maxLength: 180});
    const venueType = sanitizeTextField(request.data?.venueType, {required: false, maxLength: 40});
    const schemaVersion = sanitizeTextField(request.data?.schemaVersion || CITY_AFFINITY_SCHEMA_VERSION, {
      required: false,
      maxLength: 20,
    }) || CITY_AFFINITY_SCHEMA_VERSION;

    const normalizedCityState = normalizeCityStateCacheKey(city, state);
    if (!normalizedCityState) {
      throw new HttpsError("invalid-argument", "city/state are required to build cache key.");
    }

    const cacheKey = `${canonicalMovieId}|${normalizedCityState}|${schemaVersion}`;
    const cacheId = crypto.createHash("sha256").update(cacheKey).digest("hex");
    const cacheRef = db.collection(CITY_AFFINITY_COLLECTION).doc(cacheId);
    const cacheSnap = await cacheRef.get();
    if (cacheSnap.exists) {
      const cached = cacheSnap.data() || {};
      const enrichment = normalizeAffinityPayload(cached.enrichment || {});
      return {
        ok: true,
        status: "cached",
        cacheKey,
        schemaVersion,
        enrichment,
        sourceModel: cached.sourceModel || null,
        updatedAt: cached.updatedAt || null,
      };
    }

    const sanitizedMovie = {
      canonicalMovieId,
      title: sanitizeTextField(movie.title, {required: true, maxLength: 200}),
      releaseYear: sanitizeTextField(movie.releaseYear, {required: false, maxLength: 8}),
      overview: sanitizeTextField(movie.overview, {required: false, maxLength: 2000}),
      genres: Array.isArray(movie.genres) ? movie.genres.slice(0, 20).map((value) => sanitizeTextField(value, {required: false, maxLength: 80})).filter(Boolean) : [],
      keywords: Array.isArray(movie.keywords) ? movie.keywords.slice(0, 40).map((value) => sanitizeTextField(value, {required: false, maxLength: 80})).filter(Boolean) : [],
      directors: Array.isArray(movie.directors) ? movie.directors.slice(0, 8).map((value) => sanitizeTextField(value, {required: false, maxLength: 100})).filter(Boolean) : [],
      cast: Array.isArray(movie.cast) ? movie.cast.slice(0, 16).map((value) => sanitizeTextField(value, {required: false, maxLength: 100})).filter(Boolean) : [],
      originalLanguage: sanitizeTextField(movie.originalLanguage, {required: false, maxLength: 40}),
      productionCountries: Array.isArray(movie.productionCountries) ? movie.productionCountries.slice(0, 12).map((value) => sanitizeTextField(value, {required: false, maxLength: 80})).filter(Boolean) : [],
    };

    let apiKey = "";
    let modelName = "gemini-2.5-flash-lite";
    try {
      apiKey = String(GEMINI_CITY_AFFINITY_API_KEY.value() || "").trim();
    } catch {
      apiKey = "";
    }
    try {
      modelName = String(GEMINI_CITY_AFFINITY_MODEL.value() || "gemini-2.5-flash-lite").trim() || "gemini-2.5-flash-lite";
    } catch {
      modelName = "gemini-2.5-flash-lite";
    }

    let status = "generated";
    let enrichment = null;
    let sourceModel = modelName;

    if (!apiKey) {
      status = "deterministic-fallback";
      sourceModel = null;
      enrichment = buildDeterministicCityAffinityFallback({
        movie: sanitizedMovie,
        city,
        state,
        theaterName,
        venueType,
      });
    } else {
      try {
        const prompt = buildCityAffinityPrompt({
          movie: sanitizedMovie,
          city,
          state,
          theaterName,
          venueType,
        });
        enrichment = await callGeminiCityAffinity({
          apiKey,
          model: modelName,
          prompt,
        });
      } catch (error) {
        logger.warn("Gemini city-affinity call failed, using deterministic fallback", {
          canonicalMovieId,
          city,
          state,
          error: error?.message || String(error),
        });
        status = "deterministic-fallback";
        sourceModel = modelName;
        enrichment = buildDeterministicCityAffinityFallback({
          movie: sanitizedMovie,
          city,
          state,
          theaterName,
          venueType,
        });
      }
    }

    const nowIso = new Date().toISOString();
    await cacheRef.set({
      cacheKey,
      canonicalMovieId,
      normalizedCityState,
      schemaVersion,
      enrichment,
      sourceModel,
      status,
      updatedAt: nowIso,
      createdAt: nowIso,
      movie: {
        title: sanitizedMovie.title,
        releaseYear: sanitizedMovie.releaseYear || null,
      },
      city,
      state,
      theaterName: theaterName || null,
      venueType: venueType || null,
    }, {merge: true});

    return {
      ok: true,
      status,
      cacheKey,
      schemaVersion,
      enrichment,
      sourceModel,
      updatedAt: nowIso,
    };
  },
);

async function fetchCensusReporterGettersByCity(city, stateAbbr) {
  const query = `${String(city || "").trim()}, ${String(stateAbbr || "").trim()}`.trim();
  if (!query || query === ",") {
    throw new Error("City/state are required for Census Reporter city lookup.");
  }

  const searchUrl = `https://api.censusreporter.org/1.0/geo/search?q=${encodeURIComponent(query)}&sumlevel=160`;
  const searchResponse = await fetch(searchUrl, {
    headers: {
      "user-agent": "ReelVotes/1.0 (contact: rohan@reelvotes.com)",
      "accept": "application/json",
    },
  });
  if (!searchResponse.ok) {
    throw new Error(`Census Reporter city search failed (${searchResponse.status}).`);
  }

  const searchBody = await searchResponse.json();
  const resultRows = Array.isArray(searchBody?.results) ? searchBody.results : [];
  const targetCity = normalizeCityForCensusMatch(city);
  const targetState = String(stateAbbr || "").trim().toUpperCase();

  let selected = null;
  for (const row of resultRows) {
    const rowName = String(row?.name || "");
    const rowGeoid = String(row?.full_geoid || "");
    const [cityPart, statePart = ""] = rowName.split(",").map((part) => String(part || "").trim());
    if (!rowGeoid.startsWith("16000US")) continue;
    if (normalizeCityForCensusMatch(cityPart) !== targetCity) continue;
    if (targetState && statePart.toUpperCase() !== targetState) continue;
    selected = row;
    break;
  }

  if (!selected) {
    selected = resultRows.find((row) => String(row?.full_geoid || "").startsWith("16000US")) || null;
  }
  if (!selected) {
    throw new Error(`No Census Reporter place result found for ${query}.`);
  }

  const geoId = String(selected.full_geoid || "").trim();
  const placeName = String(selected.name || query).trim();
  const dataUrl = `https://api.censusreporter.org/1.0/data/show/latest?table_ids=B01001,B03002&geo_ids=${encodeURIComponent(geoId)}`;
  const dataResponse = await fetch(dataUrl, {
    headers: {
      "user-agent": "ReelVotes/1.0 (contact: rohan@reelvotes.com)",
      "accept": "application/json",
    },
  });
  if (!dataResponse.ok) {
    throw new Error(`Census Reporter city data failed (${dataResponse.status}).`);
  }

  const dataBody = await dataResponse.json();
  const estimate01001 = dataBody?.data?.[geoId]?.B01001?.estimate || {};
  const estimate03002 = dataBody?.data?.[geoId]?.B03002?.estimate || {};
  const get = (code) => {
    const normalized = String(code || "")
      .replace(/_/g, "")
      .replace(/E$/i, "");
    const value = normalized.startsWith("B01001")
      ? estimate01001[normalized]
      : estimate03002[normalized];
    return parseCensusCount(value);
  };

  return {get, source: "census-reporter-city", placeName};
}

exports.reelSuccessGetTheaterInsights = onCall(REELSUCCESS_CALL_OPTIONS, async (request) => {
  await assertReelSuccessRequester(request);
  const {theaterIndex, metadata} = loadReelSuccessIndexData();
  const {theaterInsightsByKey} = loadReelSuccessInsightsData();
  const theaterKey = sanitizeTheaterKey(request.data?.theaterKey);

  const insights = theaterInsightsByKey[theaterKey] || null;
  if (insights) {
    return {
      ok: true,
      dataVersion: metadata?.created_at || null,
      ...insights,
    };
  }

  const profile = theaterIndex.find((row) => row.theater_key === theaterKey) || null;
  if (!profile) {
    throw new HttpsError("not-found", "No ReelSuccess insights found for theaterKey.");
  }

  return {
    ok: true,
    dataVersion: metadata?.created_at || null,
    theater: profile,
    recommendations: [],
  };
});

exports.reelSuccessSetAccess = onCall(async (request) => {
  const adminEmail = assertAdminEmail(request.data?.adminEmail);
  const targetEmail = normalizeEmail(request.data?.targetEmail);
  const enabled = request.data?.enabled !== false;
  const theaterKeyInput = request.data?.theaterKey;
  const role = normalizeAccessRole(request.data?.role || "theater_user");

  if (!targetEmail || !targetEmail.includes("@")) {
    throw new HttpsError("invalid-argument", "Valid targetEmail is required.");
  }

  if (role === "none") {
    throw new HttpsError("invalid-argument", "role must be super_admin or theater_user.");
  }

  const theaterKey = theaterKeyInput ? sanitizeTheaterKey(theaterKeyInput) : "";
  const theaterId = theaterKey ? toTheaterId(theaterKey) : "";
  if (role === "theater_user" && !theaterId) {
    throw new HttpsError("invalid-argument", "theaterKey is required for theater_user.");
  }

  const accessRef = db.collection("reelsuccess_access").doc("users").collection("allowed").doc(targetEmail);
  const payload = {
    email: targetEmail,
    enabled,
    active: enabled,
    role,
    theater_id: role === "theater_user" ? theaterId : admin.firestore.FieldValue.delete(),
    updated_by: adminEmail,
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
  };

  if (theaterKeyInput !== undefined) {
    payload.theater_key = theaterKey || admin.firestore.FieldValue.delete();
  }

  await accessRef.set(payload, {merge: true});

  const theaterUsersPayload = {
    email: targetEmail,
    role,
    active: enabled,
    updated_by: adminEmail,
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
  };

  if (role === "theater_user") {
    theaterUsersPayload.theaterKey = theaterKey;
    theaterUsersPayload.theaterId = theaterId;
  }

  await db.collection("theaterUsers").doc(targetEmail).set(theaterUsersPayload, {merge: true});

  return {
    ok: true,
    targetEmail,
    enabled,
    role,
    theaterKey: role === "theater_user" ? theaterKey : null,
    theaterId: role === "theater_user" ? theaterId : null,
  };
});

exports.reelSuccessSetUserClaims = onCall(async (request) => {
  const actor = await assertReelSuccessRequester(request);
  if (!actor.isAdmin) {
    throw new HttpsError("permission-denied", "Only admins can set user claims.");
  }

  const targetEmail = normalizeEmail(request.data?.targetEmail);
  if (!targetEmail || !targetEmail.includes("@")) {
    throw new HttpsError("invalid-argument", "Valid targetEmail is required.");
  }

  const role = normalizeAccessRole(request.data?.role || "theater_user");
  if (role === "none") {
    throw new HttpsError("invalid-argument", "role must be super_admin or theater_user.");
  }

  const theaterKeyInput = String(request.data?.theaterKey || "").trim();
  const theaterIdInput = String(request.data?.theaterId || "").trim();
  const theaterId = role === "theater_user"
    ? (theaterIdInput || (theaterKeyInput ? toTheaterId(theaterKeyInput) : ""))
    : "";

  if (role === "theater_user" && !theaterId) {
    throw new HttpsError("invalid-argument", "theaterId or theaterKey is required for theater users.");
  }

  const userRecord = await admin.auth().getUserByEmail(targetEmail);
  const existingClaims = userRecord.customClaims || {};
  const updatedClaims = {
    ...existingClaims,
    role,
    admin: role === "super_admin",
  };

  if (role === "theater_user") {
    updatedClaims.theaterId = theaterId;
    if (theaterKeyInput) {
      updatedClaims.theaterKey = theaterKeyInput;
    }
  } else {
    delete updatedClaims.theaterId;
    delete updatedClaims.theaterKey;
  }

  await admin.auth().setCustomUserClaims(userRecord.uid, updatedClaims);

  return {
    ok: true,
    uid: userRecord.uid,
    email: targetEmail,
    claims: updatedClaims,
  };
});

exports.reelSuccessSyncAccess = onCall(async (request) => {
  const uid = request.auth?.uid || null;
  const email = normalizeEmail(request.auth?.token?.email);

  if (!uid || !email) {
    throw new HttpsError("unauthenticated", "Sign in is required.");
  }

  const userRecord = await admin.auth().getUser(uid);
  const existingClaims = userRecord.customClaims || {};
  const accessData = await getReelSuccessAccessData(email);

  if (!ADMIN_EMAILS.has(email) && (!accessData || accessData.enabled === false)) {
    throw new HttpsError(
      "permission-denied",
      "This account is not enabled for ReelSuccess yet. Ask an admin to grant access.",
    );
  }

  const nextClaims = buildReelSuccessClaims({
    email,
    accessData,
    existingClaims,
  });

  await admin.auth().setCustomUserClaims(uid, nextClaims);

  return {
    ok: true,
    email,
    role: nextClaims.role,
    theaterId: nextClaims.theaterId || null,
    theaterKey: nextClaims.theaterKey || null,
    claims: nextClaims,
  };
});

exports.reelSuccessProvisionMyClaims = onCall(async (request) => {
  const uid = request.auth?.uid || null;
  const email = normalizeEmail(request.auth?.token?.email);

  if (!uid || !email) {
    throw new HttpsError("unauthenticated", "Sign in is required.");
  }

  const userRecord = await admin.auth().getUser(uid);
  const existingClaims = userRecord.customClaims || {};
  const accessData = await getReelSuccessAccessData(email);
  if (!ADMIN_EMAILS.has(email) && (!accessData || accessData.enabled === false)) {
    throw new HttpsError(
      "permission-denied",
      "This account is not enabled for ReelSuccess yet. Ask an admin to grant access.",
    );
  }

  const nextClaims = buildReelSuccessClaims({
    email,
    accessData,
    existingClaims,
  });

  await admin.auth().setCustomUserClaims(uid, nextClaims);

  return {
    ok: true,
    email,
    claims: nextClaims,
  };
});

exports.reelSuccessListAccess = onCall(async (request) => {
  assertAdminEmail(request.data?.adminEmail);

  const snapshot = await db.collection("reelsuccess_access").doc("users").collection("allowed").get();
  const users = snapshot.docs
    .map((doc) => {
      const row = doc.data() || {};
      return {
        email: row.email || doc.id,
        enabled: row.enabled !== false,
        theater_key: row.theater_key || null,
        updated_by: row.updated_by || null,
        updated_at: row.updated_at || null,
      };
    })
    .sort((a, b) => String(a.email || "").localeCompare(String(b.email || "")));

  return {
    ok: true,
    count: users.length,
    users,
  };
});

exports.reelSuccessCreateGrossUploadSession = onCall(REELSUCCESS_CALL_OPTIONS, async (request) => {
  const requester = await assertReelSuccessRequester(request);
  const {theaterKey, theaterId} = assertTheaterScope(requester, request.data?.theaterKey);
  const {theaterIndex} = loadReelSuccessIndexData();
  const theater = theaterIndex.find((row) => row.theater_key === theaterKey) || null;
  if (!theater) {
    throw new HttpsError("not-found", "Selected theater was not found in ReelSuccess index.");
  }
  const businessDate = sanitizeBusinessDate(request.data?.businessDate);
  const fileName = sanitizePdfFileName(request.data?.fileName);
  const contentType = String(request.data?.contentType || "").trim().toLowerCase();
  const size = Number(request.data?.size || 0);

  if (contentType && contentType !== "application/pdf") {
    throw new HttpsError("invalid-argument", "Only PDF content type is allowed.");
  }

  const MAX_SIZE_BYTES = 15 * 1024 * 1024;
  if (!Number.isFinite(size) || size <= 0 || size > MAX_SIZE_BYTES) {
    throw new HttpsError("invalid-argument", "File size must be between 1 byte and 15 MB.");
  }

  const timestamp = Date.now();
  const storagePath = `box-office-grosses/${theaterId}/${businessDate}/${timestamp}_${fileName}`;

  return {
    ok: true,
    theaterKey,
    theaterId,
    theaterName: theater.theater_name || null,
    theaterCityState: theater.theater_city_state || null,
    businessDate,
    storagePath,
    maxSizeBytes: MAX_SIZE_BYTES,
  };
});

exports.reelSuccessFinalizeGrossUpload = onCall(REELSUCCESS_CALL_OPTIONS, async (request) => {
  const requester = await assertReelSuccessRequester(request);
  const {theaterKey, theaterId} = assertTheaterScope(requester, request.data?.theaterKey);
  const {theaterIndex} = loadReelSuccessIndexData();
  const theater = theaterIndex.find((row) => row.theater_key === theaterKey) || null;
  if (!theater) {
    throw new HttpsError("not-found", "Selected theater was not found in ReelSuccess index.");
  }
  const businessDate = sanitizeBusinessDate(request.data?.businessDate);
  const fileName = sanitizePdfFileName(request.data?.fileName);
  const storagePath = String(request.data?.storagePath || "").trim();

  if (!storagePath.startsWith(`box-office-grosses/${theaterId}/${businessDate}/`)) {
    throw new HttpsError("permission-denied", "storagePath does not match theater/date scope.");
  }
  if (!storagePath.toLowerCase().endsWith(".pdf")) {
    throw new HttpsError("invalid-argument", "storagePath must point to a PDF.");
  }

  const bucket = admin.storage().bucket();
  const file = bucket.file(storagePath);
  const [exists] = await file.exists();
  if (!exists) {
    throw new HttpsError("not-found", "Uploaded file not found in Storage.");
  }

  const [metadata] = await file.getMetadata();
  const contentType = String(metadata?.contentType || "").toLowerCase();
  if (contentType && contentType !== "application/pdf") {
    throw new HttpsError("failed-precondition", "Stored object is not a PDF.");
  }

  const uploadRef = db.collection("theaters").doc(theaterId).collection("grossUploads").doc();
  await uploadRef.set({
    theaterId,
    theaterKey,
    theaterName: theater.theater_name || null,
    theaterCityState: theater.theater_city_state || null,
    theaterCode: theater.theater_code || null,
    businessDate,
    fileName,
    storagePath,
    uploadedByUid: requester.uid || null,
    uploadedByEmail: requester.email || null,
    uploadedAt: admin.firestore.FieldValue.serverTimestamp(),
    status: "uploaded",
  }, {merge: true});

  return {
    ok: true,
    uploadId: uploadRef.id,
    theaterId,
    storagePath,
  };
});

exports.reelSuccessDeleteGrossUpload = onCall(REELSUCCESS_CALL_OPTIONS, async (request) => {
  const requester = await assertReelSuccessRequester(request);
  const {theaterId} = assertTheaterScope(requester, request.data?.theaterKey);
  const uploadId = String(request.data?.uploadId || "").trim();

  if (!uploadId) {
    throw new HttpsError("invalid-argument", "uploadId is required.");
  }

  const uploadRef = db.collection("theaters").doc(theaterId).collection("grossUploads").doc(uploadId);
  const uploadDoc = await uploadRef.get();
  if (!uploadDoc.exists) {
    throw new HttpsError("not-found", "Upload not found.");
  }

  const data = uploadDoc.data() || {};
  const storagePath = String(data.storagePath || "").trim();
  if (!storagePath.startsWith(`box-office-grosses/${theaterId}/`)) {
    throw new HttpsError("permission-denied", "Upload path scope mismatch.");
  }

  const bucket = admin.storage().bucket();
  const file = bucket.file(storagePath);
  try {
    await file.delete({ignoreNotFound: true});
  } catch (error) {
    logger.warn("Failed deleting gross PDF from storage", {
      uploadId,
      theaterId,
      storagePath,
      error: error?.message || String(error),
    });
  }

  await uploadRef.set({
    status: "deleted",
    deletedAt: admin.firestore.FieldValue.serverTimestamp(),
    deletedByUid: requester.uid || null,
    deletedByEmail: requester.email || null,
  }, {merge: true});

  await uploadRef.delete();

  return {
    ok: true,
    uploadId,
  };
});

exports.reelSuccessListGrossStoragePdfs = onCall(REELSUCCESS_CALL_OPTIONS, async (request) => {
  const adminEmail = assertAdminEmail(request.data?.adminEmail);
  const requestedPrefix = String(request.data?.prefix || "").trim();
  const requestedTheaterId = String(request.data?.theaterId || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "");

  let prefix = requestedPrefix;
  if (!prefix) {
    prefix = requestedTheaterId
      ? `box-office-grosses/${requestedTheaterId}/`
      : "box-office-grosses/";
  }

  if (!prefix.startsWith("box-office-grosses/")) {
    throw new HttpsError("invalid-argument", "prefix must start with box-office-grosses/.");
  }
  if (!prefix.endsWith("/")) {
    prefix = `${prefix}/`;
  }

  const maxResults = sanitizePositiveInt(request.data?.maxResults, 1000, 5000);
  const signedUrlHours = sanitizePositiveInt(request.data?.signedUrlHours, 12, 72);
  const includeSignedUrls = request.data?.includeSignedUrls !== false;

  const bucket = admin.storage().bucket();
  const files = [];

  let pageToken;
  do {
    const [batch, , response] = await bucket.getFiles({
      prefix,
      maxResults: Math.min(1000, maxResults - files.length),
      pageToken,
      autoPaginate: false,
    });

    files.push(...batch);
    pageToken = response?.nextPageToken;
  } while (pageToken && files.length < maxResults);

  const pdfFiles = files.filter((file) => String(file.name || "").toLowerCase().endsWith(".pdf"));
  const expiresMs = Date.now() + (signedUrlHours * 60 * 60 * 1000);

  const pdfs = await Promise.all(pdfFiles.map(async (file) => {
    const [metadata] = await file.getMetadata();

    const tokenString = String(metadata?.metadata?.firebaseStorageDownloadTokens || "").trim();
    const firstToken = tokenString ? tokenString.split(",")[0].trim() : "";
    const tokenDownloadUrl = firstToken
      ? `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket.name)}/o/${encodeURIComponent(file.name)}?alt=media&token=${encodeURIComponent(firstToken)}`
      : null;

    let signedUrl = null;
    if (includeSignedUrls) {
      try {
        const [url] = await file.getSignedUrl({
          action: "read",
          expires: expiresMs,
          version: "v4",
        });
        signedUrl = url;
      } catch (error) {
        logger.warn("Unable to generate signed URL for gross PDF", {
          file: file.name,
          error: error?.message || String(error),
        });
      }
    }

    return {
      name: file.name,
      bucket: bucket.name,
      size: Number(metadata?.size || 0),
      updated: metadata?.updated || null,
      contentType: metadata?.contentType || null,
      tokenDownloadUrl,
      signedUrl,
    };
  }));

  pdfs.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));

  logger.info("ReelSuccess gross storage PDF listing generated", {
    adminEmail,
    prefix,
    requestedTheaterId,
    returned: pdfs.length,
  });

  return {
    ok: true,
    prefix,
    count: pdfs.length,
    signedUrlHours,
    includeSignedUrls,
    pdfs,
  };
});

Object.assign(exports, require("./reelsuccess-sales").createSalesApi({
  db,
  admin,
  onCall: (handler) => onCall(REELSUCCESS_CALL_OPTIONS, handler),
  HttpsError,
  assertReelSuccessRequester,
  assertTheaterScope,
}));

Object.assign(exports, require("./theater-recommendations").createTheatricalRecommendationApi({
  db,
  admin,
}));

// Create and deploy your first functions
// https://firebase.google.com/docs/functions/get-started

// exports.helloWorld = onRequest((request, response) => {
//   logger.info("Hello logs!", {structuredData: true});
//   response.send("Hello from Firebase!");
// });
