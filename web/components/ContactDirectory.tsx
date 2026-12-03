"use client";

import { useMemo, useState } from "react";
import { ROLE_LABELS, type DashboardContact } from "@/lib/dashboard";

function personaSummary(persona: Record<string, unknown> | null): string | null {
  if (!persona || typeof persona !== "object") return null;
  const parts = Object.entries(persona)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  return parts.length ? parts.join(" • ") : null;
}

/** Read-only contact directory tab (no broadcast — out of MVP scope). */
export default function ContactDirectory({
  contacts,
  fontSize = 13,
}: {
  contacts: DashboardContact[];
  fontSize?: number;
}) {
  const [query, setQuery] = useState("");
  const subSize = Math.max(10, fontSize - 1);
  const metaSize = Math.max(10, fontSize - 2);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return contacts;
    return contacts.filter((c) =>
      [c.display_name, c.phone, c.first_ref_tag]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(q)),
    );
  }, [contacts, query]);

  return (
    <section className="flex-1 overflow-y-auto p-4 sm:p-6 bg-slate-50">
      <div className="max-w-6xl mx-auto space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div>
            <h2 className="text-lg font-bold text-slate-900">Contact Directory</h2>
            <p className="text-xs text-slate-500">
              Contacts synced from your connected WhatsApp conversations.
            </p>
          </div>
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by name, phone, or ref…"
            className="bg-white border border-slate-200 rounded-lg px-3 py-1.5 text-xs w-64 focus:outline-none focus:ring-1 focus:ring-emerald-500"
          />
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
          <table className="w-full text-left" style={{ fontSize: `${fontSize}px` }}>
            <thead
              style={{ fontSize: `${metaSize}px` }}
              className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold uppercase tracking-wider"
            >
              <tr>
                <th className="p-3.5">Contact</th>
                <th className="p-3.5">Role</th>
                <th className="p-3.5">Ref</th>
                <th className="p-3.5 hidden md:table-cell">Notes</th>
                <th className="p-3.5">Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700">
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={5} className="p-6 text-center text-slate-500">
                    {contacts.length === 0 ? "No contacts yet." : "No matches."}
                  </td>
                </tr>
              )}
              {filtered.map((c) => (
                <tr key={c.id} className="hover:bg-slate-50/80 transition">
                  <td className="p-3.5">
                    <span className="font-bold text-slate-900 block">
                      {c.display_name ?? "Unknown"}
                    </span>
                    <span style={{ fontSize: `${subSize}px` }} className="text-slate-500 font-mono">
                      {c.phone}
                    </span>
                  </td>
                  <td className="p-3.5">
                    {c.sender_role && (
                      <span
                        style={{ fontSize: `${subSize}px` }}
                        className="bg-blue-50 text-blue-700 font-semibold px-2 py-0.5 rounded-full border border-blue-200"
                      >
                        {ROLE_LABELS[c.sender_role] ?? c.sender_role}
                      </span>
                    )}
                  </td>
                  <td className="p-3.5 font-mono text-slate-600">{c.first_ref_tag ?? "—"}</td>
                  <td className="p-3.5 hidden md:table-cell text-slate-600">
                    {personaSummary(c.persona) ?? "—"}
                  </td>
                  <td className="p-3.5 text-slate-500">
                    {new Date(c.created_at).toLocaleDateString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}