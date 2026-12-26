import { styled } from "nativewind";
import { StyleSheet } from "react-native";
import RNSvg, { Path } from "react-native-svg";

// Lets the stroke come from a token class.
const StyledPath = styled(Path, {
  className: { target: false, nativeStyleMapping: { color: "stroke" } },
});

// Half of a 900 pt stripe, measured along each axis once it is turned 45 degrees.
const REACH = 318.2;

/**
 * The hatching behind a photo placeholder: `count` hairlines at 45 degrees,
 * `step` apart, centred on `center`. One shape, so a long list of placeholders
 * does not pay for a view per stripe.
 */
export function PhotoStripes({ count, step, center }: { count: number; step: number; center: number }) {
  const d = Array.from(
    { length: count },
    (_, index) => `M${center - REACH} ${index * step + 0.5 + REACH}l${REACH * 2} ${-REACH * 2}`,
  ).join("");
  return (
    <RNSvg pointerEvents="none" style={StyleSheet.absoluteFill}>
      <StyledPath d={d} fill="none" strokeWidth={1} className="text-border" />
    </RNSvg>
  );
}
