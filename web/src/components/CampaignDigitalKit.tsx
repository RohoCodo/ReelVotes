import { useMemo } from "react";

type Props = {
  campaignTitle: string;
  campaignSlug: string;
  referralCode: string;
};

function buildCampaignLink(campaignSlug: string, referralCode: string): string {
  const slug = String(campaignSlug || "").trim();
  const ref = String(referralCode || "").trim();
  const url = `https://reelvotes.com/b/${encodeURIComponent(slug)}`;
  return ref ? `${url}?ref=${encodeURIComponent(ref)}` : url;
}

async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    alert("Copied to clipboard!");
  } catch {
    alert(value);
  }
}

export default function CampaignDigitalKit({ campaignTitle, campaignSlug, referralCode }: Props) {
  const shareLink = useMemo(() => buildCampaignLink(campaignSlug, referralCode), [campaignSlug, referralCode]);

  const casualCopy = `Hey! Vote in our movie battle: ${campaignTitle}. ${shareLink}`;
  const competitiveCopy = `🔥 Movie battle is live: ${campaignTitle}. Pick your side and vote now: ${shareLink}`;

  const storyImageUrl = `https://api.qrserver.com/v1/create-qr-code/?size=1080x1920&data=${encodeURIComponent(shareLink)}`;
  const printFlyerUrl = `https://api.qrserver.com/v1/create-qr-code/?size=1200x1600&data=${encodeURIComponent(shareLink)}`;

  return (
    <div className="rounded-2xl border border-line bg-paper p-4">
      <p className="text-xs font-semibold uppercase tracking-wide text-marquee">Campaign Digital Kit</p>
      <p className="mt-2 text-sm text-ink-soft">Everything you need to share your campaign quickly.</p>

      <div className="mt-4 grid gap-2 sm:grid-cols-2">
        <button
          type="button"
          onClick={() => void copyText(casualCopy)}
          className="rounded-full border border-line px-3 py-2 text-sm font-semibold text-ink-soft hover:border-marquee hover:text-marquee"
        >
          Copy Casual SMS
        </button>
        <button
          type="button"
          onClick={() => void copyText(competitiveCopy)}
          className="rounded-full border border-line px-3 py-2 text-sm font-semibold text-ink-soft hover:border-marquee hover:text-marquee"
        >
          Copy Competitive SMS
        </button>
      </div>

      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <a
          href={storyImageUrl}
          download={`reelvotes-story-${campaignSlug || "campaign"}.png`}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center justify-center rounded-full bg-marquee px-3 py-2 text-sm font-semibold text-white hover:bg-marquee/90"
        >
          Download 9:16 Story QR
        </a>
        <a
          href={printFlyerUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center justify-center rounded-full border border-line px-3 py-2 text-sm font-semibold text-ink-soft hover:border-marquee hover:text-marquee"
        >
          Open Printable Flyer QR
        </a>
      </div>
    </div>
  );
}
