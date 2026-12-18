import type { AppDatabase } from "../shared/db";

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
  retryUpload: "If your connection drops, reopen this page to check whether your file arrived before you upload it again.",
  mixedLanguage: "Some text may appear in its original language.",
} as const;

// Draft Hausa UI copy for evaluation. Programme content can be configured separately.
const HAUSA: Record<string, string> = {
  "ui.start": "Fara rajista",
  "ui.status": "Halin rajista",
  "ui.registration": "Rajista",
  "ui.application": "Aikace-aikace",
  "ui.payment": "Biya",
  "ui.documents": "Takardu",
  "ui.chooseDocument": "Zaɓi takarda",
  "ui.uploadDocument": "Loda takarda",
  "ui.saveDraft": "Ajiye daftari",
  "ui.submitSavedDraft": "Aika daftarin da aka ajiye",
  "ui.required": "Ana buƙata",
  "ui.yes": "Eh",
  "ui.no": "A'a",
  "ui.choose": "Zaɓi",
  "ui.returnToRegistration": "Koma zuwa rajista",
  "web.Programme": "Shiri",
  "web.Programme reports": "Rahotannin shiri",
  "web.Review application change": "Duba canjin aikace-aikace",
  "web.Review application": "Duba aikace-aikace",
  "web.Search": "Nema",
  "web.Documents": "Takardu",
  "web.Applicant documents": "Takardun masu nema",
  "web.Report results": "Sakamakon rahoto",
  "web.Run report": "Nuna rahoto",
  "web.Status": "Hali",
};

type LocalePreference = { locale: string; timezone: string };

export function readNeoWorkspaceLocale(db: AppDatabase, workspaceId: string) {
  return db.queryOne<LocalePreference>("SELECT locale, timezone FROM neo_workspaces WHERE id = $1", [workspaceId]);
}

type CopyKey = keyof typeof ENGLISH;
type Values = Record<string, string>;
// Used only when the runtime reports no text direction; the likely script decides, so ha-Arab is RTL and sd-Deva is not.
const RTL_SCRIPTS = new Set(["Arab", "Hebr", "Thaa", "Syrc", "Nkoo", "Adlm", "Rohg", "Mand", "Samr", "Yezi"]);

export function interpolateRegistrationCopy(template: string, values: Values): string {
  return template.replace(/\{([a-zA-Z]+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? values[name]! : match);
}

export function workspaceWebCopy(raw?: string, preference?: LocalePreference, workspaceId?: string) {
  return registrationCopy(raw, preference, { staff: true, workspaceId });
}

export async function loadNeoWorkspaceWebCopy(db: AppDatabase, workspaceId: string, raw?: string) {
  return workspaceWebCopy(raw, await readNeoWorkspaceLocale(db, workspaceId) ?? undefined, workspaceId);
}

export function publicRegistrationCopy(raw?: string, preference?: LocalePreference, acceptLanguage?: string, workspaceId?: string) {
  return registrationCopy(raw, preference, { acceptLanguage, workspaceId });
}

function registrationCopy(raw?: string, preference?: LocalePreference,
  { staff, acceptLanguage, workspaceId }: { staff?: boolean; acceptLanguage?: string; workspaceId?: string } = {}) {
  const defaultLocale = "en-NG";
  const defaultTimeZone = "Africa/Lagos";
  let locale = defaultLocale;
  let timeZone = defaultTimeZone;
  let direction = "ltr";
  let messages: Record<string, unknown> = {};
  let fallback = false;
  let placeholder = false;
  let config;
  try {
    if (raw && raw.length > 65_536) throw new Error("Registration copy is too large.");
    config = raw ? JSON.parse(raw) : {};
    if (!config || typeof config !== "object" || Array.isArray(config)
      || (config.locale !== undefined && typeof config.locale !== "string")) {
      throw new Error("Invalid registration copy.");
    }
  } catch {
    config = {};
    fallback = !staff;
  }

  const allowHausa = workspaceId !== undefined && Array.isArray(config.draftHausaWorkspaces)
    && config.draftHausaWorkspaces.includes(workspaceId);
  const configuredLocale = staff ? undefined : config.locale;
  const browser = configuredLocale === undefined ? applicantLocale(acceptLanguage, allowHausa) : undefined;
  if (!fallback) try {
    const requested = Intl.getCanonicalLocales(configuredLocale ?? browser?.locale ?? preference?.locale ?? defaultLocale)[0];
    const language = requested?.split("-")[0];
    const catalog = config.messages;
    if (catalog && typeof catalog === "object" && !Array.isArray(catalog)) {
      // Workspace-scoped data.* keys always apply. Deployment-wide interface copy applies on English pages
      // without a locale, or when an explicit locale matches the page.
      const dataOnly = config.locale ? staff && config.locale.toLowerCase() !== requested?.toLowerCase() : language !== "en";
      messages = dataOnly ? Object.fromEntries(Object.entries(catalog).filter(([key]) => key.startsWith("data."))) : catalog;
    }
    const hasCustomCopy = Object.entries(messages).some(([key, value]) =>
      ((key.startsWith("ui.") && Object.hasOwn(ENGLISH, key.slice(3))) || key.startsWith("web.")) && typeof value === "string" && value.trim());
    if (!requested || !language || !Intl.DateTimeFormat.supportedLocalesOf([requested]).length
      || (language === "ha" ? !allowHausa : language !== "en" && !hasCustomCopy)) throw new Error("Unsupported registration language.");
    locale = requested;
    placeholder = language === "ha";
    if (staff) {
      const localeInfo = new Intl.Locale(locale) as Intl.Locale & {
        getTextInfo?: () => { direction?: string } | undefined; textInfo?: { direction?: string };
      };
      const reported = localeInfo.getTextInfo?.()?.direction ?? localeInfo.textInfo?.direction;
      direction = (reported ?? (RTL_SCRIPTS.has(localeInfo.maximize().script ?? "") ? "rtl" : "ltr")) === "rtl" ? "rtl" : "ltr";
    } else if (config.dir === "rtl") direction = "rtl";
  } catch {
    messages = {};
    fallback = true;
  }

  let timezoneFallback = false;
  const requestedZone = (staff ? undefined : config.timeZone) ?? preference?.timezone ?? defaultTimeZone;
  try {
    if (typeof requestedZone !== "string") throw new Error("Invalid time zone.");
    timeZone = new Intl.DateTimeFormat(locale, { timeZone: requestedZone }).resolvedOptions().timeZone;
  } catch {
    timezoneFallback = true;
  }

  function localized(key: string, defaultText: string, fallbackKey?: string): { value: string; englishFallback: boolean } {
    const custom = Object.hasOwn(messages, key) ? messages[key] : undefined;
    const message = typeof custom === "string" && custom.trim() ? custom
      : placeholder && Object.hasOwn(HAUSA, key) ? HAUSA[key] : undefined;
    const translated = typeof message === "string" && Boolean(message.trim());
    if (!translated && fallbackKey) return localized(fallbackKey, defaultText);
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

  const english = locale.split("-")[0] !== "en" ? "en" : undefined;
  const mixedLanguage = localized("ui.mixedLanguage", ENGLISH.mixedLanguage);
  const notices = [
    browser?.unsupported ? { value: "The requested language is unavailable. This page uses the programme language.", lang: english } : undefined,
    fallback ? { value: ENGLISH.languageFallback, lang: english } : undefined,
    ...(placeholder ? [
      { value: "Fassarorin Hausa na gwaji ne. Wasu rubutu na iya bayyana a harshensu na asali.", lang: "ha" },
      { value: "Hausa translations are draft placeholders. Some text may appear in its original language.", lang: "en" },
    ] : english ? [{ value: mixedLanguage.value, lang: mixedLanguage.englishFallback ? "en" : undefined }] : []),
    timezoneFallback ? { value: "The configured timezone is unavailable. Dates and times use Africa/Lagos.", lang: english } : undefined,
  ].filter((notice) => notice !== undefined);

  return {
    locale, direction, text, ui, localized, notices,
    localizedUi: (key: CopyKey) => localized(`ui.${key}`, ENGLISH[key]),
    web: (label: string, values?: Values) => text(`web.${label}`, label, values),
    date: (value: string) => {
      const date = new Date(value);
      return Number.isNaN(date.valueOf()) ? value : dates.format(date);
    },
    month: (value: string) => new Intl.DateTimeFormat(locale, { month: "short", year: "numeric", timeZone: "UTC" })
      .format(new Date(`${value}-01T00:00:00Z`)),
    money: (value: string | number | bigint, currency: string) => formatNeoMinorUnits(value, currency, locale),
    number: (value: number) => numbers.format(value),
  };
}


function applicantLocale(header: string | undefined, allowHausa: boolean) {
  const preferences = header?.slice(0, 512).split(",").map((part) => {
    const [tag, ...parameters] = part.trim().split(";");
    const weight = parameters.length ? /^q=(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/.exec(parameters[0]!.trim())?.[1] : "1";
    return { tag: tag?.toLowerCase(), weight: Number(weight) };
  }).filter(({ weight }) => weight > 0) ?? [];
  const locale = preferences.filter(({ tag }) => /^en(?:-[a-z]{2})?$/.test(tag ?? "")
    || (allowHausa && /^ha(?:-[a-z]{2})?$/.test(tag ?? "")))
    .sort((left, right) => right.weight - left.weight)[0]?.tag;
  return { locale, unsupported: !locale && preferences.some(({ tag }) => /^[a-z]{2,8}(?:-[a-z0-9]{2,8})*$/.test(tag ?? "")) };
}

// Use the exact integer for the whole part and localise the two minor-unit digits separately.
function formatNeoMinorUnits(value: string | number | bigint, currency: string, locale = "en-NG") {
  const units = BigInt(value);
  const whole = units / 100n;
  const cents = units % 100n;
  const format = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
  const fraction = new Intl.NumberFormat(locale, { minimumIntegerDigits: 2, useGrouping: false }).format(cents < 0n ? -cents : cents);
  const amount = format.formatToParts(whole === 0n && units < 0n ? -0 : whole)
    .map(({ type, value }) => type === "fraction" ? fraction : value).join("");
  return `${currency} ${amount}`;
}
