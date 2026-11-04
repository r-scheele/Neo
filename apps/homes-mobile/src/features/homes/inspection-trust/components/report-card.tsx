import { useState } from "react";
import { Image, View } from "react-native";

import { Button, Icon, Text } from "@/components/ui";
import { useInspectionTrust } from "../provider";

import { checklistLines, formatDate, sortEvidence } from "../state";
import type { InspectionEvidence, InspectionReport } from "../types";

/**
 * What the inspection found: the report, the checklist and the notes the
 * agent left. The words are the agent's, not a summary Homes made up.
 */
export function ReportCard({ report, evidence }: { report?: InspectionReport | null; evidence: InspectionEvidence[] }) {
  const lines = checklistLines(report?.checklist);
  const notes = sortEvidence(evidence).filter((item) => item.kind === "note" || item.kind === "photo");

  if (!report && notes.length === 0) {
    return (
      <View className="rounded-xl bg-surface p-4 shadow-card">
        <Text variant="subtitle">No report yet</Text>
        <Text variant="caption" tone="muted" className="mt-1">
          {"The report appears here after the inspection. It still needs a Homes staff decision before the listing counts as verified."}
        </Text>
      </View>
    );
  }

  return (
    <View className="rounded-xl bg-surface p-4 shadow-card">
      {report ? <>
      <View className="flex-row items-center justify-between">
        <Text variant="subtitle">Inspection report</Text>
        <Text variant="footnote" tone="muted">
          {formatDate(report.submittedAt)}
        </Text>
      </View>

      <Text variant="body" className="mt-2">
        {report.summary}
      </Text>
      <Text variant="caption" tone="muted" className="mt-2">
        {report.findings}
      </Text>

      {lines.length > 0 ? (
        <View className="mt-4 gap-2">
          {lines.map((line) => (
            <View key={line.label} className="flex-row items-center justify-between">
              <Text variant="caption" tone="muted">
                {line.label}
              </Text>
              <Text variant="caption">{line.value}</Text>
            </View>
          ))}
        </View>
      ) : null}

      </> : <Text variant="subtitle">Inspection evidence, report pending</Text>}

      {notes.length > 0 ? (
        <View className="mt-4 gap-2">
          {notes.map((item) => (
            <View key={item.id} className="gap-2">
              <View className="flex-row items-start gap-2">
              <Icon name={item.kind === "photo" ? "marker" : "chat"} size={16} tone="muted" />
              <Text variant="caption" tone="muted" className="flex-1">
                {item.notes ?? "Photo evidence from the inspection."}
              </Text>
              </View>
              {item.kind === "photo" ? <EvidencePhoto evidence={item} /> : null}
            </View>
          ))}
        </View>
      ) : null}

      <Text variant="footnote" tone="subtle" className="mt-4">
        {"A finished inspection is not a verification. Homes staff review the report before a listing is marked verified."}
      </Text>
    </View>
  );
}

function EvidencePhoto({ evidence }: { evidence: InspectionEvidence }) {
  const client = useInspectionTrust();
  const [photo, setPhoto] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function open() {
    setBusy(true);
    setError(false);
    try { setPhoto((await client.getPhoto(evidence.requestId, evidence.id)).uri); }
    catch { setError(true); }
    finally { setBusy(false); }
  }
  return <View className="gap-2">
    {photo ? <Image accessibilityLabel={evidence.notes ?? "Inspection evidence photo"} source={{ uri: photo }} resizeMode="contain" className="h-56 w-full rounded-lg" onError={() => { setPhoto(undefined); setError(true); }} /> : <Button title={error ? "Retry photo" : "View photo"} variant="secondary" size="sm" loading={busy} onPress={open} />}
    {error ? <Text variant="caption" tone="danger">This photo could not be loaded.</Text> : null}
  </View>;
}
