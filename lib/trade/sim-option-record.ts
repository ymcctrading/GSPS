/**
 * The trader's option record as plain text, for the owner's daily email and the
 * portfolio card: what was bought and sold, why entries were held, and the
 * contracts still open. Pure.
 */

export interface OptionLogLine {
  day: string;
  kind: "bought" | "sold" | "held";
  symbol: string;
  note: string;
  at: string;
}

export interface OpenOptionLine {
  symbol: string;
  underlying: string;
  entry_premium: number;
  held_reason: string | null;
  same_day: boolean;
}

const KIND_WORD: Record<OptionLogLine["kind"], string> = { bought: "Bought", sold: "Sold", held: "Held" };

export function optionRecordText(day: string, lines: readonly OptionLogLine[], open: readonly OpenOptionLine[]): string {
  const today = lines.filter((l) => l.day === day);
  const out: string[] = [`Options the trader ran on its own, ${day}`];
  const trades = today.filter((l) => l.kind !== "held");
  out.push(trades.length === 0 ? "No option was bought or sold today." : trades.map((l) => `- ${KIND_WORD[l.kind]} ${l.symbol}: ${l.note}`).join("\n"));
  const held = today.filter((l) => l.kind === "held");
  if (held.length > 0) out.push("Why nothing more was bought, or what was held:\n" + held.map((l) => `- ${l.symbol}: ${l.note}`).join("\n"));
  if (open.length > 0) {
    out.push("Still open:\n" + open.map((o) => `- ${o.symbol} (${o.underlying}${o.same_day ? ", same-day" : ""}), paid $${o.entry_premium.toFixed(2)} a share. ${o.held_reason ?? ""}`.trim()).join("\n"));
  }
  return out.join("\n\n");
}
