import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";

import {
  homesApartmentDetail,
  homesAreaCatalog,
  homesListingLocation,
  homesMapsConfig,
  homesNearbyAmenities,
  homesRouteEstimate,
  homesSearchLocation,
} from "./api";
import type {
  HomesApartmentCoreProjection,
  HomesAreaCatalogEntry,
  HomesListingLocationOwnerProjection,
  HomesMapsConfig,
  HomesNearbyAmenitiesResult,
  HomesRouteDistanceEstimate,
  HomesSearchLocationProjection,
  HomesTravelMode,
} from "./types";

export type Loadable<T> = {
  data: T | undefined;
  error: Error | null;
  loading: boolean;
  /** Whether this call brought a new answer. */
  refresh: () => Promise<boolean>;
};

/**
 * A small load helper. The loaded value lives in state, not only in a module
 * cache, so the React Compiler never memoizes a stale read. Until it is
 * `ready` it asks for nothing and stays in its loading state.
 */
function useLoadable<T>(load: () => Promise<T>, deps: unknown[], ready = true): Loadable<T> {
  const key = JSON.stringify(deps);
  const loader = useRef(load);
  loader.current = load;
  const sequence = useRef(0);
  const [state, setState] = useState<{ key: string; data?: T; error: Error | null; loading: boolean }>({ key, error: null, loading: true });
  const refresh = useCallback(async () => {
    if (!ready) return false;
    const request = ++sequence.current;
    setState((previous) => ({ key, data: previous.key === key ? previous.data : undefined, error: null, loading: true }));
    try {
      const data = await loader.current();
      if (request !== sequence.current) return false;
      setState({ key, data, error: null, loading: false });
      return true;
    } catch (cause) {
      if (request === sequence.current) setState((previous) => ({ ...previous, error: cause instanceof Error ? cause : new Error("Could not load this record."), loading: false }));
      return false;
    }
  }, [key, ready]);
  useFocusEffect(useCallback(() => {
    void refresh();
    return () => { sequence.current += 1; };
  }, [refresh]));
  return state.key === key ? { ...state, data: state.data, refresh } : { data: undefined, error: null, loading: true, refresh };
}

export function useHomesMapsConfig(): Loadable<HomesMapsConfig> {
  return useLoadable(() => homesMapsConfig(), []);
}

export function useHomesAreaCatalog(): Loadable<{ areas: HomesAreaCatalogEntry[]; notice: string }> {
  return useLoadable(() => homesAreaCatalog(), []);
}

export function useHomesSearchLocation(subscriptionId: string | undefined): Loadable<HomesSearchLocationProjection> {
  return useLoadable(async () => {
    if (!subscriptionId) throw new Error("A search is needed before its location can be shown.");
    const { location } = await homesSearchLocation(subscriptionId);
    return location;
  }, [subscriptionId]);
}

export function useHomesListingLocation(listingId: string | undefined): Loadable<HomesListingLocationOwnerProjection> {
  return useLoadable(async () => {
    if (!listingId) throw new Error("A listing is needed before its location can be shown.");
    const { location } = await homesListingLocation(listingId);
    return location;
  }, [listingId]);
}

/** Longer than the server can wait for its map services, so only a dead connection reaches it. */
const TRAVEL_TIMEOUT_MS = 40_000;

async function beforeTravelTimeout<T>(load: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TRAVEL_TIMEOUT_MS);
  try { return await load(controller.signal); } finally { clearTimeout(timer); }
}

export type HomesRoutesByMode = Record<HomesTravelMode, HomesRouteDistanceEstimate>;

/**
 * The apartment first, then its routes and nearby places, each on its own.
 * The travel parts wait for the apartment, so nothing is asked of a map
 * service for a home this person may not see.
 */
export function useHomesApartmentDetail(matchId: string | undefined): Loadable<HomesApartmentCoreProjection> & {
  routes: Loadable<HomesRoutesByMode>;
  places: Loadable<HomesNearbyAmenitiesResult>;
} {
  const detail = useLoadable(async () => {
    if (!matchId) throw new Error("A match is needed before its apartment can be shown.");
    const { apartment } = await homesApartmentDetail(matchId);
    return apartment;
  }, [matchId]);
  const includedRoutes = detail.data?.distanceComparison?.routesByMode;
  const includedPlaces = detail.data?.nearbyAmenities;
  const routes = useLoadable(async () => {
    const { routesByMode } = await beforeTravelTimeout((signal) => homesRouteEstimate(matchId!, undefined, signal));
    if (!routesByMode) throw new Error("The routes could not be read.");
    return routesByMode;
  }, ["routes", matchId], !!detail.data && !includedRoutes);
  const places = useLoadable(async () => {
    const { amenities } = await beforeTravelTimeout((signal) => homesNearbyAmenities(matchId!, undefined, signal));
    return amenities;
  }, ["places", matchId], !!detail.data && !includedPlaces);
  return {
    ...detail,
    // Fresh when the page and its routes are. The places say so themselves.
    refresh: async () => {
      const [page, route] = await Promise.all([detail.refresh(), routes.refresh(), places.refresh()]);
      return page && (!!includedRoutes || route);
    },
    routes: includedRoutes ? { ...detail, data: includedRoutes } : routes,
    places: includedPlaces ? { ...detail, data: includedPlaces } : places,
  };
}
