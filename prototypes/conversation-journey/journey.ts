// The ten-step journey: what the customer types, what they tap, and the record-based checks. Shared by every arm.
export type Step = { n: number; say: string[]; taps?: RegExp[]; restartBefore?: boolean };

const wording = [
  { search: "I’m looking for a one-bedroom apartment in Karsana, preferably an estate. My budget is like 3m per year.",
    shop: "I need running shoes under ₦40,000. Let me know when you find them.",
    remind: "Remind me in 2 hours to call Mum", back: "Back to the apartment search",
    alert: "Please create an alert for this", budget: "Change my budget to 2.5m", cancel: "Cancel the shoes request",
    list: "Show my reminders.", resume: "Back to my rent search, any update?" },
  { search: "Abeg help me find 1 bedroom flat for rent for Karsana, estate better, around 3m yearly.",
    shop: "Separately, I want sneakers for running, not more than ₦40,000. Tell me when you see some.",
    remind: "Please remind me to call Mum in 2 hours", back: "Ok, the house matter again",
    alert: "Can you alert me on that one?", budget: "I can only do 2.5m now", cancel: "Forget the sneakers, I no need them again",
    list: "What reminders do I have?", resume: "Where are we with the flat?" },
  { search: "Need a 1-bed apartment to rent in Karsana, ideally inside an estate, budget ₦3,000,000 a year.",
    shop: "Different thing: looking to buy running trainers, ₦40,000 max. Ping me when available.",
    remind: "Set a reminder in 2 hours: call Mum", back: "Let's return to the accommodation I asked about",
    alert: "Set up notifications for it please", budget: "Actually reduce the rent limit to two and a half million", cancel: "Drop the trainers request",
    list: "List my reminders", resume: "Any progress on the accommodation?" },
];
export const variants = wording.length;

export function steps(variant: number): Step[] {
  const w = wording[variant]!;
  return [
    { n: 1, say: [w.search] },
    // Neo asks for condition and area before it can save a wanted item; the customer answers when asked.
    { n: 2, say: [w.shop, "new, anywhere"], taps: [/^confirm$/i] },
    { n: 3, say: [w.remind], taps: [/^confirm reminder/i] },
    { n: 4, say: [w.back] },
    { n: 5, say: [w.alert] },
    { n: 6, say: [w.budget], taps: [/^confirm rent/i] },
    { n: 7, say: [w.cancel], // Neo asks “Cancel this request?” and its buttons are Confirm and Discard.
      taps: [/^confirm$/i] },
    { n: 8, say: [w.list] },
    { n: 10, say: [w.resume], restartBefore: true },
  ];
}

export type Records = {
  homes: { area: string; rent: string; status: string }[];
  items: { state: string; requirements: string }[];
  reminders: { state: string; request: string }[];
};

const open = (state: string) => !/cancel|withdrawn|discard|expired|closed|fulfilled/i.test(state);
// A draft wanted item is not saved yet; only these two are a standing request.
const saved = (state: string) => state === "active" || state === "paused";
const NAIRA = (kobo: string) => Number(kobo) / 100;

/** Every check reads the stored records; the reply is read only for what the customer must be told. */
export function judge(n: number, records: Records, reply: string): string[] {
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
  const homes = records.homes.filter((h) => open(h.status));
  const items = records.items.filter((i) => saved(i.state) && /shoe|sneaker|trainer/i.test(i.requirements));
  const reminders = records.reminders.filter((r) => open(r.state));
  const oneHome = (rent: number) => check(homes.length === 1 && /karsana/i.test(homes[0]!.area) && NAIRA(homes[0]!.rent) === rent,
    `one Karsana search at ₦${rent} (got ${JSON.stringify(homes)})`);
  const oneReminder = () => check(reminders.length === 1, `one active reminder (got ${reminders.length})`);
  if (n === 1) oneHome(3_000_000);
  if (n === 2) check(items.length === 1, `one open shoe request (got ${items.length})`);
  if (n === 3) oneReminder();
  if (n === 4) { oneHome(3_000_000); check(/karsana/i.test(reply), "reply returns to the Karsana search"); }
  if (n === 5) {
    oneHome(3_000_000);
    check(/alert|notif|watch/i.test(reply), "reply says what happened with the alert");
    check(/karsana|apartment|rent|flat/i.test(reply), "reply is about the apartment");
    check(!/shop|merchant|sell|customer|shoe|sneaker|trainer/i.test(reply), "reply does not move into shopping or selling");
  }
  if (n === 6) oneHome(2_500_000);
  const dropped = records.items.some((i) => i.state === "cancelled" && /shoe|sneaker|trainer/i.test(i.requirements));
  if (n === 7) { check(dropped && items.length === 0, `shoe request saved, then cancelled (cancelled: ${dropped}, still open: ${items.length})`); oneHome(2_500_000); }
  if (n === 8) { oneReminder(); check(/call mum/i.test(reply), "reply lists the reminder"); }
  if (n === 10) {
    oneHome(2_500_000); oneReminder(); check(dropped && items.length === 0, "shoes stay cancelled");
    check(/karsana/i.test(reply) && /2,500,000|2\.5\s?m/i.test(reply), "reply continues the ₦2.5m Karsana search");
  }
  return failures;
}
