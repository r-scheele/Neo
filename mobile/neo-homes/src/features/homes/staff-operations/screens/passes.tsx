import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { Icon, Skeleton, Text } from "@/components/ui";
import { staffApi } from "@/features/homes/staff-operations/api";
import { useStaffIdentity } from "@/features/homes/staff-operations/session";
import type { StaffAccessGrantItem, StaffAccessProduct } from "@/features/homes/staff-operations/types";
import {
  CenteredEmpty,
  dateTimeLabel,
  ErrorBanner,
  Field,
  FlowAlert,
  FlowButton,
  FlowSheet,
  grantSource,
  grantStatusPill,
  PageHeading,
  ScreenFooter,
  StaffActionSheet,
  StaffGate,
  TextLink,
  useStaffAction,
  useStaffBack,
  words,
} from "@/features/homes/trust-flow";

type Participant = { participantId: string; phoneMasked: string };

/** Access passes: find a participant, read their grants, then grant or revoke. */
export default function StaffPassesScreen() {
  const back = useStaffBack();
  const identity = useStaffIdentity();
  const action = useStaffAction();

  const [phone, setPhone] = useState("");
  const [participant, setParticipant] = useState<Participant | null>(null);
  const [products, setProducts] = useState<StaffAccessProduct[]>([]);
  const [grants, setGrants] = useState<StaffAccessGrantItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedGrantId, setSelectedGrantId] = useState<string | undefined>(undefined);
  const [grantOpen, setGrantOpen] = useState(false);
  const [productId, setProductId] = useState<string | undefined>(undefined);
  const [createOpen, setCreateOpen] = useState(false);
  const [productCode, setProductCode] = useState("");
  const [productVersion, setProductVersion] = useState("1");
  const [duration, setDuration] = useState("");
  const [benefits, setBenefits] = useState("");
  const [urgencyEnabled, setUrgencyEnabled] = useState(false);

  const selectedGrant = grants.find((item) => item.grant.id === selectedGrantId) ?? grants[0];
  const selectedProduct = products.find((product) => product.id === productId);

  const reload = async (participantId: string) => {
    const result = await staffApi.passes({ limit: 100, offset: 0 });
    setProducts(result.products.filter((product) => product.status === "active"));
    setGrants(result.grants.filter((item) => item.grant.participantId === participantId));
  };

  const find = async () => {
    if (!phone.trim()) return;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const found = await staffApi.participant(phone.trim());
      setParticipant(found);
      await reload(found.participantId);
      try {
        const launch = await staffApi.launch();
        setUrgencyEnabled(launch.flags.urgencyAccessEnabled);
      } catch {
        setUrgencyEnabled(false);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "That participant could not be found.");
    } finally {
      setLoading(false);
    }
  };

  const afterRecorded = async (message: string) => {
    setNotice(message);
    if (participant) {
      try {
        await reload(participant.participantId);
      } catch {
        setError("The recorded change could not be refreshed.");
      }
    }
  };

  const beginGrant = () => {
    if (!participant || !selectedProduct) return;
    setGrantOpen(false);
    action.begin({
      type: "activate_access_grant",
      title: "Grant this pass?",
      subjectId: participant.participantId,
      options: { productId: selectedProduct.id },
      rows: [
        { label: "Participant", value: participant.phoneMasked },
        { label: "Product", value: selectedProduct.code },
        { label: "Duration", value: `${selectedProduct.durationHours} hours` },
        { label: "Source", value: "Operations" },
      ],
      confirmLabel: "Grant pass",
      stageLabel: "Stage grant",
      note: "Every decision is recorded. Operations grants never mix with paid grants.",
    });
  };

  const beginRevoke = (grant: StaffAccessGrantItem) => {
    if (!participant) return;
    action.begin({
      type: "revoke_access_grant",
      title: "Revoke this pass?",
      subjectId: grant.grant.id,
      rows: [
        { label: "Participant", value: participant.phoneMasked },
        { label: "Product", value: grant.productCode },
        { label: "Source", value: grantSource(grant.grant.source) },
      ],
      confirmLabel: "Revoke",
      stageLabel: "Stage revoke",
      note: "Every decision is recorded.",
    });
  };

  const beginExpire = (grant: StaffAccessGrantItem) => {
    if (!participant) return;
    action.begin({
      type: "expire_access_grant",
      title: "Expire this pass now?",
      subjectId: grant.grant.id,
      rows: [
        { label: "Participant", value: participant.phoneMasked },
        { label: "Product", value: grant.productCode },
        { label: "Status", value: words(grant.grant.status) },
      ],
      confirmLabel: "Expire pass",
      stageLabel: "Stage expiry",
      note: "Every decision is recorded.",
    });
  };

  const beginCreateProduct = () => {
    if (!identity.tenantId) return;
    setCreateOpen(false);
    action.begin({
      type: "create_access_product",
      title: "Create this access product?",
      subjectId: identity.tenantId,
      options: {
        code: productCode.trim(),
        version: productVersion.trim() || "1",
        durationHours: duration.trim(),
        benefits: JSON.stringify(benefits.split(",").map((value) => value.trim()).filter(Boolean)),
      },
      rows: [
        { label: "Product", value: productCode.trim() },
        { label: "Version", value: productVersion.trim() || "1" },
        { label: "Duration", value: `${duration.trim()} hours` },
        { label: "Benefits", value: benefits.split(",").map((value) => value.trim()).filter(Boolean).join(", ") },
      ],
      confirmLabel: "Create product",
      stageLabel: "Review product",
      note: "Every decision is recorded.",
    });
  };

  return (
    <StaffGate>
      <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never" contentContainerClassName="pb-8" keyboardShouldPersistTaps="handled">
        <PageHeading staff title="Access passes" onBack={back} />

        {error ? (
          <View className="mt-3 px-5">
            <ErrorBanner message={error} onRetry={() => (participant ? void reload(participant.participantId) : void find())} />
          </View>
        ) : null}
        {notice ? (
          <View className="mt-3 px-5">
            <FlowAlert tone="success" message={notice} onDismiss={() => setNotice(null)} />
          </View>
        ) : null}

        {!participant ? (
          <>
            <View className="mt-4 px-5">
              <Field
                icon="search"
                value={phone}
                onChangeText={setPhone}
                placeholder="Participant phone number"
                keyboardType="phone-pad"
                returnKeyType="search"
                onSubmitEditing={() => void find()}
                editable={!loading}
              />
            </View>
            <View className="mt-14">
              <CenteredEmpty
                icon="person"
                title="Find a participant"
                action={{ title: "Find participant", onPress: () => void find() }}
              />
            </View>
          </>
        ) : loading ? (
          <View className="mt-6 gap-4 px-5">
            <Skeleton className="h-14 w-full rounded-md" />
            <Skeleton className="h-16 w-full rounded-lg" />
            <Skeleton className="h-40 w-full rounded-lg" />
          </View>
        ) : (
          <>
            <View className="mt-3 px-5">
              <Field icon="person" value={participant.phoneMasked} editable={false} />
            </View>

            <View className="mt-3 px-5">
              <View className="flex-row items-center gap-3 rounded-lg border border-border bg-surface px-3.5 py-3">
                <View className="size-10 items-center justify-center rounded-full bg-lavender-soft">
                  <Text variant="footnote" className="font-jakarta-semibold">
                    {participant.phoneMasked.slice(-1)}
                  </Text>
                </View>
                <View className="flex-1">
                  <Text variant="label" className="font-jakarta-semibold">
                    {`Participant ${participant.phoneMasked}`}
                  </Text>
                  <Text variant="footnote" tone="muted">
                    Neo member
                  </Text>
                </View>
              </View>
            </View>

            <View className="mt-5 px-5">
              <Text variant="label" className="mb-2 font-jakarta-semibold">
                Grants
              </Text>
              {grants.length === 0 ? (
                <CenteredEmpty className="mt-10" icon="ticket" title="No passes yet" />
              ) : (
                <View className="overflow-hidden rounded-lg border border-border bg-surface">
                  <View className="flex-row gap-2 bg-surface-muted px-3.5 py-2">
                    <Text variant="footnote" tone="muted" className="flex-1">
                      Product
                    </Text>
                    <Text variant="footnote" tone="muted" className="w-16">
                      Source
                    </Text>
                    <Text variant="footnote" tone="muted" className="w-16">
                      Status
                    </Text>
                    <Text variant="footnote" tone="muted" className="w-20">
                      Expiry
                    </Text>
                  </View>
                  {grants.map((item, index) => {
                    const pill = grantStatusPill(item.grant.status);
                    const selected = item.grant.id === selectedGrant?.grant.id;
                    return (
                      <Pressable
                        key={item.grant.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        onPress={() => setSelectedGrantId(item.grant.id)}
                        className={`flex-row items-center gap-2 border-t border-border px-3.5 py-3 ${selected ? "bg-lavender-soft" : "active:bg-surface-muted"}`}
                      >
                        <Text variant="caption" className="flex-1" numberOfLines={2}>
                          {item.productCode}
                        </Text>
                        <Text variant="footnote" tone="muted" className="w-16">
                          {grantSource(item.grant.source)}
                        </Text>
                        <View className="w-20">
                          <MiniPill label={pill.label} tone={pill.tone} />
                        </View>
                        <Text variant="footnote" tone="muted" className="w-20">
                          {item.grant.expiresAt ? dateTimeLabel(item.grant.expiresAt) : "—"}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              )}
            </View>

            <View className="mt-3 flex-row items-center gap-2 px-5">
              <Icon name="help" size={16} tone="muted" />
              <Text variant="footnote" tone="muted">
                Operations grants never mix with paid grants.
              </Text>
            </View>

            {selectedGrant ? (
              <View className="mt-3 gap-2 px-5">
                {!urgencyEnabled ? (
                  <FlowAlert tone="warn" message="Urgency access is disabled. A launch administrator must enable it before passes can be granted." />
                ) : null}
                {["active", "pending_review"].includes(selectedGrant.grant.status) ? (
                  <FlowButton title="Revoke" variant="dangerfill" size="sm" onPress={() => beginRevoke(selectedGrant)} />
                ) : null}
                {selectedGrant.grant.status === "active" ? (
                  <View className="flex-row justify-center">
                    <TextLink label="Expire pass now" onPress={() => beginExpire(selectedGrant)} />
                  </View>
                ) : null}
              </View>
            ) : null}
          </>
        )}
      </ScrollView>

      {participant ? (
        <ScreenFooter showNote={false}>
          <FlowButton title="Grant pass" onPress={() => { setProductId(products[0]?.id); setGrantOpen(true); }} disabled={products.length === 0 || !urgencyEnabled} />
          <View className="items-center">
            <TextLink label="Create a pass product" onPress={() => setCreateOpen(true)} />
          </View>
        </ScreenFooter>
      ) : null}

      <FlowSheet visible={grantOpen} title="Grant pass" onClose={() => setGrantOpen(false)}>
        <View className="mt-4 gap-2">
          {products.map((product) => {
            const selected = product.id === productId;
            return (
              <Pressable
                key={product.id}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected }}
                onPress={() => setProductId(product.id)}
                className={`flex-row items-center gap-3 rounded-lg border px-4 py-3 ${selected ? "border-ink bg-lavender-soft" : "border-border bg-surface"}`}
              >
                <View className={`size-5 items-center justify-center rounded-full border ${selected ? "border-2 border-ink" : "border-ink-muted"}`}>
                  {selected ? <View className="size-2 rounded-full bg-ink" /> : null}
                </View>
                <Text variant="label" className="flex-1">
                  {product.code}
                </Text>
                <Text variant="footnote" tone="muted">
                  {`${product.durationHours} hours`}
                </Text>
              </Pressable>
            );
          })}
          {products.length === 0 ? (
            <Text variant="caption" tone="muted">
              No active pass products are available. Create one first.
            </Text>
          ) : null}
        </View>
        {!urgencyEnabled ? (
          <View className="mt-3">
            <FlowAlert tone="warn" message="Urgency access is disabled. A launch administrator must enable it before passes can be granted." />
          </View>
        ) : null}
        <View className="mt-3 flex-row items-start gap-2">
          <Icon name="lock" size={16} tone="muted" />
          <Text variant="footnote" tone="muted" className="flex-1">
            Operations grants never mix with paid grants.
          </Text>
        </View>
        <View className="mb-2 mt-4 gap-3">
          <FlowButton title="Continue" disabled={!selectedProduct || !urgencyEnabled} onPress={beginGrant} />
          <FlowButton title="Not now" variant="secondary" onPress={() => setGrantOpen(false)} />
        </View>
      </FlowSheet>

      <FlowSheet visible={createOpen} title="Create an access product" onClose={() => setCreateOpen(false)}>
        <View className="mt-4 gap-4">
          <Field label="Product code" value={productCode} onChangeText={setProductCode} placeholder="24-hour instant alerts" />
          <Field label="Product version" value={productVersion} onChangeText={setProductVersion} keyboardType="number-pad" />
          <Field label="Duration in hours" value={duration} onChangeText={setDuration} keyboardType="number-pad" />
          <Field label="Benefit codes, separated by commas" value={benefits} onChangeText={setBenefits} placeholder="instant_alerts, early_access" />
        </View>
        <Text variant="footnote" tone="muted" className="mt-3">
          Use supported benefit codes: instant_alerts, early_access, priority_processing, additional_active_searches.
        </Text>
        <View className="mb-2 mt-4 gap-3">
          <FlowButton
            title="Review new product"
            disabled={!productCode.trim() || !Number.isInteger(Number(duration)) || Number(duration) <= 0 || !benefits.trim()}
            onPress={beginCreateProduct}
          />
          <FlowButton title="Not now" variant="secondary" onPress={() => setCreateOpen(false)} />
        </View>
      </FlowSheet>

      <StaffActionSheet
        action={action}
        onConfirmed={(result) => {
          void afterRecorded(`Recorded: ${words(result.outcome)}.`);
        }}
      />
    </StaffGate>
  );
}


/** The table's compact status pill; the full Pill is too wide for four columns. */
function MiniPill({ label, tone }: { label: string; tone: "success" | "danger" | "info" | "neutral" | "attention" | "promo" }) {
  const container =
    tone === "success"
      ? "bg-success-soft"
      : tone === "danger"
        ? "bg-danger-soft"
        : tone === "info"
          ? "bg-info-soft"
          : tone === "attention"
            ? "bg-primary-soft"
            : "bg-surface-muted";
  const text = tone === "success" ? "success" : tone === "danger" ? "danger" : tone === "info" ? "info" : "muted";
  return (
    <View className={`h-6 items-center justify-center rounded-sm px-1.5 ${container}`}>
      <Text variant="footnote" tone={text as "success" | "danger" | "info" | "muted"}>
        {label}
      </Text>
    </View>
  );
}
