// The decision a perfect router would take for each typed message, so orchestration can be judged without a model.
import type { Decision } from "./router";
import { steps, variants } from "./journey";

const home: Decision = { name: "find_home", args: { area: "Karsana", bedrooms: 1, max_yearly_rent_naira: 3_000_000, preference: "estate" } };
const byStep: Record<number, Decision> = {
  1: home,
  2: { name: "find_item", args: { item: "running shoes", max_price_naira: 40_000 } },
  3: { name: "create_reminder", args: { what: "call Mum", when: "in 2 hours" } },
  4: { name: "show_home_search", args: {} },
  5: { name: "alert_for_home_search", args: {} },
  6: { name: "change_home_budget", args: { max_yearly_rent_naira: 2_500_000 } },
  7: { name: "cancel_item_request", args: {} },
  8: { name: "list_reminders", args: {} },
  10: { name: "show_home_search", args: {} },
};

export function scripted(message: string): Decision {
  for (let variant = 0; variant < variants; variant++) for (const step of steps(variant)) {
    const index = step.say.indexOf(message);
    if (index === 0) return byStep[step.n]!;
    if (index > 0) return { name: "item_details", args: { condition: "new", area: "anywhere" } };
  }
  throw new Error("No scripted decision for: " + message);
}
