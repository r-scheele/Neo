/**
 * The Neo Homes mobile interest and introductions lane.
 *
 * Feature 27 confirm interest, feature 28 interested people, feature 29
 * connection approval, feature 30 withdraw interest, feature 31 my
 * connections and feature 32 request status.
 *
 * The shared foundation owns the HTTP entry point and the session middleware.
 * This module exports the handler, the service functions and the typed cards,
 * so the foundation can register the lane without changing anything else.
 */

export * from "./types";
export * from "./projections";
export * from "./service";
export * from "./cards";
export * from "./routes";
