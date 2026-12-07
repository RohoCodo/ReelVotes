export type CampaignStatus = "ACTIVE" | "GREENLIT" | "EXPIRED";

export interface UserModel {
  id: string;
  email: string;
  phone?: string | null;
  referralCode: string;
  createdAt: string;
}

export interface CampaignModel {
  id: string;
  slug: string;
  title: string;
  hostId: string;
  theaterName: string;
  status: CampaignStatus;
  createdAt: string;
}

export interface MovieOptionModel {
  id: string;
  campaignId: string;
  title: string;
  posterUrl: string | null;
}

export interface VoteModel {
  id: string;
  campaignId: string;
  optionId: string;
  voterId: string;
  referredByCode?: string | null;
  createdAt: string;
}
