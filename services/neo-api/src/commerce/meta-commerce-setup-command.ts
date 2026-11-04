export type MetaCommerceSetupCommand = {
  catalogOnly: boolean;
  publish: boolean;
  validateBuyerCheckoutOnly: boolean;
  publishBuyerCheckoutOnly: boolean;
  replaceBuyerCheckout: boolean;
  confirmedEnvironment?: string;
  help: boolean;
};

const FLAGS = new Set(["--catalog-only", "--publish", "--validate-buyer-checkout", "--publish-buyer-checkout", "--replace-buyer-checkout", "--help"]);

export function parseMetaCommerceSetupCommand(argv: string[]): MetaCommerceSetupCommand {
  const normalized = argv.map((argument) => argument.startsWith("--confirm-live=") ? "--confirm-live" : argument);
  const duplicate = normalized.find((argument, index) => normalized.indexOf(argument) !== index);
  const unknown = normalized.find((argument) => !FLAGS.has(argument) && argument !== "--confirm-live");
  if (duplicate || unknown) throw new Error(metaCommerceSetupUsage());

  const args = new Set(normalized);
  const confirmedEnvironment = argv.find((argument) => argument.startsWith("--confirm-live="))?.slice("--confirm-live=".length).trim();
  if (args.has("--confirm-live") && !confirmedEnvironment) throw new Error("--confirm-live requires a non-empty environment.");
  const help = args.has("--help");
  if (help && args.size !== 1) throw new Error(metaCommerceSetupUsage());

  const catalogOnly = args.has("--catalog-only");
  const publish = args.has("--publish");
  const validateBuyerCheckoutOnly = args.has("--validate-buyer-checkout");
  const publishBuyerCheckoutOnly = args.has("--publish-buyer-checkout");
  const replaceBuyerCheckout = args.has("--replace-buyer-checkout");
  if (catalogOnly && validateBuyerCheckoutOnly) {
    throw new Error("--catalog-only and --validate-buyer-checkout cannot be combined.");
  }
  if (catalogOnly && publish) {
    throw new Error("--catalog-only and --publish cannot be combined.");
  }
  if (publish && validateBuyerCheckoutOnly) {
    throw new Error("--validate-buyer-checkout never publishes a Flow; remove --publish.");
  }
  if (publishBuyerCheckoutOnly && (catalogOnly || publish || validateBuyerCheckoutOnly || replaceBuyerCheckout)) {
    throw new Error("--publish-buyer-checkout must be used by itself.");
  }
  if (replaceBuyerCheckout && (catalogOnly || publish || validateBuyerCheckoutOnly || publishBuyerCheckoutOnly)) {
    throw new Error("--replace-buyer-checkout must be used by itself.");
  }
  if (args.has("--confirm-live") && !replaceBuyerCheckout) throw new Error("--confirm-live is only valid with --replace-buyer-checkout.");
  return { catalogOnly, publish, validateBuyerCheckoutOnly, publishBuyerCheckoutOnly, replaceBuyerCheckout, confirmedEnvironment, help };
}

export function assertBuyerCheckoutReplacementAuthorization(input: {
  appEnv: string;
  providerEnvironment?: string;
  confirmedEnvironment?: string;
}): void {
  if (input.appEnv !== "production") return;
  const environment = input.providerEnvironment?.trim();
  if (!environment) throw new Error("Production buyer-checkout replacement requires PROVIDER_CERTIFICATION_ENVIRONMENT.");
  if (input.confirmedEnvironment !== environment) {
    throw new Error(`--confirm-live must exactly match ${environment} for production buyer-checkout replacement.`);
  }
}

export function metaCommerceSetupUsage(): string {
  return [
    "Usage: npm run meta:commerce:setup -- [--publish | --catalog-only | --validate-buyer-checkout | --publish-buyer-checkout | --replace-buyer-checkout [--confirm-live=<environment>]]",
    "",
    "  --publish                  Upload configured Flow assets and publish them, then sync the certified catalogue.",
    "  --catalog-only             Sync only the certified Meta catalogue.",
    "  --validate-buyer-checkout  Upload and validate only the configured DRAFT buyer-checkout Flow; never publish.",
    "  --publish-buyer-checkout   Upload, validate, and publish only the configured DRAFT buyer-checkout Flow.",
    "  --replace-buyer-checkout   Create or resume one hash-named buyer-checkout replacement, validate it, and publish it. Production requires --confirm-live.",
    "  --help                     Print this help without reading runtime configuration or contacting providers.",
  ].join("\n");
}
