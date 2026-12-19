import assert from "node:assert/strict";
import test from "node:test";
import { renderNeoReviewAnswers } from "../src/entry/neo-programme-reviews";

test("review cards show lists, repeated rows and sections as readable escaped text", () => {
  const html = renderNeoReviewAnswers({
    preferred_positions: ["Goalkeeper", "Defender"],
    empty_choice: [],
    mixed_choice: ["Other", { note: "<kit>" }, false],
    team_details: { team_name: "<Garki> Rangers", kit_colours: ["Green", "White"], under_eighteen: false },
    $form_rows: {
      players: [{ player_name: "Ada & Co", jersey_number: 7 }, { player_name: "Bola", jersey_number: null }],
    },
  });
  assert.match(html, /<dt>Preferred positions<\/dt><dd>Goalkeeper, Defender<\/dd>/);
  assert.match(html, /<dt>Empty choice<\/dt><dd>—<\/dd>/);
  assert.match(html, /<dt>Mixed choice<\/dt><dd>Other, \{&quot;note&quot;:&quot;&lt;kit&gt;&quot;\}, No<\/dd>/);
  assert.match(html, /<h3>Team details<\/h3>/);
  assert.match(html, /<dt>Team name<\/dt><dd>&lt;Garki&gt; Rangers<\/dd>/);
  assert.match(html, /<dt>Kit colours<\/dt><dd>Green, White<\/dd>/);
  assert.match(html, /<dt>Under eighteen<\/dt><dd>No<\/dd>/);
  assert.match(html, /<h3>Players · 2<\/h3>/);
  assert.match(html, /<th scope="col">Player name<\/th><th scope="col">Jersey number<\/th>/);
  assert.match(html, /<td>Ada &amp; Co<\/td><td>7<\/td>/);
  assert.match(html, /<td>Bola<\/td><td>—<\/td>/);
  assert.doesNotMatch(html, /<Garki>|\$form_rows|\[object Object\]/);
});

test("review cards say when nothing was submitted", () => {
  assert.equal(renderNeoReviewAnswers({}), "<p>No answers were submitted.</p>");
});
