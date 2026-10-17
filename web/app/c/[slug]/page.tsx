import { notFound } from "next/navigation";
import type { Metadata } from "next";
import {
  isSupabaseConfigured,
  supabaseAnonClient,
  MISSING_ENV_MESSAGE,
  type ProfileRow,
} from "@/lib/dashboard";
import BusinessCard from "@/components/BusinessCard";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Tap-to-Chat — Digital Business Card",
};

interface PageProps {
  params: Promise<{ slug: string }>;
}

export default async function CardPage({ params }: PageProps) {
  const { slug } = await params;

  if (!isSupabaseConfigured()) {
    return (
      <main className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-amber-200 rounded-2xl p-6 shadow-sm">
          <h1 className="font-bold text-slate-900 mb-2">Card not configured</h1>
          <p className="text-sm text-slate-600 leading-relaxed">{MISSING_ENV_MESSAGE}</p>
        </div>
      </main>
    );
  }

  const supabase = supabaseAnonClient();
  const { data, error } = await supabase
    .from("profiles")
    .select("slug, full_name, cea_license, agency, whatsapp_phone, listings_json")
    .eq("slug", slug)
    .maybeSingle();

  if (error) {
    console.error("[card] profiles lookup failed:", error.message);
    return (
      <main className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-rose-200 rounded-2xl p-6 shadow-sm">
          <h1 className="font-bold text-slate-900 mb-2">Something went wrong</h1>
          <p className="text-sm text-slate-600">
            Could not load this card. Please try again later.
          </p>
        </div>
      </main>
    );
  }

  if (!data) {
    notFound();
  }

  const profile = data as ProfileRow;
  return <BusinessCard profile={profile} />;
}