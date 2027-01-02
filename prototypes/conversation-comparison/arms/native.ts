import "../local-only";
import { decide, KEEP, line, type Choice, type Turn } from "../shared";
export function native() {
  let earlier: string[] = [];
  return { async choose(t: Turn): Promise<Choice> {
    const choice = await decide(t, earlier);
    earlier = [...earlier, line(t, choice)].slice(-KEEP);
    return choice;
  } };
}
