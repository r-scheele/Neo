import { View } from "react-native";

import { cn } from "@/lib/cn";

export function PageDots({
  count,
  index,
  variant = "light",
}: {
  count: number;
  index: number;
  /** Dark pages use the translucent white inactive dot. */
  variant?: "light" | "dark";
}) {
  return (
    <View
      className="flex-row items-center gap-2"
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={`Page ${index + 1} of ${count}`}
    >
      {Array.from({ length: count }, (_, i) => (
        <View
          key={i}
          className={cn(
            "h-2 rounded-full",
            i === index ? "w-6 bg-lavender" : cn("w-2", variant === "dark" ? "bg-scrim-border" : "bg-border"),
          )}
        />
      ))}
    </View>
  );
}
