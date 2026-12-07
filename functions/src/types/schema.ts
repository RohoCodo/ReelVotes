import { Timestamp } from "firebase-admin/firestore";

export interface Theater {
  theater_id: string;
  name: string;
  city: string;
  state: string;
  zip_code: string;
  lat: number;
  lng: number;
  is_peer_benchmark: boolean;
  archetype: "suburban_prestige" | "urban_repertory" | "hybrid";
  pos_calibrated: boolean;
  affinity_weights?: {
    genres: Record<string, number>;
    ratings: Record<string, number>;
    event_boost: number;
  };
  updated_at: Timestamp;
}

export interface TheaterDemographics {
  theater_id: string;
  radius_miles: number;
  median_age: number;
  median_household_income: number;
  bachelors_degree_pct: number;
  family_household_pct: number;
  top_5_peer_ids: string[];
}

export interface Film {
  tmdb_id: string;
  title: string;
  release_date: string;
  release_year: number;
  genres: string[];
  mpaa_rating: string;
  runtime_minutes: number;
  popularity_score: number;
  specialty_pta?: number;
  is_repertory: boolean;
  anniversary_milestone?: number;
}

export interface PeerOccupancy {
  theater_id: string;
  tmdb_id: string;
  date: string;
  sold_seats: number;
  total_seats: number;
  occupancy_rate: number;
}

export interface ScoredFilm {
  tmdb_id: string;
  title: string;
  score: number;
  match_reasons: string[];
}

export interface VenueRecommendations {
  theater_id: string;
  mode: "cold_start" | "calibrated";
  first_run_picks: ScoredFilm[];
  repertory_picks: ScoredFilm[];
  generated_at: Timestamp;
}
