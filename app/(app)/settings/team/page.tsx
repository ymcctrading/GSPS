import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { TeamsPanel } from "@/components/settings/teams-panel";

export default function TeamsPage() {
  return (
    <div className="flex min-w-0 flex-col gap-4 sm:gap-6">
      <div>
        <Link href="/settings" className="inline-flex items-center gap-1 text-sm text-muted hover:text-foreground">
          <ArrowLeft className="h-3.5 w-3.5" /> Settings
        </Link>
        <h1 className="mt-1 text-xl font-semibold sm:text-2xl">Teams</h1>
        <p className="text-sm text-muted">
          Study together: a shared watchlist and shared trade plans. Each person trades only their own account; a team
          never places an order for anyone.
        </p>
      </div>
      <TeamsPanel />
    </div>
  );
}
