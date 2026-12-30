// Static seed list of screenings — ported from the old site's
// public/events-config.js. Merged with live data from the Firestore
// `events` collection at runtime; Firestore always wins on conflicting
// fields. This keeps the showtimes page resilient (and fast) even before
// a live Firestore read resolves.

export interface ConfiguredEvent {
  id: string;
  firestoreEventId: string;
  screeningLabel: string;
  screeningDateTime: string;
  voteStatus?: "live" | "ended" | "not-started";
  voteWindowLabel?: string;
  requireEmail?: boolean;
  showLiveVoteCounts?: boolean;
  allowedMovies?: string[];
  theaterName?: string;
  theaterCity?: string;
  partnered?: boolean;
}

export const REELVOTES_EVENTS: ConfiguredEvent[] = [
  {
    id: "2026-04-27",
    firestoreEventId: "newparkway1",
    screeningLabel: "4/27 @ 6:30pm",
    screeningDateTime: "2026-04-27T18:30:00",
    voteStatus: "ended",
    voteWindowLabel: "Voting ended",
    allowedMovies: ["The Matrix", "Kids"],
  },
  {
    id: "2026-05-26",
    firestoreEventId: "np-2026-05-26-1830",
    screeningLabel: "5/26 @ 6:30pm",
    screeningDateTime: "2026-05-26T18:30:00",
    voteStatus: "ended",
    voteWindowLabel: "Voting ended",
    allowedMovies: [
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
    ],
  },
  {
    id: "2026-06-01",
    firestoreEventId: "np-2026-06-01-1830",
    screeningLabel: "6/1 @ 6:30pm",
    screeningDateTime: "2026-06-01T18:30:00",
    voteStatus: "ended",
    requireEmail: true,
    showLiveVoteCounts: false,
    voteWindowLabel: "Voting ended",
    allowedMovies: [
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
    ],
  },
  {
    id: "2026-06-08",
    firestoreEventId: "np-2026-06-08-1830",
    screeningLabel: "6/8 @ 6:30pm",
    screeningDateTime: "2026-06-08T18:30:00",
    voteStatus: "ended",
    requireEmail: true,
    showLiveVoteCounts: false,
    voteWindowLabel: "Voting ended",
    allowedMovies: [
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
    ],
  },
  {
    id: "2026-06-15",
    firestoreEventId: "np-2026-06-15-1830",
    screeningLabel: "6/15 @ 9:00pm",
    screeningDateTime: "2026-06-15T21:00:00",
    voteStatus: "ended",
    requireEmail: true,
    showLiveVoteCounts: false,
    voteWindowLabel: "Voting ended",
    allowedMovies: [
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
    ],
  },
  {
    id: "2026-06-24",
    firestoreEventId: "np-2026-06-24-2100",
    screeningLabel: "6/24 @ 9:00pm",
    screeningDateTime: "2026-06-24T21:00:00",
    voteWindowLabel: "Voting now",
  },
  {
    id: "2026-06-29",
    firestoreEventId: "np-2026-06-29-2130",
    screeningLabel: "6/29 @ 9:30pm",
    screeningDateTime: "2026-06-29T21:30:00",
    voteWindowLabel: "Voting now",
  },
];
