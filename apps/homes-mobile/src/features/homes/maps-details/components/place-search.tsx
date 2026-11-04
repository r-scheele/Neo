import { useState } from "react";
import { Pressable, View } from "react-native";

import { Alert, Button, Text, TextField } from "@/components/ui";

import { HomesMapsApiError, homesFindPublicPlaces } from "../api";
import type { HomesMapCoordinate } from "../tile-math";

export function HomesPlaceSearch({ initialQuery, onSelect }: { initialQuery: string; onSelect: (coordinate: HomesMapCoordinate) => void }) {
  const [query, setQuery] = useState(initialQuery);
  const [places, setPlaces] = useState<{ label: string; coordinate: HomesMapCoordinate }[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const search = async () => {
    setLoading(true);
    setError(null);
    setPlaces([]);
    try {
      const result = await homesFindPublicPlaces(query);
      setPlaces(result.places);
      if (!result.places.length) setError("No public place found. Try the area and city, or a nearby landmark.");
    } catch (caught) {
      setError(caught instanceof HomesMapsApiError ? caught.message : "The place search could not finish. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <View className="gap-3">
      <TextField label="Area or public landmark" value={query} onChangeText={(value) => { setQuery(value); setError(null); setPlaces([]); }} editable={!loading} returnKeyType="search" onSubmitEditing={() => void search()} />
      <Text variant="footnote" tone="muted">Find the area first, then tap your exact position on the map. Do not enter a private street address here.</Text>
      <Button title="Find on map" loading={loading} disabled={!query.trim()} onPress={() => void search()} />
      {!!error && <Alert tone="danger" message={error} />}
      {places.map((place) => (
        <Pressable key={`${place.coordinate.latitude},${place.coordinate.longitude}`} accessibilityRole="button" accessibilityLabel={`Show ${place.label} on map`} onPress={() => onSelect(place.coordinate)} className="rounded-2xl border border-border bg-surface px-4 py-3">
          <Text variant="label">{place.label}</Text>
        </Pressable>
      ))}
    </View>
  );
}
