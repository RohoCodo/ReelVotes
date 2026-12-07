#!/usr/bin/env node
/* eslint-disable no-console */

const fs = require("fs");
const path = require("path");

function loadFirebaseAdmin() {
  try {
    return require("firebase-admin");
  } catch (_err) {
    return require(path.resolve(__dirname, "../functions/node_modules/firebase-admin"));
  }
}

const admin = loadFirebaseAdmin();

const PROJECT_ID = "reelconvo";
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
  ["rialto-elmwood", "Rialto Cinemas Elmwood", "Berkeley", "CA", "94705", "suburban_prestige"],
  ["grand-lake", "Grand Lake Theater", "Oakland", "CA", "94610", "urban_repertory"],
  ["roxie", "Roxie Theater", "San Francisco", "CA", "94110", "urban_repertory"],
  ["rafael-film-center", "Rafael Film Center", "San Rafael", "CA", "94901", "suburban_prestige"],
  ["jacob-burns", "Jacob Burns Film Center", "Pleasantville", "NY", "10570", "suburban_prestige"],
  ["hollywood-theatre", "Hollywood Theatre", "Portland", "OR", "97212", "urban_repertory"],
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

const DEMOGRAPHICS_BY_THEATER = {
  "orinda-theatre": [44.1, 188500, 72.5, 61.9],
  "new-parkway": [36.2, 109200, 58.1, 33.8],
  "rialto-elmwood": [38.1, 152100, 78.6, 47.2],
  "grand-lake": [39.7, 131400, 66.1, 43.8],
  "roxie": [37.9, 141800, 74.9, 34.1],
  "rafael-film-center": [45.3, 127700, 63.2, 52.1],
  "jacob-burns": [42.5, 176300, 77.4, 55.0],
  "hollywood-theatre": [35.1, 101900, 54.8, 38.6],
};

const TOP_5_PEERS = {
  "orinda-theatre": [
    "rialto-elmwood",
    "grand-lake",
    "rafael-film-center",
    "jacob-burns",
    "hollywood-theatre",
  ],
  "new-parkway": [
    "grand-lake",
    "roxie",
    "hollywood-theatre",
    "rialto-elmwood",
    "rafael-film-center",
  ],
};

const FIRST_RUN_SPECIALTY_FILMS = [
  ["960001", "Anora", ["Drama", "Comedy"], "R", 2024, "2024-11-01", 139, 14200, 89.3],
  ["960002", "The Brutalist", ["Drama", "History"], "R", 2024, "2024-12-06", 215, 13750, 86.2],
  ["960003", "Sing Sing", ["Drama"], "R", 2024, "2024-07-12", 107, 11800, 84.7],
  ["960004", "A Real Pain", ["Comedy", "Drama"], "R", 2024, "2024-11-08", 90, 10300, 79.2],
  ["960005", "Hard Truths", ["Drama"], "R", 2024, "2024-12-13", 97, 9600, 74.6],
  ["960006", "Flow", ["Animation", "Fantasy"], "PG", 2024, "2024-10-18", 85, 9200, 76.4],
  ["960007", "The Seed of the Sacred Fig", ["Drama", "Thriller"], "PG-13", 2024, "2024-11-22", 167, 10150, 77.9],
  ["960008", "Bird", ["Drama"], "R", 2024, "2024-12-20", 119, 8800, 70.8],
  ["960009", "Dahomey", ["Documentary"], "PG", 2024, "2024-10-25", 68, 7600, 65.7],
  ["960010", "No Other Land", ["Documentary"], "PG-13", 2024, "2024-11-15", 95, 8150, 71.3],
  ["960011", "All We Imagine as Light", ["Drama", "Romance"], "PG", 2024, "2024-11-29", 118, 9050, 73.5],
  ["960012", "The Return", ["Drama", "Epic"], "PG-13", 2024, "2024-12-27", 126, 9300, 68.4],
  ["960013", "The Outrun", ["Drama"], "R", 2024, "2024-09-20", 116, 9800, 72.1],
  ["960014", "Close Your Eyes", ["Drama", "Mystery"], "PG-13", 2024, "2024-10-04", 169, 8450, 67.8],
  ["960015", "La Chimera", ["Comedy", "Fantasy"], "R", 2024, "2024-03-29", 133, 9900, 75.9],
].map(([tmdb_id, title, genres, mpaa_rating, release_year, release_date, runtime_minutes, specialty_pta, popularity_score]) => ({
  tmdb_id,
  title,
  genres,
  mpaa_rating,
  is_repertory: false,
  release_year,
  release_date,
  runtime_minutes,
  specialty_pta,
  popularity_score,
  anniversary_milestone: 0,
}));

const REPERTORY_FILMS = [
  ["970001", "The Matrix", ["Sci-Fi", "Action", "Cult"], "R", 1999, "1999-03-31", 136, 95.0, 25],
  ["970002", "Do the Right Thing", ["Drama", "Comedy"], "R", 1989, "1989-06-30", 120, 87.6, 35],
  ["970003", "Paris, Texas", ["Drama"], "R", 1984, "1984-05-19", 145, 74.2, 40],
  ["970004", "The Red Shoes", ["Drama", "Music"], "NR", 1948, "1948-09-06", 133, 66.1, 75],
  ["970005", "Stop Making Sense", ["Music", "Documentary"], "PG", 1984, "1984-11-16", 88, 83.4, 40],
  ["970006", "Blue Velvet", ["Drama", "Mystery", "Cult"], "R", 1986, "1986-09-19", 120, 79.8, 40],
  ["970007", "The Apartment", ["Comedy", "Romance"], "PG", 1960, "1960-06-15", 125, 71.0, 65],
  ["970008", "Hausu", ["Horror", "Cult", "Comedy"], "PG-13", 1977, "1977-07-30", 88, 62.2, 50],
  ["970009", "Wings of Desire", ["Drama", "Fantasy"], "PG-13", 1987, "1987-09-23", 128, 68.9, 40],
  ["970010", "Before Sunrise", ["Romance", "Drama"], "R", 1995, "1995-01-27", 101, 73.5, 30],
  ["970011", "Mulholland Drive", ["Mystery", "Drama"], "R", 2001, "2001-10-19", 147, 82.1, 25],
  ["970012", "Spirited Away", ["Animation", "Fantasy"], "PG", 2001, "2001-07-20", 125, 84.9, 25],
  ["970013", "The Third Man", ["Noir", "Thriller"], "PG", 1949, "1949-08-31", 104, 64.7, 75],
  ["970014", "The Umbrellas of Cherbourg", ["Romance", "Musical"], "PG", 1964, "1964-02-19", 91, 63.9, 60],
  ["970015", "Y Tu Mama Tambien", ["Drama", "Road"], "R", 2001, "2001-06-08", 106, 69.4, 25],
].map(([tmdb_id, title, genres, mpaa_rating, release_year, release_date, runtime_minutes, popularity_score, anniversary_milestone]) => ({
  tmdb_id,
  title,
  genres,
  mpaa_rating,
  is_repertory: true,
  release_year,
  release_date,
  runtime_minutes,
  specialty_pta: 0,
  popularity_score,
  anniversary_milestone,
}));

const FILMS = [...FIRST_RUN_SPECIALTY_FILMS, ...REPERTORY_FILMS];

const OCCUPANCY_FRIDAYS = ["2026-11-06", "2026-11-13", "2026-11-20", "2026-11-27"];

function stableHash(input) {
  let h = 2166136261;
  const s = String(input);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function occupancyRate(theaterId, film, observedDate) {
  const baseline = film.is_repertory ? 0.44 : 0.58;
  const jitter = (stableHash(`${theaterId}|${film.tmdb_id}|${observedDate}`) % 3600) / 10000;
  const archetypeAdj = theaterId.includes("grand") || theaterId.includes("roxie") ? 0.04 : 0;
  const rate = baseline + jitter + archetypeAdj;
  return Math.max(0.22, Math.min(0.97, Number(rate.toFixed(3))));
}

async function commitInChunks(db, writes, chunkSize = 400) {
  for (let i = 0; i < writes.length; i += chunkSize) {
    const chunk = writes.slice(i, i + chunkSize);
    const batch = db.batch();
    chunk.forEach((write) => {
      batch.set(write.ref, write.data, {merge: true});
    });
    await batch.commit();
  }
}

async function verifyDocExists(db, collectionName, docId) {
  const snap = await db.collection(collectionName).doc(docId).get();
  return snap.exists;
}

async function countPeerBenchmarks(db) {
  const snap = await db.collection(COLLECTIONS.THEATERS)
    .where("is_peer_benchmark", "==", true)
    .get();
  return snap.size;
}

function writeCsvFixtures() {
  const orindaCsv = [
    "business_date,show_start_local,film_title,auditorium,seats_available,tickets_sold,gross_usd,avg_ticket_usd",
    "2026-10-02,19:30,Anora,1,220,162,2673.00,16.50",
    "2026-10-09,19:30,The Brutalist,1,220,148,2516.00,17.00",
    "2026-10-16,19:30,Sing Sing,1,220,137,2260.50,16.50",
    "2026-10-23,19:30,The Seed of the Sacred Fig,1,220,126,2079.00,16.50",
    "2026-10-30,19:30,All We Imagine as Light,1,220,119,1963.50,16.50",
    "2026-11-06,19:30,The Matrix,1,220,174,2697.00,15.50",
    "2026-11-13,19:30,Mulholland Drive,1,220,151,2340.50,15.50",
    "2026-11-20,19:30,Spirited Away,1,220,183,2836.50,15.50",
    "2026-11-27,19:30,Do the Right Thing,1,220,167,2588.50,15.50",
  ].join("\n");

  const parkwayCsv = [
    "business_date,show_start_local,film_title,auditorium,seats_available,tickets_sold,gross_usd,avg_ticket_usd",
    "2026-10-02,20:00,Anora,Main Hall,185,141,2115.00,15.00",
    "2026-10-09,20:00,A Real Pain,Main Hall,185,132,1980.00,15.00",
    "2026-10-16,20:00,Flow,Main Hall,185,118,1770.00,15.00",
    "2026-10-23,20:00,No Other Land,Main Hall,185,109,1635.00,15.00",
    "2026-10-30,20:00,Bird,Main Hall,185,101,1515.00,15.00",
    "2026-11-06,20:00,Hausu,Main Hall,185,146,2044.00,14.00",
    "2026-11-13,20:00,Stop Making Sense,Main Hall,185,154,2156.00,14.00",
    "2026-11-20,20:00,Before Sunrise,Main Hall,185,133,1862.00,14.00",
    "2026-11-27,20:00,Y Tu Mama Tambien,Main Hall,185,127,1778.00,14.00",
  ].join("\n");

  fs.writeFileSync(path.resolve(__dirname, "test_orinda_pos.csv"), `${orindaCsv}\n`, "utf8");
  fs.writeFileSync(path.resolve(__dirname, "test_new_parkway_pos.csv"), `${parkwayCsv}\n`, "utf8");
}

async function main() {
  if (!admin.apps.length) {
    admin.initializeApp({projectId: PROJECT_ID});
  }

  writeCsvFixtures();

  const db = admin.firestore();
  const now = admin.firestore.FieldValue.serverTimestamp();
  const writes = [];

  const allTheaters = [...TARGET_THEATERS, ...PEER_THEATERS];
  for (const theater of allTheaters) {
    writes.push({
      ref: db.collection(COLLECTIONS.THEATERS).doc(theater.id),
      data: {
        ...theater,
        updated_at: now,
      },
    });
  }

  for (const theater of allTheaters) {
    const [median_age, median_household_income, bachelors_degree_pct, family_household_pct] =
      DEMOGRAPHICS_BY_THEATER[theater.id] || [38, 120000, 60, 45];

    writes.push({
      ref: db.collection(COLLECTIONS.THEATER_DEMOGRAPHICS).doc(theater.id),
      data: {
        theater_id: theater.id,
        is_peer_benchmark: Boolean(theater.is_peer_benchmark),
        radius_miles: 15,
        median_age,
        median_household_income,
        bachelors_degree_pct,
        family_household_pct,
        top_5_peer_ids: TOP_5_PEERS[theater.id] || [],
        updated_at: now,
      },
    });
  }

  for (const film of FILMS) {
    writes.push({
      ref: db.collection(COLLECTIONS.FILMS).doc(film.tmdb_id),
      data: {
        ...film,
        updated_at: now,
      },
    });
  }

  for (const peer of PEER_THEATERS) {
    for (const film of FILMS) {
      for (const observedDate of OCCUPANCY_FRIDAYS) {
        const occupancy_rate = occupancyRate(peer.id, film, observedDate);
        const docId = `${peer.id}_${film.tmdb_id}_${observedDate}`;
        writes.push({
          ref: db.collection(COLLECTIONS.PEER_OCCUPANCY).doc(docId),
          data: {
            theater_id: peer.id,
            tmdb_id: film.tmdb_id,
            occupancy_rate,
            observed_date: observedDate,
            snapshot_type: "friday_night",
            is_weekend: true,
            is_peer_benchmark: true,
            updated_at: now,
          },
        });
      }
    }
  }

  await commitInChunks(db, writes);

  const checks = await Promise.all([
    verifyDocExists(db, COLLECTIONS.THEATERS, "orinda-theatre"),
    verifyDocExists(db, COLLECTIONS.THEATERS, "new-parkway"),
    verifyDocExists(db, COLLECTIONS.THEATER_DEMOGRAPHICS, "orinda-theatre"),
    verifyDocExists(db, COLLECTIONS.THEATER_DEMOGRAPHICS, "new-parkway"),
    verifyDocExists(db, COLLECTIONS.FILMS, FIRST_RUN_SPECIALTY_FILMS[0].tmdb_id),
    verifyDocExists(db, COLLECTIONS.FILMS, REPERTORY_FILMS[0].tmdb_id),
  ]);

  const peerCount = await countPeerBenchmarks(db);

  const summary = {
    projectId: PROJECT_ID,
    writesAttempted: writes.length,
    targetTheatersSeeded: checks[0] && checks[1],
    targetDemographicsSeeded: checks[2] && checks[3],
    filmsSeeded: checks[4] && checks[5],
    peerBenchmarkTheatersFound: peerCount,
    expectedFilmCount: FILMS.length,
    expectedPeerOccupancyDocs: PEER_THEATERS.length * FILMS.length * OCCUPANCY_FRIDAYS.length,
    csvFixtures: [
      path.resolve(__dirname, "test_orinda_pos.csv"),
      path.resolve(__dirname, "test_new_parkway_pos.csv"),
    ],
  };

  console.log("Seed complete:");
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  const message = error?.message || String(error);
  const code = error?.code || "unknown";
  console.error(`Seed failed [${code}]: ${message}`);
  process.exitCode = 1;
});
