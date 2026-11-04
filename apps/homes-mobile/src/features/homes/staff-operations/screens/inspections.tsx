import { useState } from "react";
import { KeyboardAvoidingView, Platform, RefreshControl, ScrollView, View } from "react-native";

import { Text } from "@/components/ui";
import { InspectionOperations } from "../inspection-operations";
import {
  ErrorBanner, FlowAlert, PageHeading, SkeletonRows, StaffActionSheet, StaffGate,
  useStaffAction, useStaffBack, useStaffOverview, words,
} from "@/features/homes/trust-flow";

export default function StaffInspectionsScreen() {
  const back = useStaffBack();
  const resource = useStaffOverview();
  const action = useStaffAction();
  const [notice, setNotice] = useState<string>();
  return <StaffGate>
    <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <ScrollView className="flex-1" keyboardShouldPersistTaps="handled" contentContainerClassName="pb-10" contentInsetAdjustmentBehavior="never"
        refreshControl={<RefreshControl refreshing={resource.refreshing} onRefresh={resource.refresh} />}>
        <PageHeading staff title="Inspection operations" onBack={back} />
        <View className="gap-4 px-5 pt-4">
          {resource.error && <ErrorBanner message={resource.error.message} onRetry={resource.retry} />}
          {resource.refreshError && <ErrorBanner message={resource.refreshError.message} onRetry={() => void resource.refresh()} />}
          {notice && <FlowAlert message={notice} onDismiss={() => setNotice(undefined)} />}
          {!resource.data && resource.loading ? <SkeletonRows count={3} /> : resource.data?.capability.canManageInspections ?
            <InspectionOperations data={resource.data} busy={action.busy} onAction={next => action.begin({ type: next.type, subjectId: next.subjectId,
              title: next.label, options: next.options, stageLabel: "Review action", confirmLabel: "Confirm action" })} />
            : resource.data && <Text tone="muted">Your staff role cannot manage inspector approvals or assignments.</Text>}
        </View>
      </ScrollView>
      <StaffActionSheet action={action} onConfirmed={result => { setNotice(`Recorded: ${words(result.outcome)}.`); void resource.refresh(); }} />
    </KeyboardAvoidingView>
  </StaffGate>;
}
