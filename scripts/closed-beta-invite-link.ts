import { closedBetaInviteUrl } from "../src/closed-beta";
import { readEnv } from "../src/env";

const url = closedBetaInviteUrl(readEnv());
if (!url) throw new Error("Closed-beta link enrollment is not configured.");
console.log(url);
