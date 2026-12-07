#!/usr/bin/env node
/* eslint-disable no-console */

const path = require("path");

function loadFirebaseAdmin() {
  try {
    return require("firebase-admin");
  } catch (_err) {
    return require(path.resolve(__dirname, "../functions/node_modules/firebase-admin"));
  }
}

const admin = loadFirebaseAdmin();
const { __private } = require(path.resolve(__dirname, "../functions/theater-recommendations"));

if (!__private || typeof __private.recalculateRecommendationsInternal !== "function") {
  throw new Error("Missing recalculateRecommendationsInternal export from functions/theater-recommendations.js");
}

const COLLECTIONS = {
  THEATERS: "theaters",
  THEATER_DEMOGRAPHICS: "theater_demographics",
  FILMS: "films",
  PEER_OCCUPANCY: "peer_occupancy",
};

const TARGET_THEATERS = [
  {
    id: "orinda-theatre",
    theater_id: "orinda-theatre",
    theater_name: "Orinda Theatre",
    city: "Orinda",
    state_abbr: "CA",
    zip_code: "94563",
    archetype: "suburban_prestige",
    is_peer_benchmark: false,
    pos_calibrated: false,
  },
  {
    id: "new-parkway",
    theater_id: "new-parkway",
    theater_name: "The New Parkway Theater",
    city: "Oakland",
    state_abbr: "CA",
    zip_code: "94612",
    archetype: "urban_repertory",
    is_peer_benchmark: false,
    pos_calibrated: false,
  },
];

const PEER_THEATERS = [
  ["roxie-sf", "Roxie Theater", "San Francisco", "CA", "94110", "urban_repertory"],
  ["balboa-sf", "Balboa Theater", "San Francisco", "CA", "94121", "urban_repertory"],
  ["rialto-berkeley", "Rialto Cinemas Elmwood", "Berkeley", "CA", "94705", "suburban_prestige"],
  ["rafael-sanrafael", "Christopher B. Smith Rafael", "San Rafael", "CA", "94901", "suburban_prestige"],
  ["cerrito-elcerrito", "Cerrito Speakeasy Theater", "El Cerrito", "CA", "94530", "urban_repertory"],
  ["coolidge-brookline", "Coolidge Corner Theatre", "Brookline", "MA", "02446", "suburban_prestige"],
  ["musicbox-chicago", "Music Box Theatre", "Chicago", "IL", "60613", "urban_repertory"],
  ["alamo-mission", "Alamo Drafthouse Mission", "San Francisco", "CA", "94103", "urban_repertory"],
  ["ifc-nyc", "IFC Center", "New York", "NY", "10014", "urban_repertory"],
  ["landmark-emeryville", "Landmark Theatres Emeryville", "Emeryville", "CA", "94608", "suburban_prestige"],
].map(([id, theater_name, city, state_abbr, zip_code, archetype]) => ({
  id,
  theater_id: id,
  theater_name,
  city,
  state_abbr,
  zip_code,
  archetype,
  is_peer_benchmark: true,
  pos_calibrated: false,
}));

const PEER_DEMOGRAPHICS = {
  "roxie-sf": [38.9, 148500, 74.2, 41.1],
  "balboa-sf": [40.4, 162100, 79.4, 43.2],
  "rialto-berkeley": [36.3, 129300, 68.7, 46.1],
  "rafael-sanrafael": [43.1, 123400, 61.5, 52.6],
  "cerrito-elcerrito": [39.2, 118900, 58.8, 49.4],
  "coolidge-brookline": [37.6, 145800, 71.3, 44.8],
  "musicbox-chicago": [35.7, 103500, 55.1, 39.3],
  "alamo-mission": [34.8, 137400, 66.9, 35.9],
  "ifc-nyc": [36.9, 171900, 81.7, 32.4],
  "landmark-emeryville": [38.2, 136700, 64.4, 40.5],
};

const FILMS = [
  ["910001", "Anora", ["Drama", "Comedy"], "R", false, 14200, 88.1, 0],
  ["910002", "The Brutalist", ["Drama", "Biography"], "R", false, 13800, 76.3, 0],
  ["910003", "Past Lives", ["Drama", "Romance"], "PG-13", false, 12600, 82.5, 0],
  ["910004", "Perfect Days", ["Drama"], "PG", false, 9700, 73.1, 0],
  ["910005", "The Zone of Interest", ["Drama", "History"], "PG-13", false, 11900, 75.4, 0],
  ["910006", "The Holdovers", ["Comedy", "Drama"], "R", false, 11250, 79.7, 0],
  ["910007", "All We Imagine as Light", ["Drama"], "PG", false, 8900, 66.8, 0],
  ["910008", "A Real Pain", ["Comedy", "Drama"], "R", false, 10300, 71.2, 0],
  ["910009", "Nosferatu", ["Horror", "Drama"], "R", false, 13400, 84.6, 0],
  ["910010", "Flow", ["Animation", "Drama"], "PG", false, 9400, 69.5, 0],
  ["920001", "The Matrix", ["Sci-Fi", "Action", "Cult"], "R", true, 0, 95.0, 25],
  ["920002", "Do the Right Thing", ["Drama", "Comedy"], "R", true, 0, 86.3, 35],
  ["920003", "Paris, Texas", ["Drama"], "R", true, 0, 72.1, 40],
  ["920004", "The Red Shoes", ["Drama", "Music"], "NR", true, 0, 65.8, 75],
  ["920005", "Stop Making Sense", ["Music", "Documentary"], "PG", true, 0, 81.6, 40],
  ["920006", "Blue Velvet", ["Drama", "Mystery", "Cult"], "R", true, 0, 78.4, 40],
  ["920007", "The Apartment", ["Comedy", "Romance"], "PG", true, 0, 70.2, 65],
  ["920008", "Hausu", ["Horror", "Cult", "Comedy"], "PG-13", true, 0, 61.9, 45],
  ["920009", "Wings of Desire", ["Drama", "Fantasy"], "PG-13", true, 0, 69.1, 40],
  ["920010", "Before Sunrise", ["Romance", "Drama"], "R", true, 0, 74.0, 30],
].map(([tmdb_id, title, genres, mpaa_rating, is_repertory, specialty_pta, popularity_score, anniversary_milestone]) => ({
  tmdb_id,
  title,
  genres,
  mpaa_rating,
  is_repertory,
  specialty_pta,
  popularity_score,
  anniversary_milestone,
  runtime_minutes: 110,
}));

function hashToUnit(value) {
  let h = 2166136261;
  const s = String(value);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

function occupancyFor(peerId, film) {
  const base = film.is_repertory ? 0.42 : 0.55;
  const bump = hashToUnit(`${peerId}|${film.tmdb_id}`) * 0.32;
  return Math.min(0.95, Math.max(0.22, Number((base + bump).toFixed(3))));
}

async function commitInChunks(db, writes, chunkSize = 400) {
  for (let i = 0; i < writes.length; i += chunkSize) {
    const chunk = writes.slice(i, i + chunkSize);
    const batch = db.batch();
    chunk.forEach((w) => batch.set(w.ref, w.data, { merge: true }));
    await batch.commit();
  }
}

async function main() {
  if (!admin.apps.length) {
    const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "reelconvo";
    admin.initializeApp({ projectId });
  }

  const db = admin.firestore();
  const now = admin.firestore.FieldValue.serverTimestamp();

  const writes = [];
  const peerIds = PEER_THEATERS.map((t) => t.theater_id);
  const top5ForOrinda = ["landmark-emeryville", "rafael-sanrafael", "rialto-berkeley", "balboa-sf", "coolidge-brookline"];
  const top5ForParkway = ["roxie-sf", "alamo-mission", "cerrito-elcerrito", "ifc-nyc", "musicbox-chicago"];

  for (const theater of [...TARGET_THEATERS, ...PEER_THEATERS]) {
    writes.push({
      ref: db.collection(COLLECTIONS.THEATERS).doc(theater.id),
      data: {
        ...theater,
        updated_at: now,
      },
    });
  }

  for (const peer of PEER_THEATERS) {
    const [median_age, median_household_income, bachelors_degree_pct, family_household_pct] =
      PEER_DEMOGRAPHICS[peer.theater_id] || [38, 120000, 60, 45];
    writes.push({
      ref: db.collection(COLLECTIONS.THEATER_DEMOGRAPHICS).doc(peer.theater_id),
      data: {
        theater_id: peer.theater_id,
        is_peer_benchmark: true,
        radius_miles: 15,
        median_age,
        median_household_income,
        bachelors_degree_pct,
        family_household_pct,
        top_5_peer_ids: [],
        updated_at: now,
      },
    });
  }

  writes.push({
    ref: db.collection(COLLECTIONS.THEATER_DEMOGRAPHICS).doc("orinda-theatre"),
    data: {
      theater_id: "orinda-theatre",
      radius_miles: 15,
      median_age: 44.1,
      median_household_income: 188500,
      bachelors_degree_pct: 72.5,
      family_household_pct: 61.9,
      top_5_peer_ids: top5ForOrinda,
      updated_at: now,
    },
  });

  writes.push({
    ref: db.collection(COLLECTIONS.THEATER_DEMOGRAPHICS).doc("new-parkway"),
    data: {
      theater_id: "new-parkway",
      radius_miles: 15,
      median_age: 36.2,
      median_household_income: 109200,
      bachelors_degree_pct: 58.1,
      family_household_pct: 33.8,
      top_5_peer_ids: top5ForParkway,
      updated_at: now,
    },
  });

  for (const film of FILMS) {
    writes.push({
      ref: db.collection(COLLECTIONS.FILMS).doc(film.tmdb_id),
      data: {
        ...film,
        release_year: film.is_repertory ? 1999 : 2024,
        release_date: film.is_repertory ? "1999-03-31" : "2024-11-01",
        updated_at: now,
      },
    });
  }

  const fridayDates = ["2026-11-13", "2026-11-20"];
  for (const peerId of peerIds) {
    for (const film of FILMS) {
      for (const date of fridayDates) {
        const occupancy_rate = occupancyFor(`${peerId}|${date}`, film);
        const id = `${peerId}_${film.tmdb_id}_${date}`;
        writes.push({
          ref: db.collection(COLLECTIONS.PEER_OCCUPANCY).doc(id),
          data: {
            theater_id: peerId,
            tmdb_id: film.tmdb_id,
            occupancy_rate,
            observed_date: date,
            snapshot_type: "friday_night",
            is_weekend: true,
            updated_at: now,
          },
        });
      }
    }
  }

  await commitInChunks(db, writes);
  console.log(`Seeded docs: ${writes.length}`);

  const { recalculateRecommendationsInternal } = __private;
  const recalcOrinda = await recalculateRecommendationsInternal({ db, admin, theaterId: "orinda-theatre" });
  const recalcParkway = await recalculateRecommendationsInternal({ db, admin, theaterId: "new-parkway" });

  console.log("Recalculation complete:");
  console.log(JSON.stringify({ recalcOrinda, recalcParkway }, null, 2));
}

main().catch((error) => {
  console.error("Seed failed:", error?.message || error);
  process.exitCode = 1;
});
