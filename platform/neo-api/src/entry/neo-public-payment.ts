import type { publicRegistrationCopy } from "./neo-public-registration-copy";
import type { readPublicNeoProgrammePayments } from "../neo-core/programme-payment-intents";

type Copy = ReturnType<typeof publicRegistrationCopy>;
type Payments = NonNullable<Awaited<ReturnType<typeof readPublicNeoProgrammePayments>>>;
type CheckoutFields = (slot: Payments["slots"][number], operationKey: string) => string;

export function publicCheckoutProof(credential: string, ruleKey: string, instalmentKey: string, operationKey: string) {
  return JSON.stringify([credential, ruleKey, instalmentKey, operationKey]);
}

export function renderPublicProgrammePayments(
  payments: Payments | undefined, action: string, checkoutFields: CheckoutFields,
  copy: Copy, t: Copy["ui"], label: (key: string, fallback: string) => string, escapeHtml: (value: string) => string,
) {
  if (!payments) return "";
  const amounts = new Intl.NumberFormat(copy.locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const money = (amount: number) => escapeHtml(`${payments.currency} ${amounts.format(amount / 100)}`);
  const amount = (value: number) => `<bdi>${money(value)}</bdi>`;
  return `<section aria-labelledby="programme-payments"><h2 id="programme-payments">${t("programmePayments")}</h2>
    <dl><dt>${t("verifiedPayments")}</dt><dd>${money(payments.paid)}</dd>
    <dt>${t("refunds")}</dt><dd>${money(payments.refunded)}</dd>
    ${payments.hasPlace ? `<dt>${t("outstandingBalance")}</dt><dd>${money(payments.outstanding)}</dd>` : ""}</dl>
    ${payments.needsReview ? `<p>${t("paymentReview")}</p>` : ""}
    ${payments.hasPlace ? payments.slots.map((slot) => `<fieldset><legend>${label(slot.instalmentKey ? `${slot.ruleKey}.instalment.${slot.instalmentKey}` : slot.ruleKey, slot.label)}</legend>
      ${payments.needsReview ? `<p>${t("scheduledAmount", { amount: amount(slot.amountMinorUnits) })}</p>`
        : `<p>${t("verifiedAmount", { amount: amount(slot.verified) })} · ${t("remainingAmount", { amount: amount(slot.outstanding) })}</p>`}
      ${slot.dueAt ? `<p>${t("paymentDue", { date: `<bdi>${escapeHtml(copy.date(slot.dueAt))}</bdi>` })}</p>` : ""}
      ${slot.checkout ? `<form method="post" action="${action}">${checkoutFields(slot, slot.checkout.key)}
        <button>${t(slot.checkout.continuing ? "continueCheckout" : "startCheckout")}</button></form>` : slot.checkoutInReview ? `<p>${t("checkoutReview")}</p>` : ""}
    </fieldset>`).join("") : ""}
  </section>`;
}
