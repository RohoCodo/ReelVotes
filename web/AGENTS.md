# GitHub Copilot Instructions: Independent Theater Recommendation Engine (Firebase)

## Project Mission & Architecture Shift
We are actively replacing a legacy Comscore-based prototype with a legal, scalable North American Independent Theater Recommendation Engine built on Firebase (Firestore, Cloud Functions v2, Firebase Storage, and Cloud Run Jobs).

Core Design Principle:
1. Zero-POS Cold-Start Mode: The system must work immediately with zero internal theater POS data by combining U.S. Census trade-area matching, TMDb/box office market signals, and seat-map occupancy from 20-40 peer benchmark theaters (starting with Orinda Theatre and The New Parkway Theater).
2. Calibrated POS Mode: When a theater uploads its own historical POS CSV export to Firebase Storage (pos_uploads/{theater_id}/history.csv), the system automatically calculates venue-specific genre/rating affinity multipliers and shifts its recommendation weights without manual intervention.

## Strict Migration & Deprecation Rules (CRITICAL)
- REMOVE ALL COMSCORE LOGIC: Do NOT read, reference, import, or generate code using Comscore, Rentrak, or legacy Comscore report schemas. If you encounter legacy Comscore parsers or types in existing files, refactor or replace them with the Firestore schema defined below.
- Ignore Legacy Folders: Ignore any files inside _legacy_comscore/ or legacy/.
- Compliance Rule: Never integrate proprietary studio/exhibitor market reports. Rely strictly on public seat maps, public specialty box office metrics, U.S. Census ACS data, TMDb metadata, and venue-owned POS CSV exports.

## Tech Stack & Workspace Standards
- Backend: Firebase Cloud Functions v2 (firebase-functions/v2/firestore, firebase-functions/v2/storage, firebase-functions/v2/scheduler, firebase-functions/v2/https). Always use v2 imports, never v1 functions.firestore.document(...).
- Database: Cloud Firestore via firebase-admin/firestore. Enforce strict TypeScript interfaces on all reads and writes.
- Storage: Firebase Storage (pos_uploads/{theater_id}/history.csv).
- Scraping: Cloud Run Jobs using Playwright/Puppeteer or direct JSON/XHR requests (for Friday/Saturday 7:30 PM seat-map occupancy snapshots).
- External APIs: U.S. Census Bureau API (ACS 5-Year Estimates) and TMDb API v3.

## Firestore Data Schema (src/types/schema.ts)
Use these exact TypeScript interfaces across both frontend and Cloud Functions:

```typescript
import { Timestamp } from 'firebase-admin/firestore';

export interface Theater {
	theater_id: string;
	name: string;
	city: string;
	state: string;
	zip_code: string;
	lat: number;
	lng: number;
	is_peer_benchmark: boolean; // True for the 20-40 bellwether theaters we scrape
	archetype: 'suburban_prestige' | 'urban_repertory' | 'hybrid';
	pos_calibrated: boolean; // Defaults to false; flips to true after CSV upload
	affinity_weights?: {
		genres: Record<string, number>; // e.g., { "Documentary": 1.35, "Horror": 0.85 }
		ratings: Record<string, number>; // e.g., { "PG-13": 1.2, "R": 0.9 }
		event_boost: number;
	};
	updated_at: Timestamp;
}

export interface TheaterDemographics {
	theater_id: string;
	radius_miles: number; // 5-mile and 15-mile trade area aggregates
	median_age: number;
	median_household_income: number;
	bachelors_degree_pct: number;
	family_household_pct: number;
	top_5_peer_ids: string[]; // Computed via cosine similarity against peer benchmarks
}

export interface Film {
	tmdb_id: string;
	title: string;
	release_date: string; // YYYY-MM-DD
	release_year: number;
	genres: string[];
	mpaa_rating: string;
	runtime_minutes: number;
	popularity_score: number;
	specialty_pta?: number; // Weekly Per-Theater Average ($) for limited releases
	is_repertory: boolean; // True if released > 1 year ago
	anniversary_milestone?: number; // e.g., 10, 20, 25, 30
}

export interface PeerOccupancy {
	theater_id: string;
	tmdb_id: string;
	date: string; // YYYY-MM-DD (Friday/Saturday night snapshots)
	sold_seats: number;
	total_seats: number;
	occupancy_rate: number; // sold_seats / total_seats (0.0 to 1.0)
}

export interface ScoredFilm {
	tmdb_id: string;
	title: string;
	score: number; // 0 to 100
	match_reasons: string[]; // Human-readable explanations for theater programmers
}

export interface VenueRecommendations {
	theater_id: string;
	mode: 'cold_start' | 'calibrated';
	first_run_picks: ScoredFilm[]; // Top 15 upcoming/active specialty releases
	repertory_picks: ScoredFilm[]; // Top 15 catalog/event/anniversary picks
	generated_at: Timestamp;
}
```

## Core Business Logic & Algorithms

### 1. Demographic Peer Matching (updateTheaterDemographics)
- Query U.S. Census ACS 5-Year API for median_age, median_household_income, bachelors_degree_pct, and family_household_pct around the theater's ZIP code.
- Normalize these 4 metrics using min-max scaling across all theaters in theater_demographics.
- Compute cosine similarity between the target theater and all documents where is_peer_benchmark === true (excluding the target theater itself).
- Save the top 5 highest-scoring peer theater IDs into top_5_peer_ids.

### 2. Dual-Mode Scoring Engine (recalculateRecommendations)
Always compute two separate ranked lists (first_run_picks and repertory_picks), each capped at the top 15 titles and normalized to a 0-100 scale:
- Cold-Start Mode (pos_calibrated === false):
	- 50% Average occupancy_rate across top_5_peer_ids for that film (default to 0.5 neutral baseline if no peer screening data exists yet).
	- 30% Market Signals (specialty_pta normalized against a $15,000 ceiling for first-run; popularity_score + anniversary_milestone boost for repertory).
	- 20% Archetype Rules (suburban_prestige boosts Drama, Documentary, Biography, PG/PG-13; urban_repertory boosts Cult, Comedy, Horror, Music, interactive events).
- Calibrated Mode (pos_calibrated === true):
	- 40% Venue Historical Affinity (affinity_weights derived from POS history).
	- 35% Average occupancy_rate across top_5_peer_ids.
	- 25% Market Signals.

### 3. POS CSV Ingestion (onObjectFinalized Storage Trigger)
- Trigger strictly when a file is uploaded to pos_uploads/{theater_id}/history.csv.
- Support flexible column mapping for common indie ticketing systems (Veezi, Agile Ticketing, Square) expecting: film_title, screening_date, tickets_sold, auditorium_capacity, and optional event_type.
- Match film titles to films documents (via TMDb ID or normalized title), calculate relative ticket over-indexing by genre and MPAA rating compared to the venue's average attendance, save multipliers to theaters/{theater_id}.affinity_weights, set pos_calibrated: true, and immediately invoke recalculateRecommendations(theater_id).

## Coding Standards & Guardrails
- Prevent Infinite Trigger Loops: In onDocumentWritten triggers on theaters/{theater_id}, compare event.data?.before.data() and event.data?.after.data() and exit early if only updated_at changed.
- Batching: Use db.batch() (max 500 ops per batch) when seeding theaters, syncing films, or saving occupancy snapshots.
- Secrets Management: Access external API keys via Firebase Secret Manager (defineSecret('TMDB_API_KEY') and defineSecret('CENSUS_API_KEY')), never hardcode keys or use legacy functions.config().
- Error Handling: Wrap external API calls and CSV row parsing in try/catch blocks using firebase-functions/logger so one malformed row never crashes an entire upload.
- Explainability: Every ScoredFilm must populate match_reasons with specific, actionable context (e.g., ["88% Friday occupancy at demographic twin Rialto Elmwood", "Strong $14.2k specialty PTA"]).
