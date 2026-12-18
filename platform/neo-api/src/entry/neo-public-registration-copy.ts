const ENGLISH = {
  start: "Start registration",
  unavailable: "Registration unavailable",
  checkLink: "Check the link or request a new one.",
  forbidden: "Registration action unavailable",
  refresh: "Refresh your registration page and try again.",
  chooseDocument: "Choose a document",
  supportedDocument: "Choose a supported document",
  returnToRegistration: "Return to registration",
  uploadFailed: "Document upload could not finish",
  uploadUnavailable: "Document upload unavailable",
  contactOrganiserToUpload: "Contact the programme organiser to upload your document.",
  tryLater: "Try again later.",
  status: "Registration status",
  application: "Application",
  payment: "Payment",
  programmePayments: "Programme payments",
  verifiedPayments: "Verified payments",
  refunds: "Refunds",
  outstandingBalance: "Outstanding balance",
  paymentReview: "The organiser needs to review a payment before you can pay online.",
  scheduledAmount: "Scheduled amount: {amount}",
  verifiedAmount: "Verified: {amount}",
  remainingAmount: "Remaining: {amount}",
  paymentDue: "Due {date}",
  continueCheckout: "Continue sandbox checkout",
  startCheckout: "Start sandbox checkout",
  checkoutReview: "An earlier checkout still needs a payment update.",
  sandboxCheckout: "Sandbox checkout",
  testCheckout: "This is a test checkout. No real payment is due here.",
  openSandbox: "Open Paystack sandbox",
  backToStatus: "Back to registration status",
  checkoutUnavailable: "Sandbox checkout unavailable",
  checkPayment: "Return to your registration status and check the payment details before trying again.",
  submittedAt: "Submitted on",
  registration: "Registration",
  latestRevision: "Open the latest revision and try again.",
  replaceDocuments: "Replace requested documents",
  submitReplacement: "Submit replacement",
  checkAnswers: "Check your answers",
  submissionUnavailable: "Registration temporarily unavailable",
  contactOrganiser: "Contact the programme organiser to submit your registration.",
  draftChanged: "Draft changed",
  latestDraft: "Open the latest draft and try again.",
  documents: "Documents",
  uploadTemporarilyUnavailable: "Document upload is temporarily unavailable.",
  required: "Required",
  fileFor: "Choose file for {label}",
  fileLimit: "{formats} · Up to {bytes} bytes",
  replaceDocument: "Replace document",
  uploadDocument: "Upload document",
  entry: "Entry {number}",
  saveDraft: "Save draft",
  submitSavedDraft: "Submit saved draft",
  calculated: "Calculated from your answers",
  yes: "Yes",
  no: "No",
  choose: "Choose",
  requiredToSubmit: "Required to submit",
  lowData: "Low-data page. Uploading files uses more data.",
  saveHelp: "Save your answers before submitting. If you lose your connection, reopen this page to continue from your last saved draft.",
  answersNotSaved: "Your latest answers were not saved.",
  uploadError: "{detail}",
  languageFallback: "The configured language is unavailable. This page uses English.",
  saveBeforeUpload: "Save any changes to your answers before uploading a file.",
  mixedLanguage: "Some text may appear in its original language.",
} as const;

type CopyKey = keyof typeof ENGLISH;
type Values = Record<string, string>;

export function interpolateRegistrationCopy(template: string, values: Values): string {
  return template.replace(/\{([a-zA-Z]+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? values[name]! : match);
}

export function publicRegistrationCopy(raw?: string) {
  const defaultLocale = "en-NG";
  const defaultTimeZone = "Africa/Lagos";
  let locale = defaultLocale;
  let timeZone = defaultTimeZone;
  let direction = "ltr";
  let messages: Record<string, unknown> = {};
  let fallback = false;

  if (raw) {
    try {
      if (raw.length > 65_536) throw new Error("Registration copy is too large.");
      const config = JSON.parse(raw);
      if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid registration copy.");
      if ((config.locale !== undefined && typeof config.locale !== "string")
        || (config.timeZone !== undefined && typeof config.timeZone !== "string")) throw new Error("Invalid registration locale or timezone.");
      const requested = Intl.getCanonicalLocales(config.locale ?? defaultLocale)[0];
      const catalog = config.messages;
      if (catalog && typeof catalog === "object" && !Array.isArray(catalog)) messages = catalog;
      if (!requested || !Intl.DateTimeFormat.supportedLocalesOf([requested]).length
        || (!requested.toLowerCase().startsWith("en-") && requested !== "en"
          && !Object.keys(ENGLISH).some((key) => {
            const entry = messages[`ui.${key}`];
            return typeof entry === "string" && entry.trim();
          }))) {
        throw new Error("Unsupported registration language.");
      }
      new Intl.DateTimeFormat(requested, { timeZone: config.timeZone ?? defaultTimeZone });
      if (config.timeZone) timeZone = config.timeZone;
      locale = requested;
      if (config.dir === "rtl") direction = "rtl";
    } catch {
      messages = {};
      fallback = true;
    }
  }

  function localized(key: string, defaultText: string) {
    const message = Object.hasOwn(messages, key) ? messages[key] : undefined;
    const translated = typeof message === "string" && Boolean(message.trim());
    const template = translated ? message : defaultText;
    return {
      value: template,
      englishFallback: !translated && locale.split("-")[0] !== "en",
    };
  }

  const text = (key: string, defaultText: string, values: Values = {}) =>
    interpolateRegistrationCopy(localized(key, defaultText).value, values);
  const ui = (key: CopyKey, values?: Values) => text(`ui.${key}`, ENGLISH[key], values);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone });
  const numbers = new Intl.NumberFormat(locale);

  return {
    locale, direction, text, ui, localized,
    localizedUi: (key: CopyKey) => localized(`ui.${key}`, ENGLISH[key]),
    disclosure: fallback ? ENGLISH.languageFallback : locale.split("-")[0] !== "en" ? ui("mixedLanguage") : undefined,
    date: (value: string) => dates.format(new Date(value)),
    number: (value: number) => numbers.format(value),
  };
}
