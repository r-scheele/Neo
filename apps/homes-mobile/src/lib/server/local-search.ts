import { allStays, searchCard } from "./local-db";
import type { SearchIntent } from "@/lib/search/intent";
import type { SortOption } from "@/lib/search/query";

export function localPlaces() {
  return [...new Set(allStays().flatMap((stay) => [stay.city, stay.region, stay.country, stay.neighborhood].filter(Boolean).map((value) => value!.toLowerCase())))];
}

function matches(stay: ReturnType<typeof allStays>[number], intent: SearchIntent) {
  const place = [stay.city, stay.region, stay.country, stay.neighborhood].filter(Boolean).map((value) => value!.toLowerCase());
  if (intent.place && !intent.place.values.some((value) => place.includes(value.toLowerCase()))) return false;
  if (intent.maxPrice && stay.pricePerNight > intent.maxPrice) return false;
  if (intent.minPrice && stay.pricePerNight < intent.minPrice) return false;
  if (intent.guests && (stay.maxGuests ?? 0) < intent.guests) return false;
  if (intent.bedrooms && stay.bedrooms < intent.bedrooms) return false;
  if (intent.pets === "wanted" && !stay.houseRules.petsAllowed) return false;
  if (intent.pets === "avoided" && stay.houseRules.petsAllowed) return false;
  if (intent.types.required.length && !intent.types.required.includes(stay.type)) return false;
  if (intent.types.avoided.includes(stay.type)) return false;
  if (intent.amenities.required.some((value) => !stay.amenities?.includes(value))) return false;
  if (intent.amenities.avoided.some((value) => stay.amenities?.includes(value))) return false;
  return true;
}

function score(stay: ReturnType<typeof allStays>[number], intent: SearchIntent) {
  const terms = intent.text.toLowerCase().split(/[^a-z]+/).filter((term) => term.length > 3);
  const haystack = [stay.title, stay.city, stay.neighborhood, ...stay.facts, ...stay.vibes].join(" ").toLowerCase();
  const textScore = terms.filter((term) => haystack.includes(term)).length;
  const vibeScore = intent.vibes.preferred.reduce((sum, item) => sum + (stay.vibes.includes(item.value) ? item.weight * 3 : 0), 0);
  const amenityScore = intent.amenities.preferred.reduce((sum, item) => sum + (stay.amenities?.includes(item.value) ? item.weight * 2 : 0), 0);
  const typeScore = intent.types.preferred.reduce((sum, item) => sum + (stay.type === item.value ? item.weight * 2 : 0), 0);
  const avoidedVibes = intent.vibes.avoided.filter((value) => stay.vibes.includes(value)).length * 3;
  const petsScore = stay.houseRules.petsAllowed ? (intent.petsWeight ?? 0) * 2 : 0;
  return textScore + vibeScore + amenityScore + typeScore + petsScore - avoidedVibes + stay.rating / 10;
}

export function searchLocal(intent: SearchIntent, sort: SortOption) {
  const ranked = allStays().filter((stay) => matches(stay, intent));
  ranked.sort((a, b) => {
    if (sort === "priceAsc") return a.pricePerNight - b.pricePerNight;
    if (sort === "priceDesc") return b.pricePerNight - a.pricePerNight;
    if (sort === "rating") return b.rating - a.rating;
    return score(b, intent) - score(a, intent);
  });
  return { total: ranked.length, stays: ranked.map(searchCard) };
}
