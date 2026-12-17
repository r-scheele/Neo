import type { readPublicNeoProgrammePayments } from "../neo-core/programme-payment-intents";

type Payments = NonNullable<Awaited<ReturnType<typeof readPublicNeoProgrammePayments>>>;
type CheckoutFields = (slot: Payments["slots"][number], operationKey: string) => string;

export function publicCheckoutProof(credential: string, ruleKey: string, instalmentKey: string, operationKey: string) {
  return JSON.stringify([credential, ruleKey, instalmentKey, operationKey]);
}

export function renderPublicProgrammePayments(
  payments: Payments | undefined, action: string, checkoutFields: CheckoutFields, escapeHtml: (value: string) => string,
) {
  if (!payments) return "";
  const money = (amount: number) => `${payments.currency} ${(amount / 100).toLocaleString("en-NG", {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  })}`;
  return `<section aria-labelledby="programme-payments"><h2 id="programme-payments">Programme payments</h2>
    <dl><dt>Verified payments</dt><dd>${money(payments.paid)}</dd>
    <dt>Refunds</dt><dd>${money(payments.refunded)}</dd>
    ${payments.hasPlace ? `<dt>Outstanding balance</dt><dd>${money(payments.outstanding)}</dd>` : ""}</dl>
    ${payments.needsReview ? "<p>The organiser needs to review a payment before you can pay online.</p>" : ""}
    ${payments.hasPlace ? payments.slots.map((slot) => `<fieldset><legend>${escapeHtml(slot.label)}</legend>
      ${payments.needsReview ? `<p>Scheduled amount: ${money(slot.amountMinorUnits)}</p>`
        : `<p>Verified: ${money(slot.verified)} · Remaining: ${money(slot.outstanding)}</p>`}
      ${slot.dueAt ? `<p>Due ${new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(slot.dueAt))}</p>` : ""}
      ${slot.checkout ? `<form method="post" action="${action}">${checkoutFields(slot, slot.checkout.key)}
        <button>${slot.checkout.continuing ? "Continue sandbox checkout" : "Start sandbox checkout"}</button></form>` : slot.checkoutInReview ? "<p>An earlier checkout still needs a payment update.</p>" : ""}
    </fieldset>`).join("") : ""}
  </section>`;
}
