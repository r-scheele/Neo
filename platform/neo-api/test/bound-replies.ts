import type { PresentationOffer } from "../src/shared/presentation";

/**
 * Commerce swaps ids that name no record for engine control ids. This reads each one back to the reply its stored
 * offer resolves to, so a test can still check what a row or button does. Other ids pass through unchanged.
 */
export function boundReplies(session: { metadata?: unknown }, ids: ReadonlyArray<string | undefined>): unknown[] {
  const offer = (session.metadata as { presentation?: { choiceOffer?: PresentationOffer } } | undefined)?.presentation?.choiceOffer;
  return ids.map((id) => {
    const control = offer?.controls.find((candidate) => candidate.controlId === id);
    return control?.kind === "choice" ? offer!.interaction.choices[control.choiceIndex]!.action.args.reply : id;
  });
}
