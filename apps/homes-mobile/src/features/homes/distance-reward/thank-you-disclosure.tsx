import { useState } from "react";
import { View } from "react-native";

import { Badge, Button, Text, Toggle } from "@/components/ui";
import { formatNaira } from "@/features/homes/listings/format";
import type { HomesMoverThankYouDisclosureV1 } from "./contracts";

/** Place beside the cost disclosure, outside the Total package component. */
export function HomesMoverThankYouDisclosure({ disclosure, accepted, busy, onAccept }: {
  disclosure: HomesMoverThankYouDisclosureV1; accepted: boolean; busy?: boolean; onAccept?: () => void;
}) {
  const [checked, setChecked] = useState(false);
  return <View className="gap-3 rounded-2xl border border-border p-4">
    {disclosure.sandbox && <Badge label="Sandbox, test money only" />}
    <Text variant="subtitle">Outgoing occupant thank-you</Text>
    <Text variant="title">{formatNaira(disclosure.thankYouMinorUnits)}</Text>
    <Text>{disclosure.publicApartmentLabel}</Text>
    <Text>{disclosure.notice}</Text>
    <Text variant="caption">Neo agent fee: {formatNaira(disclosure.neoAgentFeeMinorUnits)}</Text>
    <Text variant="caption">Separate from Total package. This payment is only the {formatNaira(disclosure.paymentAmountMinorUnits)} thank-you.</Text>
    <Text variant="caption">Receives it: {disclosure.recipient}.</Text>
    <Text variant="caption">Due: {disclosure.due}</Text>
    <Text variant="caption">{disclosure.ifNoHandover}</Text>
    <Text variant="footnote" tone="muted">{disclosure.thirdPartyFeesNotice}</Text>
    {accepted ? <Text tone="success">You accepted this thank-you disclosure.</Text> : onAccept && <>
      <View className="flex-row items-center justify-between gap-3"><Text className="flex-1">I accept this separate thank-you and when it becomes due.</Text><Toggle accessibilityLabel="Accept the separate thank-you disclosure" value={checked} onValueChange={setChecked} disabled={busy} /></View>
      <Button title="Accept thank-you disclosure" disabled={!checked || busy} loading={busy} onPress={onAccept} />
    </>}
  </View>;
}
