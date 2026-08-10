export type MetaCommerceSetupCommand = {
  catalogOnly: boolean;
  publish: boolean;
  validateBuyerCheckoutOnly: boolean;
  publishBuyerCheckoutOnly: boolean;
  replaceBuyerCheckout: boolean;
  help: boolean;
};

const FLAGS = new Set(["--catalog-only", "--publish", "--validate-buyer-checkout", "--publish-buyer-checkout", "--replace-buyer-checkout", "--help"]);

export function parseMetaCommerceSetupCommand(argv: string[]): MetaCommerceSetupCommand {
  const duplicate = argv.find((argument, index) => argv.indexOf(argument) !== index);
  const unknown = argv.find((argument) => !FLAGS.has(argument));
  if (duplicate || unknown) throw new Error(metaCommerceSetupUsage());

  const args = new Set(argv);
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
  return { catalogOnly, publish, validateBuyerCheckoutOnly, publishBuyerCheckoutOnly, replaceBuyerCheckout, help };
}

export function metaCommerceSetupUsage(): string {
  return [
    "Usage: npm run meta:commerce:setup -- [--publish | --catalog-only | --validate-buyer-checkout | --publish-buyer-checkout | --replace-buyer-checkout]",
    "",
    "  --publish                  Upload configured Flow assets and publish them, then sync the certified catalogue.",
    "  --catalog-only             Sync only the certified Meta catalogue.",
    "  --validate-buyer-checkout  Upload and validate only the configured DRAFT buyer-checkout Flow; never publish.",
    "  --publish-buyer-checkout   Upload, validate, and publish only the configured DRAFT buyer-checkout Flow.",
    "  --replace-buyer-checkout   Create or resume one hash-named buyer-checkout replacement, validate it, and publish it.",
    "  --help                     Print this help without reading runtime configuration or contacting providers.",
  ].join("\n");
}
