import { parseRentToMinorUnits } from "@/features/homes/listings/format";
import { StatusBar } from "expo-status-bar";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";

import { EmptyBlock } from "@/components/homes/handoff";
import { Skeleton } from "@/components/ui";
import { searchAgentApi } from "@/features/homes/search-agent/api";
import type { BudgetData } from "@/features/homes/search-agent/cards";
import { useSearchAgent } from "@/features/homes/search-agent/use-search-agent";
import { readCreateScreen } from "@/features/homes/search-flow/cards";
import {
  DescribeStep,
  DetailsStep,
  ReviewStep,
  capturedChips,
  detailValuesFrom,
  type CaptureState,
  type DetailValues,
} from "@/features/homes/search-flow/create-steps";

type Step = "describe" | "details" | "review";

const RENT_ERROR = "Enter a clear Naira amount, like 4m or 4,000,000.";

function messageOf(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "Neo could not finish that just now. Please try again.";
}

/** Parses a naira amount into minor units, or `null` when empty. */
function parseAmount(text: string): number | null | "invalid" {
  return text.trim() ? parseRentToMinorUnits(text) ?? "invalid" : null;
}

/**
 * New search: describe it, fill in the details, review, activate.
 *
 * The handoff splits this into three pushed screens. The app already keeps the
 * whole draft in one route, so the same flow runs as three steps and every
 * save still goes through the search-agent API.
 */
export default function CreateSearchScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ searchId?: string | string[]; description?: string; budgetConfirmation?: string; budgetAnswer?: string; budgetMeaning?: string }>();
  const searchId = typeof params.searchId === "string" ? params.searchId : Array.isArray(params.searchId) ? params.searchId[0] : undefined;
  const agent = useSearchAgent({ onNavigate: (route) => router.push(route as never) });

  const [step, setStep] = useState<Step>(searchId ? "review" : "describe");
  const [description, setDescription] = useState(typeof params.description === "string" ? params.description.slice(0, 600) : "");
  const [capturing, setCapturing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailure, setLoadFailure] = useState<string>();

  const [form, setForm] = useState<DetailValues>(detailValuesFrom());
  const [detailsBudgetSource, setDetailsBudgetSource] = useState<string>();
  const [feeTouched, setFeeTouched] = useState(false);
  const [savingDetails, setSavingDetails] = useState(false);
  const [detailsSaved, setDetailsSaved] = useState(false);
  const [detailsError, setDetailsError] = useState<string>();
  const [rentInvalid, setRentInvalid] = useState(false);
  const [upfrontInvalid, setUpfrontInvalid] = useState(false);

  const [activating, setActivating] = useState(false);
  const [activationError, setActivationError] = useState<string>();
  const [activationNotice, setActivationNotice] = useState<string>();

  const screen = agent.screen;
  const draft = useMemo(() => readCreateScreen(screen), [screen]);

  const setScreen = agent.setScreen;
  const loadDraft = useCallback(async () => {
    setLoadFailure(undefined);
    try {
      if (searchId) {
        setScreen(await searchAgentApi.getSearch(searchId));
        return;
      }
      const bootstrap = await searchAgentApi.bootstrap();
      setScreen(bootstrap.draft ?? (await searchAgentApi.createDraft()));
    } catch (failure) {
      setLoadFailure(messageOf(failure));
    } finally {
      setLoading(false);
    }
  }, [searchId, setScreen]);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      (async () => {
        try {
          const next = searchId
            ? await searchAgentApi.getSearch(searchId)
            : (await searchAgentApi.bootstrap()).draft ?? (await searchAgentApi.createDraft());
          if (active) {
            setScreen(next);
            setLoadFailure(undefined);
          }
        } catch (failure) {
          if (active) setLoadFailure(messageOf(failure));
        } finally {
          if (active) setLoading(false);
        }
      })();
      return () => {
        active = false;
      };
    }, [searchId, setScreen]),
  );

  const goBack = () => {
    if (step !== "describe") {
      setStep("describe");
      return;
    }
    if (router.canGoBack()) router.back();
    else router.replace("/homes/search-agent");
  };

  const openDetails = () => {
    const capturedBudgetKey = draft.budget?.unresolvedBudgetMinorUnits
      ? JSON.stringify([draft.budget.searchId, draft.budget.unresolvedBudgetMinorUnits])
      : undefined;
    const retainBudget = capturedBudgetKey !== undefined && capturedBudgetKey === detailsBudgetSource;
    const next = detailValuesFrom(draft.criteria, draft.budget);
    setForm(current => retainBudget ? {
      ...next,
      maxRent: current.maxRent,
      maxRentPeriod: current.maxRentPeriod,
      maxUpfront: current.maxUpfront,
      feeTreatment: current.feeTreatment,
      budgetMeaningConfirmed: current.budgetMeaningConfirmed,
      allowIncompleteCosts: current.allowIncompleteCosts,
    } : next);
    setDetailsBudgetSource(capturedBudgetKey);
    if (!retainBudget) setFeeTouched(false);
    setRentInvalid(false);
    setUpfrontInvalid(false);
    setDetailsError(undefined);
    setDetailsSaved(false);
    setStep("details");
  };

  const applyDescription = async () => {
    if (!description.trim() || capturing) return;
    setCapturing(true);
    try {
      const budgetReplies = description.trim() === params.description
        ? { budgetConfirmation: params.budgetConfirmation, budgetAnswer: params.budgetAnswer, budgetMeaning: params.budgetMeaning }
        : undefined;
      await agent.capture(description.trim(), budgetReplies);
    } finally {
      setCapturing(false);
    }
  };

  const saveDetails = async () => {
    if (!draft.criteria) return;
    if (draft.budget?.unresolvedBudgetMinorUnits && form.budgetMeaningConfirmed !== true) { setDetailsError("Choose whether your captured budget means rent only or Total package."); return; }
    const rent = parseAmount(form.maxRent);
    const upfront = parseAmount(form.maxUpfront);
    if (rent === "invalid" || upfront === "invalid") {
      setRentInvalid(rent === "invalid");
      setUpfrontInvalid(upfront === "invalid");
      setDetailsSaved(false);
      setDetailsError(undefined);
      return;
    }
    setRentInvalid(false);
    setUpfrontInvalid(false);
    setDetailsError(undefined);
    setDetailsSaved(false);
    setSavingDetails(true);
    try {
      const criteriaPayload: Record<string, unknown> = { searchId: draft.criteria.searchId };
      if (form.apartmentType.trim()) criteriaPayload.apartmentType = form.apartmentType.trim();
      if (form.areaLabel.trim()) criteriaPayload.areaLabel = form.areaLabel.trim();
      if (form.moveInStart.trim()) criteriaPayload.moveInStart = form.moveInStart.trim();

      const criteriaScreen = await searchAgentApi.setCriteria(
        draft.criteria.searchId,
        draft.criteria.version,
        criteriaPayload,
      );
      let finalScreen = criteriaScreen;

      if (draft.budget) {
        const budgetPayload: Record<string, unknown> = { searchId: draft.budget.searchId };
        if (rent !== null) {
          budgetPayload.maxRentMinorUnits = rent;
          budgetPayload.maxRentPeriod = form.maxRentPeriod;
        }
        if (upfront !== null) budgetPayload.maxUpfrontMinorUnits = upfront;
        budgetPayload.feeTreatment = form.feeTreatment;
        budgetPayload.allowIncompleteCosts = form.allowIncompleteCosts ?? false;

        const updatedBudget = criteriaScreen?.cards.find((card) => card.type === "budget_rent_fee_card");
        const expectedVersion = (updatedBudget?.data as BudgetData | undefined)?.version ?? draft.budget.version;
        const budgetScreen = await searchAgentApi.setBudget(draft.budget.searchId, expectedVersion, budgetPayload);
        if (budgetScreen) finalScreen = budgetScreen;
      }

      if (finalScreen) setScreen(finalScreen);
      agent.clearNotice();
      setDetailsSaved(true);
    } catch (failure) {
      setDetailsError(messageOf(failure));
    } finally {
      setSavingDetails(false);
    }
  };

  const activate = async () => {
    if (!draft.criteria) return;
    if (draft.criteria.missingFields.includes("notification consent")) {
      setActivationError("Turn on match alerts before activating this search.");
      return;
    }
    setActivating(true);
    setActivationError(undefined);
    setActivationNotice(undefined);
    try {
      const staged = await searchAgentApi.stageAction(
        draft.criteria.searchId,
        draft.criteria.version,
        "activate_search",
      );
      const reviewCard = staged?.cards.find((card) => card.type === "search_review_confirm_card");
      const confirmationId = (reviewCard?.data as { confirmationId?: string } | undefined)?.confirmationId;
      if (!confirmationId) throw new Error("Neo could not prepare the activation. Try again.");
      const result = await searchAgentApi.confirmAction(draft.criteria.searchId, "activate_search", confirmationId);
      if (result.screen) setScreen(result.screen);
      setActivationNotice("Your search is active.");
    } catch (failure) {
      setActivationError(messageOf(failure));
    } finally {
      setActivating(false);
    }
  };

  const toggleAlerts = (consent: boolean) => {
    if (!draft.alertAction) return;
    setActivationError(undefined);
    void agent.runAction(draft.alertAction, {
      consent,
      notificationPreference: draft.alert?.preference ?? "standard",
    });
  };

  const changePreference = (preference: "standard" | "instant") => {
    if (!draft.alertAction) return;
    void agent.runAction(draft.alertAction, {
      consent: !!draft.alert?.consent,
      notificationPreference: preference,
    });
  };

  const captureState: CaptureState = capturing
    ? "capturing"
    : agent.plannerStatus?.status === "ok"
      ? "captured"
      : agent.plannerStatus && !agent.error
        ? "unavailable"
        : "idle";

  const openLocation = () => {
    if (!draft.criteria?.searchId) return;
    router.push({
      pathname: "/homes/maps-details",
      params: { subscriptionId: draft.criteria.searchId },
    } as never);
  };

  if (!screen && !loading) {
    return (
      <View className="flex-1 justify-center bg-surface px-5">
        <StatusBar style="dark" />
        <EmptyBlock
          icon="searchOff"
          title="No search open"
          message={loadFailure ?? agent.error ?? "Neo could not open a search draft for you just now."}
          action={{ title: "Try again", onPress: () => { setLoading(true); void loadDraft(); } }}
        />
      </View>
    );
  }

  if (!screen) {
    return (
      <View className="flex-1 bg-surface px-5 pt-16">
        <StatusBar style="dark" />
        <Skeleton className="h-11 w-11 rounded-full" />
        <Skeleton className="mt-6 h-8 w-4/5 rounded-sm" />
        <Skeleton className="mt-4 h-24 w-full rounded-md" />
        <Skeleton className="mt-4 h-14 w-full rounded-full" />
      </View>
    );
  }

  if (step === "details") {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <DetailsStep
          values={form}
          onChange={(patch) => {
            if (patch.feeTreatment) setFeeTouched(true);
            if (patch.budgetMeaningConfirmed) agent.clearNotice();
            setForm((current) => ({ ...current, ...patch }));
          }}
          onSave={() => void saveDetails()}
          onBack={goBack}
          onOpenLocation={openLocation}
          saving={savingDetails}
          saved={detailsSaved}
          onDismissSaved={() => setDetailsSaved(false)}
          invalidRent={rentInvalid}
          rentMessage={rentInvalid ? RENT_ERROR : undefined}
          invalidUpfront={upfrontInvalid}
          upfrontMessage={upfrontInvalid ? "Enter a clear Total package amount, like 1m or 1,000,000." : undefined}
          feeChanged={feeTouched}
          error={detailsError}
          onDismissError={() => setDetailsError(undefined)}
          areaLabel={draft.criteria?.areaLabel ?? "Choose an area or drop a private pin"}
          locationDisabled={!draft.criteria?.searchId}
        />
      </View>
    );
  }

  if (step === "review") {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <ReviewStep
          criteria={draft.criteria}
          budget={draft.budget}
          alert={draft.alert}
          active={draft.status?.status === "active"}
          activating={activating}
          onActivate={() => void activate()}
          onEditDetails={openDetails}
          onToggleAlerts={toggleAlerts}
          onChangePreference={changePreference}
          error={activationError ?? agent.error}
          notice={activationNotice ?? agent.notice}
          onDismissError={() => {
            setActivationError(undefined);
            agent.clearError();
          }}
          onDismissNotice={() => {
            setActivationNotice(undefined);
            agent.clearNotice();
          }}
          onBack={goBack}
        />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <DescribeStep
        description={description}
        onChangeDescription={setDescription}
        captureState={captureState}
        chips={capturedChips(draft.criteria, draft.budget)}
        error={agent.error ?? loadFailure}
        notice={agent.clarification ? agent.notice : agent.plannerStatus?.status === "ok" ? undefined : agent.notice}
        unavailableMessage={agent.plannerStatus?.message ?? agent.notice ?? "Natural-language capture is unavailable right now."}
        onUseDescription={() => void applyDescription()}
        onFillDetails={openDetails}
        onReview={() => setStep("review")}
        onDismissError={() => {
          agent.clearError();
          setLoadFailure(undefined);
        }}
        onDismissNotice={agent.clearNotice}
        onBack={goBack}
      />
    </View>
  );
}
