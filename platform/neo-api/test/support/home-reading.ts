import { offlineHomeReading } from "../../../../whatsapp/neo-commerce/src/offline-home-reading";

/** What the planner would hand to `propertyWatch` for this message. Commands and bare answers have no reading. `open`: a home is open. */
export function homeReading(text: string, open = false) {
  const reading = offlineHomeReading(text, open ? [{ id: "saved_home", kind: "home_search", label: "a saved search" }] : []);
  if (reading?.purpose === "stop_home") return { homeStop: { item: reading.openItem } };
  if (reading?.purpose !== "start_home" && reading?.purpose !== "change_home") return {};
  const { location: area, size: kind, maximumPriceNaira, otherWishes: others, saveHome: save } = reading.extractedEntities ?? {};
  return { homeChange: { ...(reading.purpose === "start_home" ? { starts: true as const } : { item: reading.openItem }), area, kind, others, save, rent: maximumPriceNaira && maximumPriceNaira * 100 } };
}
