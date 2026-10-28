# Neo Homes — the complete, no-questions design prompt (all pages)

This supersedes the earlier page brief for hand-off. It is written so a designer or a UI-generation
model can produce every screen **without asking a single follow-up question**: every decision,
measurement, label, state and restriction is answered below.

**How to use.** Paste §1 (master prompt) and §2 (decisions) once, then paste the page blocks in §4
in batches of 6. §3 is the component contract. §5 is the acceptance checklist. Do not add screens,
features, numbers, people or copy that is not in this document.

---

## 1. Master prompt (paste first)

```text
Design the complete Neo Homes mobile app, light mode only, iPhone portrait 390 × 844 pt at 3×.
Neo is apartment discovery and private introductions for Nigeria (Abuja/Lagos first): a renter
describes what they need, reviews it, sees only relevant apartments, and shares contact only after
both sides agree. A mover or authorised agent can create, review, publish and withdraw a listing.
Optional one-off urgency passes make a member's own alerts faster. A renter can request an agent to
inspect a home with dated photos. Authorised staff moderate listings and abuse, manage passes, read
audit history, see performance and control testers/launch.

It is NOT a booking, hotel or holiday-rental app. There are no nightly prices, calendars, stays,
tourist imagery, ratings, reviews, testimonials, user counts, awards, guarantees or urgency theatre.
There are no card fields in the app. Nobody is shown an exact address or contact until both sides
agree. Nothing in a notification preview contains an address or a phone number.

Visual language: ink #0B0B1A type on #FFFFFF, one warm yellow #FFC629 primary action, soft lavender
#C9B4FF for secondary emphasis and icon tiles, 4 pt spacing grid, 20 pt gutters, 16 pt card radius,
12 pt fields, pill buttons, restrained shadows. Plus Jakarta Sans only. One yellow button per
viewport. Status colour always pairs with a word and an icon. No gradients except photo scrims, no
glassmorphism except the native iOS tab bar, no emoji, no decorative illustration except a single
restrained line icon in empty states.

Photography: real, warm, lived-in West African urban apartments — plaster, louvres, tiles, ceiling
fans, plants, daylight, honest imperfections. No people. No pools, beaches, resorts, hotel lobbies,
chalets or stock "luxury" interiors.

Deliver every frame listed in section 4, in the order listed, with every state listed for that
frame, as a named Figma frame and a 3× PNG. Do not ask questions: every decision, label, state and
restriction is answered in sections 2 and 4. Use the exact copy provided. Never truncate a primary
button label; wrap body copy. If a line does not fit, reduce one step on the supplied type ramp and
note it — never invent shorter copy.
```

---

## 2. Every decision, answered (do not ask)

| # | Question | Answer |
| --- | --- | --- |
| 1 | Platform and size | iOS portrait, 390 × 844 pt, 3× export, status bar 9:41, safe areas top 59 / bottom 34. No device frame. |
| 2 | Android / tablet / web | Android may reuse the same layout at 412 × 915; no tablet layout; web is not a design target. |
| 3 | Dark mode | None. Light mode only. |
| 4 | Language | English (Nigerian English), sentence case, second person. No RTL, no localization in scope. |
| 5 | Font | Plus Jakarta Sans Regular/Medium/SemiBold/Bold. It is OFL; use it, do not substitute. |
| 6 | Type scale | Display 56/56/−1; Jumbo 52/47/−2; Hero 44/42/−1.5; Headline 40/40/−1.5; Heading 28/34/−0.5; Card title 18/19/−0.3; Title 20/26; Body 16/24; Lead 16/20; Label 15/20; Button 17/22 SemiBold; Caption 14/20; Footnote 12/16. |
| 7 | Currency | Nigerian naira, `₦`, no decimals, thousands separators: `₦3,500,000 annual`, `₦1,500 one-off`. |
| 8 | Dates and times | `28 Oct 2026`, `until 27 Oct 2026 at 11:03`, `22h 15m left`, `2h ago`. Never `28/10/26`. |
| 9 | Counts | `1 search`, `3 matches`, `0 listings`. Singular/plural handled. |
| 10 | Logo | Use `neo-mark.png` only (the multicolour N). Never place a separate "Neo" wordmark beside it. Clear space = half the mark. |
| 11 | Icons | SF Symbols-equivalent 24 pt, 1.8 pt stroke, round caps; filled only for the selected tab. Custom: ticket (pass), clipboard-check (inspection). |
| 12 | Photography | Licensed; interiors/exteriors/surroundings only; no people, no text, no logos, no hotel/resort/beach/pool. Warm neutral grade. |
| 13 | Missing media | Muted `#F4F5F7` block, centered image icon, caption “Photos not approved yet.” Never substitute stock imagery for real listing media. |
| 14 | Maps | OpenStreetMap light style, no Google/Apple branding beyond attribution, lavender pin, area-only view. Exact pin is never shown in renter screens. |
| 15 | Ratings, reviews, stars, testimonials | None. Do not add. “Verified by Neo” only where the product actually verified something (inspection agents). |
| 16 | User counts, press, awards | None. Do not add. |
| 17 | Sample identity | Amina, canonical participant `•••• 0071`. Listing examples: 2-bedroom flat, Gwarinpa, Abuja, ₦3,500,000 annual, available 28 Oct 2026. Pass example: 24-hour instant alerts, ₦1,500 one-off. Agent example: “Neo Homes verified agent”. No real people or companies. |
| 18 | Privacy in UI | Exact addresses and phone numbers never appear in renter-facing screens, list rows, notifications or previews. Mask phone as `•••• 0071`. |
| 19 | Contact sharing | Only after both sides agree. Copy must say so wherever contact could be implied. |
| 20 | Alerts consent | Per search, explicit, revocable. No pre-ticked consent. |
| 21 | Payments | Only urgency passes. No card fields, no wallet UI, no cart, no commerce checkout. Provider is external; the app shows status only. |
| 22 | Pass claims | One-off, no auto-renew, never changes relevance. Show the exact benefit effect: no 30-minute wait, ahead in the alert queue, extra active searches. |
| 23 | Inspection | Quote and time reviewed before booking; dated photos and condition notes; 48-hour dispute; cancellation fee shown before cancelling. |
| 24 | Staff screens | Included, same tokens, denser, no photography, persistent “Staff only” badge. Never reachable by a non-staff design path. |
| 25 | Legacy screens | Do not design the old Roam stay/book/ask/policies screens. Mark them “retire” in hand-off. |
| 26 | Navigation | Native iOS tab bar: Home, Search, Visits, Profile. Homes flows push over the tabs. Back is a 44 pt circular outline button top-left. |
| 27 | Home actions | Six yellow stack buttons in this order: Find an apartment, Your listings, Connections, Alerts and privacy, Access passes, Inspections. Staff tools appears only for staff. |
| 28 | Primary action | Exactly one yellow fill per viewport (tab tint excluded). Everything else is white/bordered or text. |
| 29 | Destructive actions | Danger text `#E03A45`; always a confirmation sheet with a reason where the domain requires one. |
| 30 | Forms | Label 15 above, 56 pt field, 12 radius, 1 px `#E5E7EB`; focus 1.5 pt ink; error danger border + 14 pt message. Helper text is optional but never omitted for money/privacy fields. |
| 31 | OTP | Six 48–64 pt cells, one hidden input, paste and one-time-code aware, auto-advance, invalid state red-tinted, 30 s resend with countdown, “Use another number”. |
| 32 | Buttons | 56 pt, pill, label 17 SemiBold, optional trailing 20 pt arrow. Disabled 40% opacity; loading replaces label with a spinner and keeps width. |
| 33 | Cards | White, 16 radius, 20 padding, 1 px border or `0 1px 2px rgba(11,11,26,.05)`. Never nest more than one level. |
| 34 | Lists | 56–64 pt rows, 20 pt icon tile, 1 px inset divider, chevron right. No swipe actions in the base designs. |
| 35 | Empty states | Centered, icon tile 56, title 20, one sentence, one action, max width 300. |
| 36 | Loading | Skeleton shaped like the real content. No full-screen spinner except the auth submit button. |
| 37 | Errors | Inline soft-danger alert above content: cause, meaning, next step. Never “Oops”. Never a dead end. |
| 38 | Refresh | Pull-to-refresh keeps old content; failure shows a dismissible danger alert. |
| 39 | Permissions | Rationale card first, primary “Allow”, secondary “Not now”; if denied, a path to Settings. The app works without notifications. |
| 40 | Motion | Press 0.97 / 120 ms; sheet 320 ms spring; skeleton 1.2 s; no tab-switch animation; Reduce Motion → static skeletons, fade sheets. |
| 41 | Accessibility | 4.5:1 body contrast, 3:1 large text; 44 × 44 targets; every icon labelled; 120% Dynamic Type without clipping; colour never the only signal. |
| 42 | Text behaviour | Wrap body copy; 2-line clamp list titles; never truncate a CTA. If copy overflows, step down one type size and note it. |
| 43 | Deliverables | One Figma frame per `module/page/state`, 3× PNG, sRGB, named exactly as in §4; annotations: primary action, state, copy source. |
| 44 | What not to add | No extra tabs, FABs, badges, ratings, filters not listed, maps pins, prices, discounts, referral blocks, chat bubbles, “AI” labels, loading percentages, fake delays. |
| 45 | When a page has no data | Use the exact empty-state copy in §4; do not invent sample rows to fill space. Designers may show both empty and populated variants when §4 asks for both. |
| 46 | Error copy source | Use the exact strings in §4; do not paraphrase. |
| 47 | Status vocabulary | Draft, Active, Paused, Expired, Completed, Published, Withdrawn, Rejected, Interested, Awaiting approval, Introduced, Declined, Withdrawn, Paid, Refunded, Failed, Requested, Agent assigned, Visit scheduled, Report ready, Disputed, Cancelled. |
| 48 | Staff data | Use fictional but realistic records; no real personal data. Mask phones. |
| 49 | Web preview | Not designed; the iOS layout is the reference. |
| 50 | Final test | Every screen answers: what is the one action, what does the user know now, what can they not see (privacy), and what happens on error/empty. |

---

## 3. Component contract (fixed)

- **Primary button** 56, yellow, ink label, arrow optional. **Secondary** white + border. **Text** ink or danger.
- **Field** label 15, 56 pt, icon optional left, helper 14 below. **Textarea** min 96 pt, 12 radius.
- **Status pill** 28 pt tall, 8 radius, dot/icon + 14 label, soft tint (success/attention/danger/neutral).
- **Segmented control** 3 items max, 44 pt, ink selected underline or soft pill.
- **Stat tile** number 22 Bold, label 12 Caption, dividers 1 px.
- **Bottom sheet** 24 top radius, 36 × 5 grabber, scrim 45%, detents content/half.
- **Alert** 16 radius soft tint, 20 icon, title 16 SemiBold, body 14, optional action.
- **Timeline** 24 pt nodes, 2 px connector, done ink, current lavender, future border.
- **Map** 16:10 or full-bleed, attribution bottom-right 10 pt, lavender pin 32, no labels of exact address.

---

## 4. Every page

Format: **Frame | Purpose | Layout | Copy | States | Never**.

### A. Entry and identity

#### A1 `entry/splash`
- **Purpose:** brand hold while session restores.
- **Layout:** full-bleed `#0B0B1A`; 72 pt mark centered at 45% height; nothing else.
- **Copy:** none.
- **States:** static.
- **Never:** spinner, tagline, version text.

#### A2 `onboarding/private`
- **Purpose:** promise of private discovery.
- **Layout:** full-bleed photo top; white sheet from 58% height, 24 top radius; mark 28 top-left over photo; “Skip” glass pill top-right; 3 dots above headline; headline 44/42; body 16/20 muted; primary “Get started →”; secondary “Sign in”.
- **Copy:** “Find your next apartment.” / “Discover apartments that fit your needs, with your details kept private.” / Get started / Sign in / Skip.
- **States:** default.
- **Never:** hotel/beach imagery, multiple CTAs of equal weight.

#### A3 `onboarding/words`
- **Layout:** ink background; mark + wordmark lockup 64 centered at 22%; 3 dots; white hero; lavender-tinted body; same buttons.
- **Copy:** “Your search, in your words.” / “Share your budget, area and apartment needs to find relevant homes.”
- **Never:** illustration, phone mockup.

#### A4 `onboarding/consent`
- **Layout:** same shell as A3.
- **Copy:** “Connect on your terms.” / “Show interest in a home. Contact details are shared only after both people agree.”
- **Never:** hearts, chat bubbles, avatars.

#### A5 `auth/sign-in`
- **Layout:** back circle top-left, mark top-right; headline 40 broken “Welcome to / Neo”; body max 280; field “WhatsApp number” with chat icon and `0803 000 0000`; primary “Send code →”; footer “First time on Neo? Start on WhatsApp”.
- **Copy:** as above plus “Sign in with the same WhatsApp number you use with Neo. Your searches, listings and matches come with you.”
- **States:** default, focused, disabled while sending, invalid phone (`Enter a valid Nigerian WhatsApp number.`), network (`Neo is not reachable right now. Please try again.`), rate limit (`Wait a moment before requesting another code.`).
- **Never:** password field, Google/Apple buttons, country picker.

#### A6 `auth/verify`
- **Layout:** same header; headline “Enter your / code”; body with masked phone; label “Verification code”; six cells; resend row “Didn’t get it? Resend in 28s”; primary “Verify and continue →”; footer “Wrong number? Use another number”.
- **Copy:** “We sent a 6-digit code to •••• 0071. Enter it here to open your Neo account.”
- **States:** empty (one cell focused lavender), partial, wrong code (cells danger-soft, message `That code isn't right. Check the message and try again.`), expired (`That code expired. Request a new one.`), resending (button spinner), resend cooldown (muted countdown, not a link), verifying.
- **Never:** six separate visible inputs with six keyboards, paste blocked, code visible in a notification.

#### A7 `auth/protected-route`
- **Purpose:** deep link while signed out.
- **Layout:** same onboarding surface; optional inline info card “Sign in to open that part of Neo.” + primary Sign in.
- **States:** default.
- **Never:** flash of protected content, error page with stack trace.

### B. Tabs and account

#### B1 `home/index`
- **Layout:** mark left + 44 avatar right; greeting 16; “Your Homes” jumbo; one-line promise; six yellow 56 buttons 12 apart; 3-up stats with dividers; “Saved searches” section with active search card; “Recent matches” 1–2 cards; “Your listings” one row; each section has “See all”.
- **Copy:** “Hey, Amina” (or “Hey there”), “Your Homes”, “The same account you use on WhatsApp, with the searches, listings and matches you already have.”; buttons as listed; stats Searches/Listings/Matches.
- **States:** loading (avatar + stat skeletons + 2 card skeletons), populated, empty (one card), refresh error alert.
- **Never:** photos on Home, promotional banners, red notification dots without a meaning.

#### B2 `search/hub`
- **Layout:** mark + status line `1 search · 1 active`; three bordered cards (Find an apartment, List an apartment, Help) with 44 lavender icon tile, title, caption, small secondary button; then “My searches”, “My matches” secondary buttons.
- **Copy:** captions from §2 examples; empty status “Apartments, without the noise.”
- **States:** loading, error, empty (“Nothing to show yet” + “Your Neo account is ready. Start a search to see it here.”), populated.
- **Never:** a fourth card, a promo card, a map.

#### B3 `visits/index`
- **Layout:** jumbo “Visits”; body “Visits you arrange with a lister or an inspection agent appear here.”; empty state calendar icon + “No visits yet” + secondary “Find an apartment”; list rows with date block, area-only address, status pill.
- **States:** empty, list, loading, error.
- **Never:** call them trips/bookings, show prices.

#### B4 `profile/index`
- **Layout:** mark + gear; 88 avatar; name 28; “Neo member”; masked phone; 3 stats; grouped rows Account (Personal info), Support (Notifications, Help & support, Privacy); signed-in note; danger “Sign out” at bottom.
- **Copy:** “Signed in with WhatsApp” + “•••• 0071 is the Neo participant behind this account. Searches, listings, matches and visits are the same ones you created on WhatsApp.”
- **States:** default, no name (“Your profile”), refresh, sign-out error.
- **Never:** follower counts, settings unrelated to the app.

#### B5 `profile/personal-info`
- **Layout:** back; title; fields First name, Last name, Location; disabled Email with helper “Email changes aren’t available in Neo yet.”; sticky Save.
- **Copy:** “Add your first name to save.”
- **States:** pristine, dirty, saving, saved, validation error, backend error.
- **Never:** password change, avatar upload here.

#### B6 `account/coming-soon`
- **Layout:** icon tile, “Coming soon”, one sentence, secondary “Back to profile”.
- **Copy:** “This part of Neo isn’t open yet. Your Homes account still works.”
- **Never:** fake toggles.

### C. Search and discovery

#### C1 `search/create`
- **Layout:** back; caption “New search”; title “Describe your ideal apartment”; helper “In your own words. Neo will turn it into details you can review.”; multiline field 96 pt with example; primary “Use this description”; secondary “Fill in the details”; captured chip card.
- **Copy:** example placeholder “Two-bedroom flat around Gwarinpa, nothing pass ₦4m a year”; captured card “Captured by Neo. Review the details before activation.” + “Review search”.
- **States:** empty, typing, parsing skeleton chips, captured, capture unavailable (inline info, manual path), error.
- **Never:** an “AI” badge, streaming text, fake progress.

#### C2 `search/details`
- **Layout:** title “What you are looking for”; fields Apartment type, Area, Move-in date; “Budget and fees” section: rent amount with ₦, period segmented Monthly/Annual, upfront cash optional, fees segmented “Rent plus disclosed fees / Rent only”; row “Location and distance” chevron; primary Save.
- **States:** empty, partial, invalid amount (danger), saving, saved.
- **Never:** slider-only budget, hidden fees.

#### C3 `search/review`
- **Layout:** title “Review your search”; summary card rows (type, area, move-in, annual budget, rent limit, upfront limit, fees); “Edit details”; “Match alerts” consent block; primary “Activate search”; footnote.
- **Copy:** rows as above; footnote “Activating starts ordinary, relevant matching. You can pause or delete any time.”
- **States:** ready, missing fields (attention rows + disabled CTA), activating, error, already active.
- **Never:** pre-checked consent, auto-activation.

#### C4 `search/searches`
- **Layout:** title “My searches”; status line; cards with status pill, type/area, rent limit, move-in, updated; actions Pause, “I found somewhere”, Delete; draft card “Continue this search”; primary “Start another search”.
- **States:** loading, empty (“No searches yet”), active, paused, completed, deleted confirmation.
- **Never:** swipe-to-delete only; delete without confirmation.

#### C5 `search/location`
- **Layout:** title “Location and distance”; public area row; private pin row with map thumbnail; distance chips 1/3/5/10 km; travel mode Driving/Walking/Transit; max travel time; explainer “Straight-line distance vs real route time”; Save; Clear.
- **Picker:** full map, lavender draggable pin, sheet with radius and “Use this location”.
- **States:** loading config, no pin, saved, saving, provider unavailable (“Real route time is unavailable from this provider.”), malformed provider, error.
- **Never:** exact address text, red pin, “guaranteed travel time”.

#### C6 `search/matches`
- **Layout:** title “My matches”; subtitle “Only apartments that meet your confirmed search. Exact addresses and contacts stay private.”; search filter + sort; match cards 4:5 photo, price, type + area, availability, distance when known; primary “Apartment details”; quiet “Not for me”; expandable “Why this matches” with four checks.
- **Copy examples:** the four match explanations from the app.
- **States:** loading, empty (“No matches yet” + “No apartments match your active searches yet.”), no active search, interested, error.
- **Never:** irrelevant “recommended” cards, ratings, “hot” badges.

#### C7 `search/match-detail`
- **Layout:** pushed page; hero 16:10; type/area; price; “Why this matches” checklist; cost breakdown; location card; primary “I’m interested”; secondary “Not for me”; consent footnote.
- **States:** default, unapproved media placeholder, stale listing (“This apartment is not available.”), error.
- **Never:** contact details, exact address.

#### C8 `search/apartment`
- **Layout:** full-bleed 16:10 gallery with dots; glass back; content: type + area 28, price 24, availability; privacy lock line; costs card; amenity chips; location card (area map, withholding line); distance segmented with durations and “Refresh travel evidence”; media; sticky “I’m interested” + “Save”.
- **Copy:** “The exact location is withheld. The pin you see marks an area, not the address.”; “Costs are supplier-reported”.
- **States:** loading, no media, no travel evidence, provider error, saved, interested.
- **Never:** exact address, contact, “book now”, nightly price.

#### C9 `search/interest-confirm`
- **Layout:** bottom sheet: “Send interest?”; summary card; “What you are agreeing to” two bullets; review window; primary “Send interest”; secondary “Not now”.
- **Copy:** “Sending interest shares your contact details only if the person moving out agrees in return.”; “This review is open until 11:21.”
- **States:** default, sending, expired (“Review again”), error.
- **Never:** auto-share contact, “instant chat”.

#### C10 `search/interest-status`
- **Layout:** title “Request sent”; success icon; body; timeline Sent → Awaiting approval → Introduction; summary; secondary “Withdraw interest”; text “Back to your requests”.
- **States:** sent, awaiting, introduced (contact card), declined, withdrawn, expired.
- **Never:** show contact before introduced; show the lister’s private data.

#### C11 `connections/index`
- **Layout:** title “Requests and introductions”; segmented My requests / Interested people / Connections; cards/rows per segment; lister rows have Review/Decline.
- **Copy:** empty per segment (“No requests yet”, “When you send interest in an apartment, you can follow it here.”).
- **States:** loading, empty (per segment), rows, error.
- **Never:** chat, read receipts, online status.

#### C12 `connections/review`
- **Layout:** title “Request about your listing”; summary; person row (initials only until consent); actions “Share contact details” primary, “Decline” secondary; status once decided; “You both agreed. Contact details shared”.
- **States:** pending, shared, declined, withdrawn by seeker, expired.
- **Never:** reveal seeker contact before you approve; reveal search details.

### D. Listings

#### D1 `listings/index`
- **Layout:** title “My listings”; subtitle “Drafts stay private. Published homes can be withdrawn at any time.”; primary “List an apartment”; rows status pill, type, area, rent, media count, updated.
- **Copy:** empty “No listings yet” + “List the apartment you are moving out of, or one you represent as an agent. You can stop and finish later.”
- **States:** loading, empty, mixed, refresh error.
- **Never:** public views count if not real.

#### D2 `listings/draft`
- **Layout:** title “Draft”; status pill; type/area; rent; availability; fees row; media row; private-location row; primary “Edit the listing”; danger text “Delete draft”.
- **States:** incomplete, complete, saving, error, deleted confirmation.
- **Never:** publish directly from draft without review.

#### D3–D11 `listings/setup-1…9`
Shared shell: “Step N of 9”, 9-segment progress, back, title, helper, fields, primary “Save and continue”, secondary “Save and finish later”, footnote “Your draft is private.”
1. **Who is listing** — two selectable cards “I’m moving out” / “I’m an agent”; agency field when agent.
2. **Apartment type** — field + chips Studio, 1 bedroom, 2 bedroom, Duplex, Self-contained.
3. **Rent** — ₦ field, Monthly/Annual, helper that fees are separate.
4. **Other fees** — fee rows (label, amount, cadence, due timing), “Add another fee”, decisive “No other fees” toggle.
5. **Availability** — date field + “Available now”.
6. **Public area** — field + area chips; helper “Renters see this. Never an exact address.”
7. **Exact location** — private pin map, current-location, search; helper about inspection only.
8. **Photos and walkthrough** — media grid by class (interior, walkthrough, exterior, surroundings), add/reorder/remove, progress, permission states.
9. **Review** — summary with per-section Edit; primary “Review and publish”.
- **States each:** empty, filled, validation, saving, permission denied, upload failed, offline.
- **Never:** publish before step 9; exact address in public area; auto-approve media.

#### D12 `listings/review`
- **Layout:** title “Review your listing”; preview card; correction list with checks; primary “Publish listing”; secondary “Keep private”; footnote.
- **Copy:** “Everything is filled in. Check the listing once more before it goes live.” / “Some details are still missing. Fill them in before you publish.”
- **States:** ready, missing fields + jump links, stale (“Review again”), publishing, error, already published.
- **Never:** publish without explicit reviewed confirmation.

#### D13 `listings/publish-confirm`
- **Layout:** sheet “Publish this listing?”; exact reviewed summary; checkbox “I reviewed these details”; primary disabled until checked “Publish listing”; secondary “Keep private”.
- **States:** unchecked, checked, publishing, success (“View listing”), failure.
- **Never:** pre-checked box, one-tap publish.

#### D14 `listings/published`
- **Layout:** hero/placeholder; Published pill; price; area; availability; media; “Live for matching”; secondary “Withdraw listing”; text “Edit details”.
- **Withdraw sheet:** “Withdraw this listing?” / “It will stop appearing in matches. This cannot be undone.” / danger “Withdraw” / “Keep it live”.
- **States:** live, withdrawn, expired, rejected (reason), withdrawing, error.
- **Never:** hide withdrawal.

#### D15 `listings/media-permission`
- **Layout:** sheet with sources Camera / Photo library / Files; rationale card; primary “Allow access”; secondary “Not now”; denied state with “Open Settings”.
- **Copy:** “Allow Neo to select apartment photos, videos and private inspection evidence.” / “Neo only uses media you choose. Draft media stays private.”
- **States:** rationale, allowed, denied, uploading (progress/cancel), failed (retry/remove).
- **Never:** black permission wall.

#### D16 `listings/location`
- **Layout:** map + private pin; title “Pin the exact home”; helper; public area field; Save.
- **States:** no pin, pin set, saving, error.
- **Never:** show this pin to renters.

### E. Privacy and safety

#### E1 `privacy/hub`
- **Layout:** title “Your Homes”; rows Notification settings, Match alerts, Privacy and deletion, Help and guidance with one-line descriptions; “Recent alerts” 1–3 + See all; “Something wrong” + “Report an apartment”.
- **States:** loading, empty alerts, unread dot, error.
- **Never:** settings that don’t exist.

#### E2 `privacy/notifications`
- **Layout:** title; “Phone alerts” explanation + “Allow alerts on this phone” or registered row; “What you get told about” toggles Matches/Interests/Introductions/Inspection updates; devices list with Remove; footnote.
- **States:** not asked, allowed-unregistered (Register), registered, denied (Settings), saving, error.
- **Never:** pre-enabled, hidden opt-out.

#### E3 `privacy/match-alerts`
- **Layout:** title; body; per-search card with toggle + Standard/Instant; pass tag when active.
- **Copy:** “Each search is agreed to on its own. Pausing or deleting a search stops its alerts.”
- **States:** on, off, pass active, saving, error.
- **Never:** a global “all alerts” switch without per-search detail.

#### E4 `privacy/deletion`
- **Layout:** title; “What stays private”; “Delete a search” rows; “Request deletion of your Homes information” explanation; primary “Request deletion”; request status timeline.
- **States:** default, confirm sheet, submitted, completed, error.
- **Never:** promise instant deletion of legally retained records.

#### E5 `privacy/help`
- **Layout:** title; search; topic list (How matching works, Listing an apartment, Consent and introductions, Inspections, Passes and benefits, Privacy); article page 16/24 with one action.
- **States:** loading, no topics (“Guidance will show up here.”), search empty, article.
- **Never:** fake chat support, invented policies.

#### E6 `privacy/report`
- **Layout:** title; apartment picker; reason radio rows (Wrong details, Already taken, Suspected fraud, Safety concern, Other); “What happened”; evidence photo optional; primary “Send report”; privacy footnote.
- **Copy:** confirmation “Your report was sent. The Homes team reads every report and records the outcome.”
- **States:** empty, reason selected, evidence required, submitting, sent, error.
- **Never:** tell the lister who reported.

#### E7 `privacy/alerts` + `privacy/alert-detail`
- **Layout:** title “Alerts”; Today/Earlier groups; rows icon + title + one line + time + unread dot; detail with full text and one action.
- **States:** loading, empty, unread/read, unavailable (“This alert is not available.”).
- **Never:** address, phone, or private match details in preview.

### F. Urgency passes

#### F1 `passes/index`
- **Layout:** title “Urgency passes”; subtitle; active pass card (lavender-soft) with benefits and countdown + capacity; unfinished checkout attention card; “Passes on sale” offer card with price; footnote; “Pass history” top-right.
- **Copy:** “Free matching stays free. A pass only makes your own alerts faster.” / “Ordinary relevant matching stays free. A pass never makes an irrelevant listing relevant, and it never renews on its own.”
- **States:** no pass + offers, no offers (“No passes are on sale”), active, unfinished checkout, refresh error.
- **Never:** countdown pressure, “limited time”, auto-renew copy.

#### F2 `passes/offer`
- **Layout:** title “Pass details”; primary-soft hero; name, summary, price 28, “one-off · 24 hours”; benefit rows with exact effects; footnote; sticky “Buy this pass · ₦1,500”; secondary “Back to passes”.
- **Copy:** “Match alerts arrive without the standard 30-minute wait.” / “Your matches are processed ahead of standard searches in the alert queue.”
- **States:** available, withdrawn (“This pass isn’t available”), already active (disabled + “Active until …”).
- **Never:** recurring billing, hidden fees.

#### F3 `passes/checkout`
- **Layout:** title; price; provider line; 3-step vertical stepper (Checkout started, Payment confirmed, Pass active) with done/current/pending; body; primary “Open the payment window” or “Activate my pass”; footnote.
- **Copy:** “A pass activates only after the backend confirms your payment. This screen cannot grant access on its own.”; provider-unavailable “Checkout isn't open yet. No payment was taken and no pass is active.”
- **States:** pending, awaiting payment, paid, active, expired, failed, refunded, provider unavailable.
- **Never:** show “paid” before the backend confirms; card fields.

#### F4 `passes/active`
- **Layout:** “Your pass is active”; countdown; benefit rows; capacity; “Back to passes”.
- **States:** active, expiring soon, expired.
- **Never:** renewal toggle.

#### F5 `passes/history`
- **Layout:** title; subtitle; rows offer, date, amount, status pill, chevron; empty (“No passes yet” + “Anything you buy will show here with its status and expiry.” + “See passes”).
- **States:** loading, empty, rows, error.
- **Never:** hide failed/refunded rows.

### G. Inspections and trust

#### G1 `inspections/index`
- **Layout:** title “Listing trust”; subtitle “Check the apartment against the listing, with dated photos.”; “Choose a listing” rows; secondary “See inspection agents”; footnote “An inspection is not a verification on its own, and it never costs you money before you confirm the quote.”
- **States:** empty (“No listings to inspect yet” + “Open a listing from your Homes matches to request an inspection.”), rows, loading, error.
- **Never:** imply a guarantee.

#### G2 `inspections/request`
- **Layout:** title; listing summary; “What should the agent check” textarea + chips; “Anything else (optional)”; quote card; primary “Ask for a quote” or “Ask Homes to find an agent”; secondary “See my requests”.
- **Copy:** “Tell the agent what to check. You read the quote and choose the time before anything is booked.”
- **States:** no agent, quote loading, quote ready, quote changed, requested, error.
- **Never:** book before quote confirmation; charge before confirm.

#### G3 `inspections/agents`
- **Layout:** title; agent cards: initials avatar, name, coverage, “Verified by Neo” only if true, completed inspections, fee, next availability; secondary “Choose agent”.
- **States:** empty (“No agent covers this area right now. Ask Homes to find one and the request stays open until someone takes it.”), rows, loading, error.
- **Never:** star ratings.

#### G4 `inspections/confirm`
- **Layout:** sheet: fee breakdown, date/time, inclusions (“dated photos, condition notes, seller-present visit”), primary “Confirm inspection”, secondary “Not now”, footnote “You can dispute the report within 48 hours.”
- **States:** ready, quote changed, confirming, confirmed, payment unavailable.
- **Never:** hide travel fees.

#### G5 `inspections/status`
- **Layout:** title “Inspection”; timeline Requested → Agent assigned → Visit scheduled → Report ready → Closed; card with time/agent/listing; report photo grid + findings + “Dispute this report”; dispute sheet.
- **Copy:** “Homes staff will look at your dispute. The inspection report stays on file until they decide.”
- **States:** requested, assigned, scheduled, report ready, disputed, cancelled (“The inspection was cancelled. No cancellation fee applies.”), error.
- **Never:** delete a report on dispute.

#### G6 `inspections/list`
- **Layout:** title “My inspections”; rows listing, status, date, agent; empty (“No inspections yet” + “When you ask for an inspection of a listing, it appears here with its quote, its time and its report.”).
- **States:** loading, empty, rows, error.

### H. Staff operations

Shared: ink-dense layout, no photography, “Staff only” badge, 20 gutters, tables/lists 48–56 rows, audit note on every write.

#### H1 `staff/hub`
- Six tools: Listing moderation, Abuse review, Access passes, Activity history, Performance, Launch controls. Each row icon, label, one line, count badge when actionable.

#### H2 `staff/moderation`
- Queue with filters Pending/Reported/Rejected; row thumb, type, area, submitted by, age, status; detail with full preview, history, reason, stage, confirm; “Every decision is recorded.”

#### H3 `staff/abuse`
- Queue by severity; report reason, evidence, listing, anonymised reporter, history; Resolve/Dismiss/Escalate with reason + confirmation; immutable outcome.

#### H4 `staff/passes`
- Participant search; grants table product/source/status/expiry; “Grant pass” (product, duration, confirmation) and “Revoke” (reason, confirmation); “Operations grants never mix with paid grants.”

#### H5 `staff/audit`
- Filters actor/subject/action/date; 25-row pages; timestamp, actor, action, subject, outcome; detail drawer; no PII beyond role.

#### H6 `staff/performance`
- Date range; KPI tiles (listings published, matches, interests, introductions, passes sold, alerts delivered); accessible charts; “Numbers are recorded, not estimated.”; empty when no data.

#### H7 `staff/launch`
- Feature flags with environment + current state; Approved testers search/add/remove/expiry; launch checklist; confirmation + reason for every change; production-safe defaults visible.

### I. System

#### I1 `system/design-system`
- Token swatches, type ramp, spacing, radii, shadows, component gallery, icon grid, motion notes. Internal only.

#### I2 `system/legacy`
- Do not design. Annotate “Retire: old Roam stay/book/ask/policies screens” in the hand-off.

---

## 5. Acceptance checklist (attach to every batch)

- [ ] Every frame uses the exact tokens; no hex outside the palette; no arbitrary spacing.
- [ ] One yellow primary action per viewport; secondary actions are white/bordered or text.
- [ ] Exact copy, including punctuation and ₦ formatting; no lorem ipsum; no invented numbers.
- [ ] Every listed state exists and is named; empty/error/loading are not missing.
- [ ] No address, phone, contact or private pin in renter-facing screens or notification previews.
- [ ] No ratings, reviews, counts, awards, guarantees, “book”, nightly prices, hotel or tourist imagery.
- [ ] Every tap target ≥ 44 × 44; contrast ≥ 4.5:1; icons labelled.
- [ ] All primary labels visible in full at 120% text; body wraps.
- [ ] Status uses word + icon + colour, never colour alone.
- [ ] Each frame exported 3× PNG, named `module/page/state`.
- [ ] Hand-off notes the primary action, the state, and anything intentionally omitted.

---

## 6. What “done” means for the designer

A batch is done when every frame in §4 for that batch exists in all listed states, uses the exact copy,
passes §5, and the designer can point to the frame + state for every line in the checklist. No
questions should remain: if a detail is not in this document, it is not part of the product and must
not be invented.
