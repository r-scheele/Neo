import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";

import {
  homesApartmentDetail,
  homesAreaCatalog,
  homesListingLocation,
  homesMapsConfig,
  homesSearchLocation,
} from "./api";
import type {
  HomesApartmentDetailProjection,
  HomesAreaCatalogEntry,
  HomesListingLocationOwnerProjection,
  HomesMapsConfig,
  HomesSearchLocationProjection,
} from "./types";

type Loadable<T> = {
  data: T | undefined;
  error: Error | null;
  loading: boolean;
  refresh: () => Promise<void>;
};

/**
 * A small load helper. The loaded value lives in state, not only in a module
 * cache, so the React Compiler never memoizes a stale read.
 */
function useLoadable<T>(load: () => Promise<T>, deps: unknown[]): Loadable<T> {
  const key = JSON.stringify(deps);
  const loader = useRef(load);
  loader.current = load;
  const sequence = useRef(0);
  const [state, setState] = useState<{ key: string; data?: T; error: Error | null; loading: boolean }>({ key, error: null, loading: true });
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    setState((previous) => ({ key, data: previous.key === key ? previous.data : undefined, error: null, loading: true }));
    try {
      const data = await loader.current();
      if (request === sequence.current) setState({ key, data, error: null, loading: false });
    } catch (cause) {
      if (request === sequence.current) setState((previous) => ({ ...previous, error: cause instanceof Error ? cause : new Error("Could not load this record."), loading: false }));
    }
  }, [key]);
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

export function useHomesApartmentDetail(matchId: string | undefined): Loadable<HomesApartmentDetailProjection> {
  return useLoadable(async () => {
    if (!matchId) throw new Error("A match is needed before its apartment can be shown.");
    const { apartment } = await homesApartmentDetail(matchId);
    return apartment;
  }, [matchId]);
}
