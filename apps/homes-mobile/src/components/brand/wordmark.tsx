import { Image as RNImage } from "expo-image";
import { styled } from "nativewind";

const Image = styled(RNImage, { className: "style" });
const sizes = { lg: "size-12", header: "size-7", md: "size-7" } as const;

// The full logo has white lettering, so light headers use the existing mark alone.
export function Wordmark({ size = "lg" }: { size?: keyof typeof sizes }) {
  return (
    <Image
      source={require("@/assets/brand/neo-mark-trim.png")}
      contentFit="contain"
      accessible
      accessibilityRole="header"
      accessibilityLabel="Neo"
      className={sizes[size]}
    />
  );
}
