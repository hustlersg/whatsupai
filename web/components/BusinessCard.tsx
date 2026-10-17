"use client";

import { useMemo, useState } from "react";
import {
  defaultCardText,
  listingText,
  waMeLink,
  type ListingChip,
  type ProfileRow,
} from "@/lib/dashboard";

/**
 * Mobile-first digital business card. Chip selection rewrites the wa.me
 * prefilled text so the prospect never has to explain context.
 */
export default function BusinessCard({ profile }: { profile: ProfileRow }) {
  const listings = useMemo<ListingChip[]>(
    () => (Array.isArray(profile.listings_json) ? profile.listings_json : []),
    [profile.listings_json],
  );
  const [selected, setSelected] = useState<ListingChip | null>(null);

  const firstName = profile.full_name.split(" ")[0] || "there";
  const text = selected
    ? `Hi ${firstName}, I'm interested in ${listingText(selected)}.`
    : defaultCardText(profile.full_name);
  const waHref = waMeLink(profile.whatsapp_phone, text);

  return (
    <main className="min-h-screen bg-slate-100 flex items-center justify-center p-4">
      <div className="w-full max-w-sm bg-white rounded-3xl shadow-lg border border-slate-200 overflow-hidden">
        {/* Header band */}
        <div className="bg-gradient-to-tr from-emerald-600 to-teal-400 px-6 pt-8 pb-10 text-white">
          <div className="w-16 h-16 rounded-2xl bg-white/20 backdrop-blur flex items-center justify-center text-2xl font-bold mb-3">
            {profile.full_name.slice(0, 1).toUpperCase()}
          </div>
          <h1 className="text-xl font-bold tracking-tight">{profile.full_name}</h1>
          <p className="text-sm text-emerald-50 mt-0.5">
            {profile.agency || "Real Estate"}
            {profile.cea_license ? (
              <span className="block text-xs text-emerald-100 mt-0.5">
                CEA: {profile.cea_license}
              </span>
            ) : null}
          </p>
        </div>

        {/* Body */}
        <div className="px-6 py-5 -mt-6">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 space-y-4">
            <a
              href={waHref}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-3 bg-emerald-50 border border-emerald-200 rounded-xl p-3 hover:bg-emerald-100 transition"
            >
              <span className="w-9 h-9 rounded-lg bg-[#25D366] flex items-center justify-center text-white font-bold">
                WA
              </span>
              <span>
                <span className="block text-sm font-semibold text-slate-900">
                  Chat on WhatsApp
                </span>
                <span className="block text-xs text-slate-500 font-mono">
                  {profile.whatsapp_phone}
                </span>
              </span>
            </a>

            {listings.length > 0 && (
              <div>
                <p className="text-[11px] uppercase tracking-wider font-bold text-slate-500 mb-2">
                  Current Listings — tap one to add context
                </p>
                <div className="flex flex-wrap gap-2">
                  {listings.map((listing, i) => {
                    const label = listingText(listing);
                    const isActive = selected === listing;
                    return (
                      <button
                        key={i}
                        type="button"
                        onClick={() => setSelected(isActive ? null : listing)}
                        className={`text-xs px-3 py-1.5 rounded-full border font-medium transition ${
                          isActive
                            ? "bg-emerald-600 border-emerald-600 text-white"
                            : "bg-slate-50 border-slate-200 text-slate-700 hover:border-emerald-400"
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <a
              href={waHref}
              target="_blank"
              rel="noopener noreferrer"
              className="block w-full text-center bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm px-4 py-3 rounded-xl shadow-sm transition"
            >
              {selected ? "WhatsApp about this listing" : "WhatsApp me"}
            </a>

            <p className="text-[11px] text-slate-400 text-center">
              Opens WhatsApp with a prefilled message
              {selected?.ref_tag ? ` including Ref: #${String(selected.ref_tag).replace(/^#/, "")}` : ""}.
            </p>
          </div>
        </div>
      </div>
    </main>
  );
}