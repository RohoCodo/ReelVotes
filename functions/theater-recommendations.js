const os = require("os");
const path = require("path");
const {promises: fsp} = require("fs");
const {parse} = require("csv-parse/sync");
const logger = require("firebase-functions/logger");
const {onObjectFinalized} = require("firebase-functions/v2/storage");
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {defineSecret} = require("firebase-functions/params");

const TMDB_API_KEY = defineSecret("TMDB_API_KEY");
const CENSUS_API_KEY = defineSecret("CENSUS_API_KEY");

const COLLECTIONS = {
  THEATERS: "theaters",
  THEATER_DEMOGRAPHICS: "theater_demographics",
  FILMS: "films",
  PEER_OCCUPANCY: "peer_occupancy",
  VENUE_RECOMMENDATIONS: "venue_recommendations",
};

const ARCHETYPE_GENRE_BOOSTS = {
  suburban_prestige: new Set(["Drama", "Documentary", "Biography"]),
  urban_repertory: new Set(["Cult", "Comedy", "Horror", "Music"]),
  hybrid: new Set([]),
};

const ARCHETYPE_RATING_BOOSTS = {
  suburban_prestige: new Set(["PG", "PG-13"]),
  urban_repertory: new Set([]),
  hybrid: new Set([]),
};

function numberOr(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizeHeaderName(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function normalizeText(value) {
  return String(value || "").trim();
}

function parseIsoDate(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 10);
}

function yearFromIsoDate(isoDate) {
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? 0 : date.getUTCFullYear();
}

function minMaxScale(values) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max === min) {
    return values.map(() => 0.5);
  }
  return values.map((v) => (v - min) / (max - min));
}

function cosineSimilarity(vecA, vecB) {
  const dot = vecA.reduce((acc, value, index) => acc + value * vecB[index], 0);
  const magA = Math.sqrt(vecA.reduce((acc, value) => acc + value * value, 0));
  const magB = Math.sqrt(vecB.reduce((acc, value) => acc + value * value, 0));
  if (!magA || !magB) return 0;
  return dot / (magA * magB);
}

function normalizeMarketSignalForFirstRun(film) {
  const pta = numberOr(film.specialty_pta, 0);
  return clamp(pta / 15000, 0, 1);
}

function normalizeMarketSignalForRepertory(film) {
  const popularity = clamp(numberOr(film.popularity_score, 0) / 100, 0, 1);
  const anniversary = numberOr(film.anniversary_milestone, 0);
  const anniversaryBoost = anniversary >= 10 ? clamp(anniversary / 100, 0, 0.3) : 0;
  return clamp(popularity + anniversaryBoost, 0, 1);
}

function calculateArchetypeScore(theater, film, eventTypeBoost = 0) {
  const archetype = String(theater.archetype || "hybrid");
  const genres = Array.isArray(film.genres) ? film.genres : [];
  const rating = String(film.mpaa_rating || "");

  let score = 0.5;

  const boostedGenres = ARCHETYPE_GENRE_BOOSTS[archetype] || ARCHETYPE_GENRE_BOOSTS.hybrid;
  const boostedRatings = ARCHETYPE_RATING_BOOSTS[archetype] || ARCHETYPE_RATING_BOOSTS.hybrid;

  if (genres.some((genre) => boostedGenres.has(String(genre)))) {
    score += 0.2;
  }

  if (boostedRatings.has(rating)) {
    score += 0.15;
  }

  if (archetype === "urban_repertory" && eventTypeBoost > 0) {
    score += 0.15;
  }

  return clamp(score, 0, 1);
}

async function fetchTradeAreaDemographics(zipCode, censusApiKey) {
  const zcta = String(zipCode || "").trim();
  if (!zcta) {
    throw new Error("Missing zip code for demographic lookup");
  }

  const variables = [
    "B01002_001E",
    "B19013_001E",
    "B15003_001E",
    "B15003_022E",
    "B15003_023E",
    "B15003_024E",
    "B15003_025E",
    "B11001_001E",
    "B11003_001E",
  ];

  const endpoint = new URL("https://api.census.gov/data/2022/acs/acs5");
  endpoint.searchParams.set("get", variables.join(","));
  endpoint.searchParams.set("for", `zip code tabulation area:${zcta}`);
  endpoint.searchParams.set("key", censusApiKey);

  const response = await fetch(endpoint);
  if (!response.ok) {
    throw new Error(`Census API error (${response.status})`);
  }

  const json = await response.json();
  if (!Array.isArray(json) || json.length < 2) {
    throw new Error("Census API returned no data rows");
  }

  const row = json[1];
  const toNum = (index) => numberOr(row[index], 0);

  const medianAge = toNum(0);
  const medianHouseholdIncome = toNum(1);
  const educationTotal = toNum(2);
  const bachelorsPlus = toNum(3) + toNum(4) + toNum(5) + toNum(6);
  const householdTotal = toNum(7);
  const familyHouseholds = toNum(8);

  return {
    median_age: medianAge,
    median_household_income: medianHouseholdIncome,
    bachelors_degree_pct: educationTotal > 0 ? (bachelorsPlus / educationTotal) * 100 : 0,
    family_household_pct: householdTotal > 0 ? (familyHouseholds / householdTotal) * 100 : 0,
  };
}

async function updateTheaterDemographicsInternal({db, admin, theaterId, censusApiKey}) {
  const theaterSnap = await db.collection(COLLECTIONS.THEATERS).doc(theaterId).get();
  if (!theaterSnap.exists) {
    throw new HttpsError("not-found", `Theater not found: ${theaterId}`);
  }

  const theater = theaterSnap.data() || {};
  const liveDemo = await fetchTradeAreaDemographics(theater.zip_code, censusApiKey);

  const theaterDocsSnap = await db.collection(COLLECTIONS.THEATERS).get();
  const theaters = theaterDocsSnap.docs.map((doc) => ({id: doc.id, ...(doc.data() || {})}));

  const demographicRows = [];
  for (const row of theaters) {
    const existingDemoSnap = await db.collection(COLLECTIONS.THEATER_DEMOGRAPHICS).doc(row.theater_id || row.id).get();
    const existing = existingDemoSnap.exists ? (existingDemoSnap.data() || {}) : {};

    demographicRows.push({
      theater_id: row.theater_id || row.id,
      is_peer_benchmark: row.is_peer_benchmark === true,
      median_age: numberOr(existing.median_age, row.theater_id === theaterId ? liveDemo.median_age : 0),
      median_household_income: numberOr(existing.median_household_income, row.theater_id === theaterId ? liveDemo.median_household_income : 0),
      bachelors_degree_pct: numberOr(existing.bachelors_degree_pct, row.theater_id === theaterId ? liveDemo.bachelors_degree_pct : 0),
      family_household_pct: numberOr(existing.family_household_pct, row.theater_id === theaterId ? liveDemo.family_household_pct : 0),
    });
  }

  const ages = demographicRows.map((r) => r.median_age);
  const incomes = demographicRows.map((r) => r.median_household_income);
  const bachelors = demographicRows.map((r) => r.bachelors_degree_pct);
  const family = demographicRows.map((r) => r.family_household_pct);

  const scaledAges = minMaxScale(ages);
  const scaledIncomes = minMaxScale(incomes);
  const scaledBachelors = minMaxScale(bachelors);
  const scaledFamily = minMaxScale(family);

  const vectorsByTheater = new Map();
  for (let i = 0; i < demographicRows.length; i += 1) {
    vectorsByTheater.set(demographicRows[i].theater_id, [
      scaledAges[i],
      scaledIncomes[i],
      scaledBachelors[i],
      scaledFamily[i],
    ]);
  }

  const targetVector = vectorsByTheater.get(theaterId) || [0.5, 0.5, 0.5, 0.5];
  const peerCandidates = demographicRows.filter((row) => row.is_peer_benchmark && row.theater_id !== theaterId);

  const scoredPeers = peerCandidates.map((peer) => {
    const peerVector = vectorsByTheater.get(peer.theater_id) || [0.5, 0.5, 0.5, 0.5];
    return {
      theater_id: peer.theater_id,
      similarity: cosineSimilarity(targetVector, peerVector),
    };
  });

  scoredPeers.sort((a, b) => b.similarity - a.similarity);
  const topPeerIds = scoredPeers.slice(0, 5).map((row) => row.theater_id);

  await db.collection(COLLECTIONS.THEATER_DEMOGRAPHICS).doc(theaterId).set({
    theater_id: theaterId,
    radius_miles: 15,
    median_age: liveDemo.median_age,
    median_household_income: liveDemo.median_household_income,
    bachelors_degree_pct: liveDemo.bachelors_degree_pct,
    family_household_pct: liveDemo.family_household_pct,
    top_5_peer_ids: topPeerIds,
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
  }, {merge: true});

  return {
    theater_id: theaterId,
    top_5_peer_ids: topPeerIds,
  };
}

async function getPeerOccupancyByFilm({db, peerIds}) {
  if (!Array.isArray(peerIds) || peerIds.length === 0) {
    return new Map();
  }

  const chunks = [];
  for (let i = 0; i < peerIds.length; i += 10) {
    chunks.push(peerIds.slice(i, i + 10));
  }

  const totals = new Map();
  for (const ids of chunks) {
    const snap = await db.collection(COLLECTIONS.PEER_OCCUPANCY)
      .where("theater_id", "in", ids)
      .get();

    snap.docs.forEach((doc) => {
      const data = doc.data() || {};
      const tmdbId = String(data.tmdb_id || "").trim();
      if (!tmdbId) return;
      const current = totals.get(tmdbId) || {sum: 0, count: 0};
      current.sum += clamp(numberOr(data.occupancy_rate, 0.5), 0, 1);
      current.count += 1;
      totals.set(tmdbId, current);
    });
  }

  const averageMap = new Map();
  for (const [tmdbId, agg] of totals.entries()) {
    averageMap.set(tmdbId, agg.count > 0 ? agg.sum / agg.count : 0.5);
  }

  return averageMap;
}

function buildMatchReasons({peerOccupancyRate, marketSignal, archetypeSignal, mode}) {
  const reasons = [];
  reasons.push(`${Math.round(peerOccupancyRate * 100)}% peer occupancy across demographic twins`);
  reasons.push(`Market signal strength ${Math.round(marketSignal * 100)}/100`);
  reasons.push(`Archetype fit ${Math.round(archetypeSignal * 100)}/100`);
  if (mode === "calibrated") {
    reasons.push("Adjusted using this theater's historical POS affinity");
  }
  return reasons;
}

function scoreFilm({film, theater, mode, peerOccupancyRate, affinityWeights}) {
  const isRepertory = film.is_repertory === true;
  const marketSignal = isRepertory
    ? normalizeMarketSignalForRepertory(film)
    : normalizeMarketSignalForFirstRun(film);

  const eventBoost = numberOr(affinityWeights?.event_boost, 1);
  const archetypeSignal = calculateArchetypeScore(theater, film, eventBoost > 1 ? 1 : 0);

  if (mode === "calibrated") {
    const genres = Array.isArray(film.genres) ? film.genres : [];
    const rating = String(film.mpaa_rating || "");

    const genreMultiplier = genres.length > 0
      ? genres.reduce((acc, genre) => acc + numberOr(affinityWeights?.genres?.[genre], 1), 0) / genres.length
      : 1;
    const ratingMultiplier = numberOr(affinityWeights?.ratings?.[rating], 1);

    const affinityComponent = clamp(((genreMultiplier + ratingMultiplier) / 2) / 1.6, 0, 1);

    const score = (0.4 * affinityComponent) + (0.35 * peerOccupancyRate) + (0.25 * marketSignal);
    return {
      score,
      marketSignal,
      archetypeSignal,
    };
  }

  const score = (0.5 * peerOccupancyRate) + (0.3 * marketSignal) + (0.2 * archetypeSignal);
  return {
    score,
    marketSignal,
    archetypeSignal,
  };
}

async function recalculateRecommendationsInternal({db, admin, theaterId}) {
  const theaterSnap = await db.collection(COLLECTIONS.THEATERS).doc(theaterId).get();
  if (!theaterSnap.exists) {
    throw new HttpsError("not-found", `Theater not found: ${theaterId}`);
  }

  const theater = theaterSnap.data() || {};
  const demoSnap = await db.collection(COLLECTIONS.THEATER_DEMOGRAPHICS).doc(theaterId).get();
  const demographics = demoSnap.exists ? (demoSnap.data() || {}) : {};

  const topPeers = Array.isArray(demographics.top_5_peer_ids) ? demographics.top_5_peer_ids : [];
  const occupancyByFilm = await getPeerOccupancyByFilm({db, peerIds: topPeers});

  const filmsSnap = await db.collection(COLLECTIONS.FILMS).limit(5000).get();
  const allFilms = filmsSnap.docs.map((doc) => ({tmdb_id: doc.id, ...(doc.data() || {})}));

  const mode = theater.pos_calibrated === true ? "calibrated" : "cold_start";
  const affinityWeights = theater.affinity_weights || {
    genres: {},
    ratings: {},
    event_boost: 1,
  };

  const scored = allFilms.map((film) => {
    const tmdbId = String(film.tmdb_id || "").trim();
    const occupancyRate = occupancyByFilm.has(tmdbId)
      ? occupancyByFilm.get(tmdbId)
      : 0.5;

    const result = scoreFilm({
      film,
      theater,
      mode,
      peerOccupancyRate: occupancyRate,
      affinityWeights,
    });

    return {
      tmdb_id: tmdbId,
      title: String(film.title || "Untitled"),
      score: Math.round(clamp(result.score, 0, 1) * 100),
      is_repertory: film.is_repertory === true,
      match_reasons: buildMatchReasons({
        peerOccupancyRate: occupancyRate,
        marketSignal: result.marketSignal,
        archetypeSignal: result.archetypeSignal,
        mode,
      }),
    };
  });

  const firstRunPicks = scored
    .filter((row) => !row.is_repertory)
    .sort((a, b) => b.score - a.score)
    .slice(0, 15)
    .map(({is_repertory, ...rest}) => rest);

  const repertoryPicks = scored
    .filter((row) => row.is_repertory)
    .sort((a, b) => b.score - a.score)
    .slice(0, 15)
    .map(({is_repertory, ...rest}) => rest);

  await db.collection(COLLECTIONS.VENUE_RECOMMENDATIONS).doc(theaterId).set({
    theater_id: theaterId,
    mode,
    first_run_picks: firstRunPicks,
    repertory_picks: repertoryPicks,
    generated_at: admin.firestore.FieldValue.serverTimestamp(),
  }, {merge: true});

  return {
    theater_id: theaterId,
    mode,
    first_run_count: firstRunPicks.length,
    repertory_count: repertoryPicks.length,
  };
}

function detectMappedHeaders(headers) {
  const normalized = headers.map((h) => normalizeHeaderName(h));

  const findKey = (aliases) => {
    for (let i = 0; i < normalized.length; i += 1) {
      if (aliases.has(normalized[i])) {
        return headers[i];
      }
    }
    return null;
  };

  return {
    film_title: findKey(new Set(["film_title", "title", "movie_title", "film", "movie"])),
    screening_date: findKey(new Set(["screening_date", "date", "show_date", "screeningdate"])),
    tickets_sold: findKey(new Set(["tickets_sold", "sold", "tickets", "admissions", "qty_sold"])),
    auditorium_capacity: findKey(new Set(["auditorium_capacity", "capacity", "seats", "total_seats", "house_capacity"])),
    event_type: findKey(new Set(["event_type", "type", "program_type", "event"])),
  };
}

async function searchTmdbMovieId({title, dateIso, tmdbApiKey}) {
  const query = normalizeText(title);
  if (!query) return null;

  const endpoint = new URL("https://api.themoviedb.org/3/search/movie");
  endpoint.searchParams.set("api_key", tmdbApiKey);
  endpoint.searchParams.set("query", query);
  endpoint.searchParams.set("include_adult", "false");
  if (dateIso) {
    endpoint.searchParams.set("year", String(yearFromIsoDate(dateIso) || ""));
  }

  const response = await fetch(endpoint);
  if (!response.ok) {
    throw new Error(`TMDb search failed (${response.status}) for ${query}`);
  }

  const json = await response.json();
  const first = Array.isArray(json?.results) ? json.results[0] : null;
  return first?.id ? String(first.id) : null;
}

async function fetchTmdbMovieDetails({tmdbId, tmdbApiKey}) {
  const endpoint = new URL(`https://api.themoviedb.org/3/movie/${encodeURIComponent(tmdbId)}`);
  endpoint.searchParams.set("api_key", tmdbApiKey);

  const releaseEndpoint = new URL(`https://api.themoviedb.org/3/movie/${encodeURIComponent(tmdbId)}/release_dates`);
  releaseEndpoint.searchParams.set("api_key", tmdbApiKey);

  const [detailsRes, releaseRes] = await Promise.all([fetch(endpoint), fetch(releaseEndpoint)]);
  if (!detailsRes.ok) {
    throw new Error(`TMDb movie details failed (${detailsRes.status}) for ${tmdbId}`);
  }

  const details = await detailsRes.json();
  const releaseJson = releaseRes.ok ? await releaseRes.json() : {results: []};

  let mpaa = "NR";
  if (Array.isArray(releaseJson.results)) {
    const us = releaseJson.results.find((row) => row.iso_3166_1 === "US");
    if (us && Array.isArray(us.release_dates)) {
      const cert = us.release_dates.find((row) => String(row.certification || "").trim().length > 0);
      if (cert?.certification) {
        mpaa = String(cert.certification).trim();
      }
    }
  }

  const releaseDate = String(details.release_date || "").trim();
  const releaseYear = yearFromIsoDate(releaseDate);
  const currentYear = new Date().getUTCFullYear();

  return {
    tmdb_id: String(details.id),
    title: String(details.title || "Untitled"),
    release_date: releaseDate,
    release_year: releaseYear,
    genres: Array.isArray(details.genres) ? details.genres.map((g) => String(g.name || "").trim()).filter(Boolean) : [],
    mpaa_rating: mpaa,
    runtime_minutes: numberOr(details.runtime, 0),
    popularity_score: numberOr(details.popularity, 0),
    is_repertory: releaseYear > 0 ? (currentYear - releaseYear) > 1 : false,
    anniversary_milestone: releaseYear > 0 ? anniversaryMilestone(currentYear - releaseYear) : undefined,
  };
}

function anniversaryMilestone(ageYears) {
  if (ageYears >= 30 && ageYears % 5 === 0) return ageYears;
  if (ageYears >= 20 && ageYears % 5 === 0) return ageYears;
  if (ageYears >= 10 && ageYears % 5 === 0) return ageYears;
  return undefined;
}

async function ensureFilmRecord({db, tmdbId, tmdbApiKey, admin}) {
  const docRef = db.collection(COLLECTIONS.FILMS).doc(String(tmdbId));
  const snap = await docRef.get();
  if (snap.exists) {
    return {tmdb_id: String(tmdbId), ...(snap.data() || {})};
  }

  const film = await fetchTmdbMovieDetails({tmdbId, tmdbApiKey});
  await docRef.set({
    ...film,
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
  }, {merge: true});
  return film;
}

async function parsePosCsvRows({bucket, objectName}) {
  const tmpPath = path.join(os.tmpdir(), `pos-${Date.now()}-${Math.random().toString(36).slice(2)}.csv`);
  await bucket.file(objectName).download({destination: tmpPath});

  const csvContent = await fsp.readFile(tmpPath, "utf8");
  await fsp.unlink(tmpPath).catch(() => undefined);

  const records = parse(csvContent, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
  });

  if (!Array.isArray(records) || records.length === 0) {
    return {rows: [], mapping: null};
  }

  const headers = Object.keys(records[0] || {});
  const mapping = detectMappedHeaders(headers);

  if (!mapping.film_title || !mapping.screening_date || !mapping.tickets_sold || !mapping.auditorium_capacity) {
    throw new Error("CSV missing one or more required columns (film_title, screening_date, tickets_sold, auditorium_capacity)");
  }

  return {rows: records, mapping};
}

async function processPosUploadInternal({db, admin, object, tmdbApiKey}) {
  const name = String(object?.name || "");
  const match = /^pos_uploads\/([^/]+)\/history\.csv$/i.exec(name);
  if (!match) {
    logger.info("Ignoring storage object that does not match POS upload path", {name});
    return {ignored: true};
  }

  const theaterId = match[1];
  const bucketName = object.bucket;
  if (!bucketName) {
    throw new Error("Missing storage bucket name in finalize event");
  }

  const theaterRef = db.collection(COLLECTIONS.THEATERS).doc(theaterId);
  const theaterSnap = await theaterRef.get();
  if (!theaterSnap.exists) {
    throw new Error(`No theater found for theater_id=${theaterId}`);
  }

  const bucket = admin.storage().bucket(bucketName);
  const {rows, mapping} = await parsePosCsvRows({bucket, objectName: name});

  const byGenreTotals = {};
  const byGenreScreenings = {};
  const byRatingTotals = {};
  const byRatingScreenings = {};

  let totalTickets = 0;
  let totalScreenings = 0;
  let totalOccupancy = 0;
  let eventScreenings = 0;
  let eventOccupancy = 0;

  for (const row of rows) {
    try {
      const title = normalizeText(row[mapping.film_title]);
      const dateIso = parseIsoDate(row[mapping.screening_date]);
      const sold = Math.max(0, numberOr(row[mapping.tickets_sold], 0));
      const capacity = Math.max(0, numberOr(row[mapping.auditorium_capacity], 0));
      const eventType = normalizeText(mapping.event_type ? row[mapping.event_type] : "").toLowerCase();

      if (!title || !dateIso || capacity <= 0) {
        continue;
      }

      const occupancy = clamp(sold / capacity, 0, 1);
      const tmdbId = await searchTmdbMovieId({title, dateIso, tmdbApiKey});
      if (!tmdbId) {
        logger.warn("Unable to map POS row title to TMDb id", {theaterId, title, dateIso});
        continue;
      }

      const film = await ensureFilmRecord({db, tmdbId, tmdbApiKey, admin});
      const genres = Array.isArray(film.genres) ? film.genres : [];
      const rating = String(film.mpaa_rating || "NR");

      totalTickets += sold;
      totalScreenings += 1;
      totalOccupancy += occupancy;

      if (eventType) {
        eventScreenings += 1;
        eventOccupancy += occupancy;
      }

      genres.forEach((genre) => {
        const key = String(genre || "").trim();
        if (!key) return;
        byGenreTotals[key] = numberOr(byGenreTotals[key], 0) + sold;
        byGenreScreenings[key] = numberOr(byGenreScreenings[key], 0) + 1;
      });

      byRatingTotals[rating] = numberOr(byRatingTotals[rating], 0) + sold;
      byRatingScreenings[rating] = numberOr(byRatingScreenings[rating], 0) + 1;
    } catch (error) {
      logger.error("Failed to parse POS CSV row; skipping row", {
        theaterId,
        error: error?.message || String(error),
      });
    }
  }

  const avgTicketsPerScreening = totalScreenings > 0 ? totalTickets / totalScreenings : 0;

  const genreWeights = {};
  Object.keys(byGenreTotals).forEach((genre) => {
    const screenings = Math.max(1, numberOr(byGenreScreenings[genre], 1));
    const genreAvg = byGenreTotals[genre] / screenings;
    const multiplier = avgTicketsPerScreening > 0 ? genreAvg / avgTicketsPerScreening : 1;
    genreWeights[genre] = clamp(multiplier, 0.5, 1.8);
  });

  const ratingWeights = {};
  Object.keys(byRatingTotals).forEach((rating) => {
    const screenings = Math.max(1, numberOr(byRatingScreenings[rating], 1));
    const ratingAvg = byRatingTotals[rating] / screenings;
    const multiplier = avgTicketsPerScreening > 0 ? ratingAvg / avgTicketsPerScreening : 1;
    ratingWeights[rating] = clamp(multiplier, 0.5, 1.8);
  });

  const baselineOccupancy = totalScreenings > 0 ? totalOccupancy / totalScreenings : 0.5;
  const eventAvgOccupancy = eventScreenings > 0 ? eventOccupancy / eventScreenings : baselineOccupancy;
  const eventBoost = baselineOccupancy > 0 ? clamp(eventAvgOccupancy / baselineOccupancy, 0.7, 1.5) : 1;

  await theaterRef.set({
    pos_calibrated: true,
    affinity_weights: {
      genres: genreWeights,
      ratings: ratingWeights,
      event_boost: eventBoost,
    },
    updated_at: admin.firestore.FieldValue.serverTimestamp(),
  }, {merge: true});

  const recalc = await recalculateRecommendationsInternal({db, admin, theaterId});

  logger.info("Processed POS history upload and updated theater calibration", {
    theaterId,
    totalRows: rows.length,
    parsedScreenings: totalScreenings,
  });

  return {
    ok: true,
    theater_id: theaterId,
    rows_processed: totalScreenings,
    recommendations_mode: recalc.mode,
  };
}

function createTheatricalRecommendationApi({db, admin}) {
  const callOpts = {
    memory: "1GiB",
    timeoutSeconds: 300,
    secrets: [TMDB_API_KEY, CENSUS_API_KEY],
  };

  const readOpts = {
    memory: "512MiB",
    timeoutSeconds: 120,
  };

  return {
    updateTheaterDemographics: onCall(callOpts, async (request) => {
      const theaterId = normalizeText(request.data?.theater_id || request.data?.theaterId);
      if (!theaterId) {
        throw new HttpsError("invalid-argument", "Missing theater_id");
      }

      const censusApiKey = CENSUS_API_KEY.value();
      if (!censusApiKey) {
        throw new HttpsError("failed-precondition", "CENSUS_API_KEY secret is not configured");
      }

      return updateTheaterDemographicsInternal({db, admin, theaterId, censusApiKey});
    }),

    recalculateRecommendations: onCall(callOpts, async (request) => {
      const theaterId = normalizeText(request.data?.theater_id || request.data?.theaterId);
      if (!theaterId) {
        throw new HttpsError("invalid-argument", "Missing theater_id");
      }

      return recalculateRecommendationsInternal({db, admin, theaterId});
    }),

    getVenueRecommendations: onCall(readOpts, async (request) => {
      const theaterId = normalizeText(request.data?.theater_id || request.data?.theaterId);
      if (!theaterId) {
        throw new HttpsError("invalid-argument", "Missing theater_id");
      }

      const [theaterSnap, recSnap] = await Promise.all([
        db.collection(COLLECTIONS.THEATERS).doc(theaterId).get(),
        db.collection(COLLECTIONS.VENUE_RECOMMENDATIONS).doc(theaterId).get(),
      ]);

      if (!theaterSnap.exists) {
        throw new HttpsError("not-found", `Theater not found: ${theaterId}`);
      }

      const theater = theaterSnap.data() || {};
      const rec = recSnap.exists ? (recSnap.data() || {}) : null;

      return {
        ok: true,
        theater_id: theaterId,
        theater_name: String(theater.theater_name || theaterId),
        mode: rec?.mode || null,
        first_run_picks: Array.isArray(rec?.first_run_picks) ? rec.first_run_picks : [],
        repertory_picks: Array.isArray(rec?.repertory_picks) ? rec.repertory_picks : [],
        generated_at: rec?.generated_at || null,
      };
    }),

    onPosHistoryUploadFinalized: onObjectFinalized({
      memory: "1GiB",
      timeoutSeconds: 540,
      secrets: [TMDB_API_KEY, CENSUS_API_KEY],
    }, async (event) => {
      const tmdbApiKey = TMDB_API_KEY.value();
      if (!tmdbApiKey) {
        logger.error("TMDB_API_KEY secret is missing; skipping POS upload processing", {
          object: event.data?.name,
        });
        return;
      }

      try {
        await processPosUploadInternal({
          db,
          admin,
          object: event.data || {},
          tmdbApiKey,
        });
      } catch (error) {
        logger.error("POS CSV ingestion failed", {
          error: error?.message || String(error),
          object: event.data?.name,
        });
      }
    }),

    nightlyRecommendationRefresh: onSchedule({
      schedule: "0 6 * * *",
      timeZone: "America/Los_Angeles",
      memory: "1GiB",
      timeoutSeconds: 540,
      secrets: [CENSUS_API_KEY],
    }, async () => {
      const censusApiKey = CENSUS_API_KEY.value();
      if (!censusApiKey) {
        logger.error("CENSUS_API_KEY secret is missing; nightly refresh skipped");
        return;
      }

      const theatersSnap = await db.collection(COLLECTIONS.THEATERS).get();
      for (const theaterDoc of theatersSnap.docs) {
        const theaterData = theaterDoc.data() || {};
        const theaterId = String(theaterData.theater_id || theaterDoc.id);

        try {
          await updateTheaterDemographicsInternal({db, admin, theaterId, censusApiKey});
          await recalculateRecommendationsInternal({db, admin, theaterId});
        } catch (error) {
          logger.error("Nightly recommendation refresh failed for theater", {
            theaterId,
            error: error?.message || String(error),
          });
        }
      }
    }),
  };
}

module.exports = {
  createTheatricalRecommendationApi,
  __private: {
    recalculateRecommendationsInternal,
  },
};
