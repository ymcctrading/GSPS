import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { RaisedStopSettings } from "@/components/settings/raised-stop-settings";

export default function RaisedStopPage() {
  return (
    <div className="flex min-w-0 flex-col gap-4 sm:gap-6">
      <div>
        <Link href="/settings" className="inline-flex items-center gap-1 text-sm text-muted hover:text-foreground">
          <ArrowLeft className="h-3.5 w-3.5" /> Settings
        </Link>
        <h1 className="mt-1 text-xl font-semibold sm:text-2xl">Raised stop</h1>
        <p className="text-sm text-muted">
          Once a paper trade is far enough ahead, move its stop up behind the price so part of the gain is kept if the
          price falls back. Pick two numbers, see what they would have done on your own past trades, then decide.
        </p>
      </div>

      <RaisedStopSettings />
    </div>
  );
}
