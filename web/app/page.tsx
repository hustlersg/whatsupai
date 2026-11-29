import Link from "next/link";

export default function Home() {
  return (
    <main className="mx-auto max-w-xl p-8">
      <h1 className="text-2xl font-bold">Tap-to-Chat Triage CRM</h1>
      <ul className="mt-4 space-y-2 text-sm text-slate-700">
        <li>
          <Link href="/dashboard" className="text-emerald-700 underline hover:text-emerald-900">
            /dashboard
          </Link>{" "}
          — triage Kanban board (set <code className="font-mono">TRIAGE_MOCK=true</code> for the
          no-services demo mode).
        </li>
        <li>
          <code className="font-mono">/c/[slug]</code> — agent digital card.
        </li>
      </ul>
      <p className="mt-4 text-xs text-slate-500">
        API docs and setup: see <code className="font-mono">web/.env.example</code> and the project
        README.
      </p>
    </main>
  );
}