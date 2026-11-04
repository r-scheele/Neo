import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { Icon, Spinner, Text } from "@/components/ui";
import { LocalApiError } from "@/lib/local-api";
import { staffApi } from "@/features/homes/staff-operations/api";
import type { StaffActionType, StaffConfirmationStage } from "@/features/homes/staff-operations/types";

import { Field, FlowAlert, FlowButton, FlowSheet, SummaryRows } from "./components";

export type StaffActionDraft = {
  type: StaffActionType;
  /** The sheet's question, e.g. "Reject this listing?". */
  title: string;
  subjectId: string;
  options?: Record<string, string>;
  /** Rows shown once the action is staged. */
  rows?: { label: string; value: string }[];
  reasonLabel?: string;
  stageLabel?: string;
  confirmLabel: string;
  note?: string;
  /** Extra controls for the first step, e.g. a badge expiry or a product picker. */
  extra?: ReactNode;
  /** Returns a sentence when a required selection is missing. */
  validate?: () => string | undefined;
  /** Pre-fills the reason when the screen already collected one. */
  initialReason?: string;
};

export type StaffAction = {
  draft: StaffActionDraft | null;
  reason: string;
  setReason: (value: string) => void;
  staged: StaffConfirmationStage | null;
  busy: boolean;
  error: string | null;
  reasonMissing: boolean;
  begin: (draft: StaffActionDraft) => void;
  close: () => void;
  clearError: () => void;
  stage: () => Promise<void>;
  confirm: () => Promise<{ outcome: string } | undefined>;
};

function message(cause: unknown): string {
  if (cause instanceof LocalApiError) {
    if (cause.status === 401 || cause.status === 403) return "Your session no longer has access to this action.";
    return cause.message || "The request could not be completed.";
  }
  return cause instanceof Error ? cause.message : "The request could not be completed.";
}

/** The shared stage → confirm flow every staff write uses. */
export function useStaffAction(): StaffAction {
  const [draft, setDraft] = useState<StaffActionDraft | null>(null);
  const [reason, setReason] = useState("");
  const [staged, setStaged] = useState<StaffConfirmationStage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reasonMissing, setReasonMissing] = useState(false);

  const begin = (next: StaffActionDraft) => {
    setDraft(next);
    setReason(next.initialReason ?? "");
    setStaged(null);
    setError(null);
    setReasonMissing(false);
  };

  const close = () => {
    setDraft(null);
    setReason("");
    setStaged(null);
    setError(null);
    setReasonMissing(false);
  };

  const stage = async () => {
    if (!draft) return;
    if (!reason.trim()) {
      setReasonMissing(true);
      return;
    }
    const problem = draft.validate?.();
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await staffApi.stageAction(draft.type, {
        subjectId: draft.subjectId,
        reason: reason.trim(),
        ...(draft.options ? { options: draft.options } : {}),
      });
      setStaged(result);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!draft || !staged) return undefined;
    setBusy(true);
    setError(null);
    try {
      const result = await staffApi.confirmAction(draft.type, { subjectId: draft.subjectId, token: staged.token });
      setStaged(null);
      return { outcome: String(result.outcome) };
    } catch (cause) {
      setError(message(cause));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  return {
    draft,
    reason,
    setReason: (value) => {
      setReason(value);
      if (value.trim()) setReasonMissing(false);
    },
    staged,
    busy,
    error,
    reasonMissing,
    begin,
    close,
    clearError: () => setError(null),
    stage,
    confirm,
  };
}

/** The handoff's bottom sheet: a reason step, then the staged confirmation. */
export function StaffActionSheet({
  action,
  onConfirmed,
}: {
  action: StaffAction;
  onConfirmed: (result: { outcome: string }) => void;
}) {
  const draft = action.draft;
  const note = draft?.note ?? "Every decision is recorded.";

  const confirm = async () => {
    const result = await action.confirm();
    if (result) {
      onConfirmed(result);
      action.close();
    }
  };

  return (
    <FlowSheet
      visible={!!draft}
      title={draft?.title}
      onClose={() => {
        if (!action.busy) action.close();
      }}
    >
      {action.error ? (
        <View className="mt-3">
          <FlowAlert tone="danger" message={action.error} onDismiss={action.clearError} />
        </View>
      ) : null}

      {!action.staged ? (
        <>
          {draft?.rows && draft.rows.length > 0 ? (
            <View className="mt-4">
              <SummaryRows rows={draft.rows} />
            </View>
          ) : null}
          {draft?.extra ? <View className="mt-4">{draft.extra}</View> : null}
          <View className="mt-4">
            <Field
              label={draft?.reasonLabel ?? "Reason"}
              value={action.reason}
              onChangeText={action.setReason}
              placeholder="Recorded with this decision"
              multiline
              editable={!action.busy}
            />
            {action.reasonMissing ? (
              <View className="mt-2 flex-row items-center gap-1.5">
                <Icon name="warning" size={16} tone="danger" />
                <Text variant="caption" tone="danger">
                  Add a reason.
                </Text>
              </View>
            ) : null}
          </View>
          <View className="mb-2 mt-4 gap-3">
            <FlowButton title={draft?.stageLabel ?? "Stage decision"} loading={action.busy} onPress={() => void action.stage()} />
            <FlowButton title="Not now" variant="secondary" disabled={action.busy} onPress={action.close} />
          </View>
        </>
      ) : (
        <>
          <Text variant="caption" tone="muted" className="mt-3">
            {action.staged.displayedSummary}
          </Text>
          {draft?.rows && draft.rows.length > 0 ? (
            <View className="mt-4">
              <SummaryRows rows={draft.rows} />
            </View>
          ) : null}
          <View className="mt-4 flex-row items-start gap-2">
            <Icon name="lock" size={16} tone="muted" />
            <Text variant="footnote" tone="muted" className="flex-1">
              {note}
            </Text>
          </View>
          <View className="mb-2 mt-4 gap-3">
            <FlowButton title={draft?.confirmLabel ?? "Confirm"} loading={action.busy} onPress={() => void confirm()} />
            <FlowButton title="Not now" variant="secondary" disabled={action.busy} onPress={action.close} />
          </View>
        </>
      )}
    </FlowSheet>
  );
}

export function StaffLoading() {
  return (
    <View className="flex-1 items-center justify-center gap-4">
      <Spinner />
      <Text tone="muted">Loading staff records…</Text>
    </View>
  );
}


/** A one-step confirmation sheet, for screens that already collected a reason. */
export function ConfirmationSheet({
  visible,
  title,
  rows,
  note = "Every decision is recorded.",
  confirmLabel,
  busy,
  error,
  onConfirm,
  onClose,
  onDismissError,
}: {
  visible: boolean;
  title: string;
  rows: { label: string; value: string }[];
  note?: string;
  confirmLabel: string;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
  onDismissError: () => void;
}) {
  return (
    <FlowSheet
      visible={visible}
      title={title}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      {error ? (
        <View className="mt-3">
          <FlowAlert tone="danger" message={error} onDismiss={onDismissError} />
        </View>
      ) : null}
      {rows.length > 0 ? (
        <View className="mt-4">
          <SummaryRows rows={rows} />
        </View>
      ) : null}
      <View className="mt-4 flex-row items-start gap-2">
        <Icon name="lock" size={16} tone="muted" />
        <Text variant="footnote" tone="muted" className="flex-1">
          {note}
        </Text>
      </View>
      <View className="mb-2 mt-4 gap-3">
        <FlowButton title={confirmLabel} loading={busy} onPress={onConfirm} />
        <FlowButton title="Not now" variant="secondary" disabled={busy} onPress={onClose} />
      </View>
    </FlowSheet>
  );
}
