import { closedBetaInviteUrl } from "../src/shared/closed-beta";
import { readEnv } from "../src/shared/env";

const url = closedBetaInviteUrl(readEnv());
if (!url) throw new Error("Closed-beta link enrollment is not configured.");
console.log(url);
