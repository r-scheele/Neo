import type { ImageSource } from "expo-image";

// Onboarding content for Neo. The logo and licensed illustrative photo are
// kept inside the app so onboarding never depends on a stock photo host.
export type Slide = {
  id: string;
  title: string;
  body: string;
  /** The picture behind the slide. */
  image: ImageSource;
  imageLabel?: string;
  /** Photo slides fill the frame; brand slides put the lockup on the ink. */
  surface: "photo" | "brand";
};

const PHOTO = require("@/assets/brand/apartment-interior.jpg");
const LIVING_ROOM = require("@/assets/brand/onboarding-living-room.jpg");
const LIVING_ROOM_2 = require("@/assets/brand/onboarding-living-room-2.jpg");

export const slides: Slide[] = [
  {
    id: "private",
    title: "Find your next\napartment.",
    body: "Discover apartments that fit your needs, with your details kept private.",
    image: PHOTO,
    imageLabel: "Illustrative apartment interior",
    surface: "photo",
  },
  {
    id: "default",
    title: "Your search,\nin your words.",
    body: "Share your budget, area and apartment needs to find relevant homes.",
    image: LIVING_ROOM,
    imageLabel: "Illustrative apartment interior",
    surface: "brand",
  },
  {
    id: "answers",
    title: "Connect on\nyour terms.",
    body: "Show interest in a home. Contact details are shared only after both people agree.",
    image: LIVING_ROOM_2,
    imageLabel: "Illustrative apartment interior",
    surface: "brand",
  },
];
