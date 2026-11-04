> **Superseded for hand-off by [ALL-PAGES-FINAL-PROMPT.md](ALL-PAGES-FINAL-PROMPT.md)**, which answers every open decision and covers the same pages in a no-questions format. Keep this file as background.

# Neo Homes — page-by-page design prompt for an image / product designer

**How to use this document.** This is one brief that contains (a) a master prompt you paste at the top of every request, (b) the global visual system, and (c) a per-page prompt for every screen in the running app. Give the designer this whole file once, then ask for pages in batches of 4–6 using the page prompts. The running build (`http://127.0.0.1:8090` or the iPhone build) is the source of truth for content and flow; the designer may raise the visual craft to a global-product bar but must not invent features, prices, people, guarantees or data.

> **Note for AI image tools (Midjourney / DALL·E / Gemini / Firefly):** generate the *composition, materials, lighting, depth and overall finish* from the render prompt, but set the real interface text in a layout tool afterwards. Never accept garbled or invented UI text. For UI-generation tools (v0, Galileo, Uizard, Figma AI), paste the page prompt plus the exact copy blocks verbatim.

---

## 1. The master prompt (paste this before every page)

```text
You are designing high-fidelity product screens for Neo, an apartment-discovery and
private-introduction app for Nigeria (Abuja/Lagos first). The audience is 24–40, mobile-first,
renting or listing a home, and privacy-sensitive: they do not want their phone number, exact
address or search shared casually.

The product promise: "Find an apartment. Keep your details private. Share contact only when both
sides agree." Neo is not a booking app, not a hotel app, not a holiday-rental app. There are no
nightly prices, no availability calendars, no "stays", no tourist imagery, no pool/beach/resort
shots, no fake reviews, no invented people, no guarantees and no urgency theatre.

Visual target: the calm confidence of a billion-dollar consumer product — Airbnb's photography
discipline, Linear's typographic precision, Revolut's financial clarity, Apple Wallet's restraint.
Generous white space, one clear primary action per screen, quiet status colour, no decoration that
does not carry meaning. Light mode only. Mobile portrait 390 × 844 pt (iPhone 15/16 class), 3×
export, status bar 9:41, safe areas respected, no device frame in the UI deliverable.

Brand look: ink-black type on white; warm yellow #FFC629 as the single action colour; soft
lavender #C9B4FF for secondary emphasis and icon tiles; a small multicolour Neo "N" mark as the
only logo. Never place a separate "Neo" wordmark next to the mark when the mark already appears.
No gradients except photographic scrims. No glassmorphism except the native iOS tab bar.

Type: Plus Jakarta Sans. Display/headlines are tight, confident and sentence case. Numerals are
tabular where money or counts align. Body copy is 16 pt with comfortable leading. No all-caps
labels, no letter-spaced eyebrows, no serif, no emoji in UI.

Photography: real, warm, lived-in West African urban apartments — plaster walls, louvred windows,
tiled floors, ceiling fans, plants, natural daylight, honest imperfections. Neutral warm grade.
No professional models posing, no hotel lobbies, no infinity pools, no beach, no European chalets.

Consistency rules: 4 pt spacing grid; 20 pt screen gutters; cards radius 16; buttons radius 999;
fields radius 12; one primary yellow button per viewport; secondary actions are white with a
1 px #E5E7EB border; destructive actions are text-only #E03A45 until confirmed; every list has
loading, empty, error and refresh states; every permission has a "not now" path; every money
amount uses ₦ with thousands separators.

Deliver: a clean, production-ready screen at 390 × 844, plus the named states for that screen.
Show real content from the copy block, not lorem ipsum. Keep tap targets ≥ 44 × 44. Do not add
navigation, tabs, badges, ratings, reviews, maps pins, prices or benefits that the brief does not
name.
```

### Per-request wrapper

```text
Use the Neo master prompt above. Design [PAGE NAME] at 390 × 844. Follow the layout order,
copy and states in the page brief exactly. Use the attached reference capture only for structure
and content; raise the visual craft but keep the information architecture. Export 3× PNG and a
Figma frame named "[module]/[page]/[state]".
```

---

## 2. Product context the designer must understand

| Thing | Truth |
| --- | --- |
| Identity | One canonical WhatsApp participant. The app signs in with the same WhatsApp number used with Neo; there is no separate account. |
| Search | The renter describes needs in words or typed fields, reviews them, then explicitly activates. Matching is relevant-only; ordinary matching is free. |
| Money | Rent is monthly or annual, in naira, and may include disclosed fees or explicitly no fees. Upfront cash is shown separately from annual cost. There is no nightly pricing. |
| Privacy | Exact coordinates are private; the app shows an area, never an address. Contacts are shared only after both sides agree. Alerts need per-search consent. |
| Listings | A mover or an authorised agent creates a private draft, reviews it, and publishes with an exact confirmation. Withdrawal removes it from matching. |
| Passes | Optional one-off urgency passes (instant alerts, priority processing). They never make an irrelevant listing relevant and never auto-renew. |
| Inspections | A renter can ask an agent to check a home against the listing with dated photos; the quote and time are reviewed before anything is booked. |
| Staff | Authorised staff moderate listings and abuse, manage passes, read audit history, see a performance dashboard and control testers/launch. |
| Brand | Visible brand is **Neo**. The logo is a small multicolour N mark; no redundant "Neo" label beside it. |

**Voice:** calm, plain, specific, second person. Short sentences. No hype, no exclamation marks, no
"unlock", "seamless", "revolutionary", "guaranteed", "best", "dream home". Light Nigerian English is
welcome ("nothing pass ₦4m a year" appears as an example the user types, not as UI copy).

---

## 3. Global visual system (exact values)

### 3.1 Colour

| Token | Hex | Use |
| --- | --- | --- |
| Primary | `#FFC629` | The one primary action; selected states; brand accent |
| Primary soft | `#FEF6DC` | Quiet brand wash behind pass/benefit blocks |
| Lavender | `#C9B4FF` | Secondary emphasis, progress dots, illustrative chips |
| Lavender soft | `#F3F0FF` | Section tint, selected pill background |
| Lavender muted | `#E6DFFF` | Icon tile on lavender cards |
| Accent | `#5B3DF5` | Links inside long-form help; focus ring on web |
| Ink | `#0B0B1A` | Headlines and primary text |
| Ink muted | `#6B7280` | Body secondary, metadata |
| Ink subtle | `#9AA1B4` | Timestamps, placeholders, disabled labels |
| Surface | `#FFFFFF` | Screen background |
| Surface muted | `#F4F5F7` | Grouped rows, skeletons, inset panels |
| Border | `#E5E7EB` | 1 px separators and card outlines |
| Glass | `rgba(255,255,255,0.70)` | Only over photography (chips on images) |
| Scrim | `rgba(11,11,26,0.45)` | Photo overlays and bottom sheets |
| Success | `#1A7F50` on `#E3F4EC` | Active, approved, paid, verified |
| Danger | `#E03A45` on `#FDE4EA` | Errors, destructive, declined, expired |
| Info | `#1D3FBF` on `#EAF0FD` | Neutral system notices, staff-only notes |

Rules: yellow is never used for status; green never for actions; red never as decoration. Status
always pairs colour with a word and an icon. Maximum one yellow fill per viewport (the primary
action), plus the tab-bar tint.

### 3.2 Typography

Family: **Plus Jakarta Sans** (Regular 400, Medium 500, SemiBold 600, Bold 700). No other family.

| Role | Size / line / tracking | Weight |
| --- | --- | --- |
| Display (marketing only) | 56 / 56 / −1 | Bold |
| Jumbo (screen headline: "Your Homes", "Visits") | 52 / 47 / −2 | Bold |
| Hero (onboarding headline) | 44 / 42 / −1.5 | Bold |
| Headline (auth) | 40 / 40 / −1.5 | Bold |
| Heading (section/page title) | 28 / 34 / −0.5 | Bold |
| Card title (listing/match name) | 18 / 19 / −0.3 | SemiBold |
| Title (row/section title) | 20 / 26 | SemiBold |
| Body / subtitle | 16 / 24 | Regular |
| Lead (onboarding body) | 16 / 20 | Regular |
| Label (field label, tab, small button) | 15 / 20 | Medium |
| Button | 17 / 22 | SemiBold |
| Caption (metadata, helper) | 14 / 20 | Regular |
| Footnote (legal, timestamps) | 12 / 16 | Regular |
| Money display | as heading or card title, tabular figures | Bold/SemiBold |

Headline line breaks are deliberate: the auth headline breaks as “Welcome to / Neo” and “Enter your / code”, the onboarding headline as “Find your next / apartment.” Do not reflow these to one line. Sentence case everywhere. Prices: `₦3,500,000 annual`, `₦150,000 one-off`. Dates: `28 Oct 2026`,
`until 27 Oct 2026 at 11:03`. Counts: `1 search`, `3 matches`.

### 3.3 Spacing, radius, elevation

- 4 pt grid. Screen gutter **20 pt** left/right. Section gap **28–32 pt**. Card padding **20 pt**.
  Row height **56–64 pt**. Bottom action sits **16 pt** above the safe area.
- Radii: cards **16**, sheets **24 top**, fields **12**, small chips **8**, buttons **999**.
- Shadows: card `0 1px 2px rgba(11,11,26,.05)`; raised `0 4px 12px rgba(11,11,26,.08)`;
  overlay `0 8px 24px rgba(11,11,26,.12)`. Never a coloured shadow.
- Dividers: 1 px `#E5E7EB`, inset 20 pt, never full-bleed between grouped rows.

### 3.4 Icons and imagery

- Icon set: SF Symbols-equivalent line icons, 24 pt, 1.8 pt stroke, round caps. Filled variant only
  for the selected tab. Custom icons only where SF Symbols has no equivalent (inspection clipboard,
  pass ticket).
- Logo: 28–32 pt mark, top-left on Home and auth; centred at 64–72 pt on onboarding brand slides.
  Clear space = half the mark height. Never recolour, never add a wordmark beside it.
- Photography ratio: 4:5 for listing cards, 16:10 for detail hero, 1:1 for avatars. Crop to the
  architecture, not to furniture brands. No text baked into photos.
- Illustration: none by default. If an empty state needs warmth, use a single restrained line
  drawing in `#C9B4FF` on `#F3F0FF`, never a cartoon character.

### 3.5 Motion (describe in annotations; stills should imply it)

Press scale 0.97 over 120 ms; sheet spring 320 ms; skeleton shimmer 1.2 s ease-in-out; no animation
on tab switch. Respect Reduce Motion: skeletons become static, sheets fade.

### 3.6 Platform chrome

iOS status bar dark on light, 9:41. Native tab bar, 4 items: Home (house), Search (magnifier),
Visits (calendar), Profile (person). Selected tint ink; unselected `#9AA1B4`. No custom floating
action buttons. No Expo developer bubble in the deliverable.

---

## 4. Component contracts

| Component | Anatomy | Rules |
| --- | --- | --- |
| Primary button | Full-width, 56 pt, yellow fill, ink label, 17 pt SemiBold, optional trailing arrow | One per viewport; disabled = 40% opacity, never grey text on yellow |
| Secondary button | White, 1 px border, ink label | Pairs under a primary; same height |
| Text button | Ink or danger label, no fill | Destructive confirmations only |
| Card | White, 16 radius, 1 px border or card shadow, 20 padding | No nested cards deeper than one level |
| Stat tile | Large number 22 pt Bold, caption 12 pt below, optional divider | Three across on Home/Profile; numbers tabular |
| Field | Label 15 pt above, 56 pt input, 12 radius, 1 px border, helper 14 pt | Focus = 1.5 px ink border; error = danger border + message |
| OTP field | Six boxes 48 × 56, 12 gap, one digit each | Auto-advance; paste supported; code auto-fills in local |
| Status badge | 8 pt dot or 16 pt icon + 14 pt label, soft tinted pill | Always includes a word; success/attention/danger/neutral only |
| Segmented control | 3 tabs, 44 pt, ink underline or soft pill | Used on Connections; no more than 3 |
| Bottom sheet | 24 top radius, grabber 36 × 5, scrim 45% | Detents: content or half; never full-screen for confirmation |
| Alert | Soft tint background, 16 radius, icon + title + body + action | Inline, dismissible; never a modal for recoverable errors |
| Empty state | Icon tile 56, title 20, body 16, one action | Centred, max width 300, generous top space |
| Skeleton | Surface-muted blocks, 16 radius, shaped like the content | No spinner for full pages |
| Tab bar | Native glass, 4 items, 49 pt + safe area | Never hide on scroll except full-screen media |

---

## 5. Page-by-page prompts

Group them for the designer in this order: **A. entry & identity → B. tabs & account → C. search &
discovery → D. listings → E. privacy & safety → F. passes → G. inspections → H. staff → I. system**.
Every page must also ship the state strip listed at the end of its card.

### A. Entry and identity

#### A1. Launch / splash
- **Job:** instant brand recognition and a calm wait while the session restores.
- **Layout:** full-bleed `#0B0B1A`; centred 72 pt Neo mark at 45% height; nothing else. Optional
  1 pt progress hairline at the bottom in `#FFC629` after 800 ms.
- **Copy:** none.
- **States:** static; no spinner.
- **Prompt:** `A full-bleed ink-black iPhone screen with a small multicolour geometric N mark centred, vast negative space, premium fintech calm, no text, no icons, 3× UI export.`

#### A2. Onboarding — page 1 (photo)
- **Layout:** full-bleed warm apartment photo (lived-in interior, daylight) with a bottom sheet
  rising 42% of the screen, 24 top radius, white. Top-left 28 pt mark. Top-right "Skip" in a glass
  pill (white 70% + ink label). Three progress dots above the headline: active lavender, inactive
  `#E5E7EB`. Headline hero 44/42 Bold. Body 16/20 muted. Primary yellow "Get started" with trailing
  arrow; secondary white "Sign in" below.
- **Copy:** “Find your next apartment.” / “Discover apartments that fit your needs, with your details
  kept private.” / Get started / Sign in / Skip.
- **Detail:** photo must show architecture, not a hotel; slight bottom scrim for legibility; sheet
  has no shadow against the photo.
- **States:** default only.

#### A3. Onboarding — page 2 (brand)
- **Layout:** ink `#0B0B1A` background; centred Neo lockup (mark 64 + wordmark as part of the logo
  asset only); progress dots; headline in white; body in `#C9B4FF` 70%; same buttons with primary
  yellow.
- **Copy:** “Your search, in your words.” / “Share your budget, area and apartment needs to find
  relevant homes.”
- **Detail:** no illustration, no phone mockup; type is the hero.

#### A4. Onboarding — page 3 (brand)
- **Copy:** “Connect on your terms.” / “Show interest in a home. Contact details are shared only
  after both people agree.”
- **Detail:** same shell as A3; this is the privacy promise, keep it the quietest of the three.

#### A5. Sign in — phone
- **Layout:** white; back chevron top-left; 28 pt mark top-left under the chevron; headline 40/40
  broken as “Welcome to / Neo”; body 16 muted; labelled field “WhatsApp number” with a phone icon and
  Nigerian formatting `0803 000 0000`; primary “Send code”; below, a quiet divider with “First time
  on Neo?” and a text link “Start on WhatsApp”.
- **Copy:** “Welcome to / Neo” / “Sign in with the same WhatsApp number you use with Neo. Your
  searches, listings and matches come with you.” / “WhatsApp number” / “Send code” / “First time on
  Neo?” / “Start on WhatsApp”.
- **States:** empty field (button disabled), invalid number inline error, network error inline alert,
  code sent → A6.

#### A6. Verify code
- **Layout:** back chevron; headline “Enter your code”; body with masked phone `•••• 0071`; six OTP
  boxes; primary “Verify and continue”; below “Wrong number? Use another number”; footnote about
  expiry. Auto-fill state in local preview must look identical (no debug chrome).
- **Copy:** “Enter your code” / “We sent a 6-digit code to •••• 0071. Enter it here to open your Neo
  account.” / “Verification code” / “Verify and continue” / “Wrong number?” / “Use another number”.
- **States:** empty, partial, wrong code error (danger inline, keeps digits), expired code with
  “Send a new code”, verifying (button progress).

#### A7. Signed-out guard (deep link)
- **Job:** a protected link opened while signed out never flashes private data.
- **Layout:** the same onboarding surface, not a new error page. Optional inline info banner:
  “Sign in to open that part of Neo.” with the primary “Sign in”. No back stack into protected
  screens.
- **States:** default; brief blank frame is acceptable but never a spinner over private content.

### B. Tabs and account

#### B1. Home — “Your Homes”
- **Layout order:** 20 gutters. Top row: 28 pt mark left; 44 pt round avatar right (photo or initial
  on `#F3F0FF`). Greeting 16 muted `Hey, Amina`; jumbo headline “Your Homes”; one-line promise 16
  muted. Then a vertical stack of six full-width yellow action buttons, 56 pt, 12 gap: Find an
  apartment, Your listings, Connections, Alerts and privacy, Access passes, Inspections (+ Staff
  tools only for staff). Then a three-up stat row (Searches / Listings / Matches) separated by 1 px
  dividers, numbers 22 Bold. Then “Saved searches” section (count) with a compact active-search card
  (status pill, area, rent limit, move-in) or empty state. Then “Recent matches” 1–2 cards, then
  “Your listings” 1 row, each with a “See all” text action.
- **Copy:** “Hey there” when no name, otherwise “Hey, Amina”; “Your Homes”; “The same account you use
  on WhatsApp, with the searches, listings and matches you already have.”; labels above.
- **Detail:** yellow is dominant here by design; keep the stat numbers ink, not yellow. Avatar has no
  ring. If the account has no data, the sections collapse to one empty card, not three.
- **States:** loading skeleton (avatar, three stat bars, two cards), error inline alert with retry,
  refreshing (pull), empty, signed-out (never rendered).

#### B2. Search tab / search hub
- **Layout:** no page title. Top-left 28 pt mark, with a status line underneath: “1 search · 1 active”
  (or “Apartments, without the noise.” before the first load). Three cards, 16 radius, 1 px border,
  20 padding, each: 44 pt lavender-soft icon circle + card title 20 + caption 14 muted, and a
  small secondary button with the same label. Cards: Find an apartment (magnifier; “Tell Neo what
  you need and review it before anything starts.”), List an apartment (home; “You are moving out, or
  you represent the person who is.”), Help (question mark; “How listing, matching, consent and
  introductions work.”). Then two secondary buttons, “My searches” and “My matches”. Empty variant:
  “Nothing to show yet” + “Your Neo account is ready. Start a search to see it here.”
- **States:** loading skeleton, error with retry, empty, 1+ searches, signed-out guard.

#### B3. Visits tab
- **Layout:** jumbo “Visits”; body “Visits you arrange with a lister or an inspection agent appear
  here.”; empty state with calendar icon tile, “No visits yet”, action “Find an apartment”. List
  variant: date-block card (day number, month), address area only, status pill, “View” chevron.
- **Detail:** never call them trips/bookings; no prices.

#### B4. Profile tab
- **Layout:** 28 pt mark left, gear icon right (Personal info/settings). Centred 88 pt avatar with
  initial fallback `#F3F0FF`; name 28 Bold (or “Your profile”); “Neo member” caption; masked phone
  `•••• 0071`. Three-up stats (Searches / Listings / Matches) card. Grouped rows: ACCOUNT (Personal
  info), SUPPORT (Notifications, Help & support, Privacy), each 56 pt with 20 pt icon, label 16,
  chevron. A quiet note block: “Signed in with WhatsApp” + body about canonical participant. Bottom
  text button “Sign out” in danger, separated by 32 pt.
- **States:** loaded, refresh, profile missing name, sign-out error inline.

#### B5. Personal info
- **Layout:** back; title “Personal info”; labelled fields First name, Last name, Location (city,
  region), Email (disabled with helper “Email changes aren’t available in Neo yet.”); sticky bottom
  “Save” (disabled until valid) above safe area; helper “Add your first name to save.”
- **States:** pristine, dirty (Save enabled), saving, success toast/inline, validation error.

#### B6. Account topic placeholder (Payments / Notifications if opened)
- **Layout:** empty state, icon tile, title “Coming soon”, body explaining Neo has no in-app payments
  outside passes, action “Back to profile”.
- **Detail:** never imply a feature that does not exist.

### C. Search and discovery

#### C1. Create a search — describe
- **Layout:** back; step context “New search”; title “Describe your ideal apartment”; helper “In your
  own words. Neo will turn it into details you can review.” Large multiline field (min 96 pt) with
  example placeholder “Two-bedroom flat around Gwarinpa, nothing pass ₦4m a year”; primary “Use this
  description”; secondary “Fill in the details”. When captured: lavender-soft card “Captured by Neo.
  Review the details before activation.” with chips for type, area, budget, move-in; CTA “Review
  search”.
- **States:** empty, typing, parsing (skeleton chips), capture success, capture unavailable (honest
  inline note, manual path remains), error.

#### C2. Search details editor
- **Layout:** title “What you are looking for”; labelled fields: Apartment type (text), Area (text),
  Move-in date (date), plus “Budget and fees” section (rent limit, period toggle Monthly/Annual,
  upfront cash limit optional, fees treatment segmented: includes disclosed fees / rent only).
  Secondary “Location and distance”; primary “Save”. Inline helper for each field.
- **Detail:** currency prefix `₦` inside the field; numeric keypad; date as `2026-11-01`.

#### C3. Search review
- **Layout:** title “Review your search”; summary card with rows: Apartment type, Area, Move-in,
  Budget (annual), Rent limit, Upfront cash limit, Fees; each row 20 pt label muted + 16 value, with
  “Edit details” text action. “Location and distance” row with chevron. “Match alerts” block with
  consent toggle and preference (Standard / Instant if pass). Primary “Activate search”; footnote
  “Activating starts ordinary, relevant matching. You can pause or delete any time.”
- **States:** ready, missing field (attention row + CTA disabled), activation pending, activation
  error, already active (shows controls instead).
- **Detail:** the CTA is the only yellow element; the summary card uses no colour except status.

#### C4. My searches
- **Layout:** title “My searches”; status line “1 saved”; active search card: status pill (Active,
  Paused, Draft, Expired, Completed), area + type, rent limit, move-in, last updated; action row
  Pause / I found somewhere / Delete (text and secondary, not all yellow). Draft card with
  “Continue this search” + “Open search”. Empty state “No searches yet” + “Start a search”.
- **States:** loading, empty, active, paused, paused-with-resume, completed, deleted confirmation
  sheet, delete error.
- **Detail:** destructive Delete uses danger text and a confirmation sheet with the search name.

#### C5. Location and distance (hub + picker)
- **Hub layout:** pushed page titled “Location and distance”; public area picker row (area label or
  “Choose an area”), private reference pin row (map thumbnail with lavender pin or “Set a private
  pin”), distance filter (slider or chips 1/3/5/10 km), travel mode segmented Driving / Walking /
  Transit, optional “Maximum travel time” field. A quiet explainer card distinguishes “Straight-line
  distance” from “Real route time”, naming the provider and freshness in one line. Primary “Save”;
  secondary “Clear”.
- **Picker state:** full-bleed map (muted, light style) with a draggable private pin; top glass back
  pill; bottom sheet 24 radius: title “Where should we look?”, body “Your pin is private. Listings
  show an area, never your exact place.”, radius chips, primary “Use this location”, secondary
  “Choose an area instead”, address search above the sheet.
- **Detail:** no exact address text anywhere; pin is lavender, not red; if the provider is missing,
  say “Real route time is unavailable from this provider” and keep the straight-line value labelled
  as straight-line.
- **States:** loading config, no pin, saved, saving, provider unavailable, malformed provider
  response, error with retry.

#### C6. My matches
- **Layout:** title “My matches”; subtitle “Only apartments that meet your confirmed search. Exact
  addresses and contacts stay private.”; filter row: search selector (All searches), sort (Newest).
  Match card: 4:5 photo (or muted placeholder with “Photos not approved yet”), price `₦3,500,000
  annual` 18 Bold, `2 bedroom · Gwarinpa, Abuja` 16, status/meta row “Available 28 Oct” and, when
  relevant, “3.2 km from your pin”; two actions: primary “Apartment details” (or “View home”), quiet
  “Not for me”. Expanded “Why this matches” block: four checks (type, budget, location, timing) with
  success icons and one-line explanations, then “I’m interested” secondary.
- **Copy examples:** “You asked for 2 bedroom; this one is 2 bedroom.” / “Annual rent ₦3,500,000
  against your limit of ₦4,000,000.” / “You asked for Gwarinpa; this one is in Gwarinpa, Abuja.” /
  “Available from 2026-10-28; your move-in window is 2026-10-21 to 2026-10-31.”
- **States:** loading skeletons shaped like cards, empty, no active search (CTA “Start a search”),
  refresh error alert, interested (card shows “Interest sent” and link to status).

#### C7. Match detail / why this matches
- **Layout:** sheet or pushed page titled with the apartment type; hero 16:10 photo; price block;
  “Why this matches” checklist; cost breakdown (rent, fees, upfront); location card (area map, “exact
  location withheld”); primary “I’m interested”; secondary “Not for me”; footnote about consent.
- **Detail:** one screen, no tabs. If media is unapproved, a single honest placeholder — never stock
  photos.

#### C8. Apartment details
- **Layout:** full-bleed 16:10 hero gallery with page dots; glass back and share/save icons; content
  sheet: type + area 28 Bold, price 24 Bold, “Available from …” caption; privacy line with lock icon;
  “Costs are supplier-reported” card with rent due upfront, other fees, total known; “What’s here”
  amenity chips (only approved amenities); “Location” card with area map, “The exact location is
  withheld. The pin you see marks an area, not the address.”; “Distance” segmented Driving / Walking
  / Transit with duration rows and a “Refresh travel evidence” quiet action; “Media” approved photos
  or honest empty note; sticky bottom primary “I’m interested”, secondary “Save”.
- **States:** loading, no media, no travel evidence (“Travel time unavailable from this provider”),
  provider error with retry, saved, already interested.

#### C9. Confirm interest
- **Layout:** bottom sheet over the match: title “Send interest?”; card summary (photo thumb, type,
  area, rent, upfront); “What you are agreeing to” with two bullets: contact details shared only if
  both agree; the lister sees your interest, not your private search; review window “This review is
  open until 11:21.”; primary “Send interest”; secondary “Not now”.
- **States:** default, sending, expired review (“Review again”), error.

#### C10. Interest sent / request status
- **Layout:** title “Request sent”; success icon in a success-soft circle; body “Your interest was
  sent. The person moving out has to agree before contact details are shared.”; status timeline
  (Sent → Awaiting approval → Introduction), one active step; summary card; secondary “Withdraw
  interest”; text “Back to your requests”. If introduced: contact card with phone/WhatsApp action and
  “Both of you agreed to share contact.” If declined: quiet neutral state, no blame.
- **States:** sent, awaiting, introduced, declined, withdrawn, expired.

#### C11. Connections
- **Layout:** title “Requests and introductions”; segmented control My requests / Interested people /
  Connections. My requests: cards with photo thumb, type/area, status pill, last update, chevron.
  Interested people (lister): person row with initials avatar, “wants to connect”, match summary,
  primary “Review”, quiet “Decline”. Connections: person row, “Introduced 24 Oct”, WhatsApp action.
- **States:** loading, empty per segment with tailored copy (“No requests yet” / “When you send
  interest in an apartment, you can follow it here.”), error, 1+ rows.

### D. Listings

#### D1. My listings
- **Layout:** title “Your listings”; subtitle “Drafts stay private. Published homes can be withdrawn
  at any time.”; primary “List an apartment”; list rows: status pill (Draft, Published, Withdrawn,
  Expired, Rejected), type, area, rent, media count, updated; chevron. Empty state with home icon,
  “No listings yet”, body, primary.
- **States:** loading, empty, mixed statuses, refresh error.

#### D2. Listing draft detail
- **Layout:** title “Draft”; status pill; type + area; rent; availability (“Availability not set” with
  attention styling); “Other fees” row (“Other fees have not been confirmed yet.” or “No other
  fees”); “Media” row (count or “No media yet.”); privacy row with lock “The exact location is not
  pinned yet.”; primary “Edit the listing”; secondary “Delete draft” (danger text + sheet).
- **States:** incomplete, complete-ready, saving, published (shows “View listing” / “Withdraw”).

#### D3. Guided listing setup (steps 1–9)
- **Shell for every step:** top “Step N of 9” caption + 9-segment progress (done ink, current
  lavender, future border); back chevron; step title 28; helper 16; fields; sticky primary “Save and
  continue”; secondary “Save and finish later”; footnote “Your draft is private.”
- **Step 1 — Who is listing:** two selectable cards: “I’m moving out” (person icon) and “I’m an
  agent” (briefcase), selected = ink border + lavender-soft fill; if agent, agency name field appears.
- **Step 2 — Apartment type:** text field with suggestions chips (Studio, 1 bedroom, 2 bedroom,
  Duplex, Self-contained); helper “Use the words you would use with a friend.”
- **Step 3 — Rent:** amount field with `₦`, period segmented Monthly / Annual, helper about what is
  included; secondary “Rent is negotiable” toggle (only if product allows).
- **Step 4 — Other fees:** list of fee rows (label, amount, cadence one-off/monthly/annual, due
  upfront/on move-in), “Add another fee”, and a decisive “No other fees” toggle; helper “Only list
  fees a renter must pay.”
- **Step 5 — Availability:** date field + “Available now” toggle; helper “Matching uses this date.”
- **Step 6 — Public area:** area label field with suggestion chips; helper “This is what renters see.
  Never an exact address.”
- **Step 7 — Exact location:** map with private pin + “Use my current location”; helper “Only shared
  with an inspection agent after you agree.”; search field.
- **Step 8 — Photos and walkthrough:** media grid (interior, walkthrough, exterior, surroundings),
  add tiles per class, progress overlay, reorder and remove; helper “Approved media only is shown to
  renters.”; permission state with “Open settings” + “Choose photos” + “Not now”.
- **Step 9 — Review:** summary of all fields with per-section “Edit”; primary “Review and publish”.
- **States for each:** empty, filled, validation error, saving, permission denied, upload failed,
  offline.

#### D4. Listing review and corrections
- **Layout:** title “Review your listing”; a realistic preview card (photo, price, type/area,
  availability, fees summary); “Correct anything before publishing” list with checks (missing fields
  highlighted attention); primary “Publish listing”; secondary “Keep private”; footnote “Publishing
  makes this home available for relevant matching.”
- **States:** ready, missing fields (primary disabled + jump links), stale review (“Review again”),
  publishing, publish error, already published.

#### D5. Publish confirmation (exact reviewed listing)
- **Layout:** bottom sheet: title “Publish this listing?”; a compact exact summary the user reviewed
  (type, area, rent, fees, availability, media count); checkbox “I reviewed these details”; primary
  “Publish listing”; secondary “Keep private”. No yellow until the checkbox is checked.
- **States:** unchecked, checked, publishing, success (confirmation screen with “View listing”),
  failure.

#### D6. Published listing detail / withdraw
- **Layout:** hero photo/placeholder; status Published; price; area; availability; media; “Live for
  matching” note; secondary “Withdraw listing”, text “Edit details” if allowed. Withdraw sheet:
  title “Withdraw this listing?”, body “It will stop appearing in matches. This cannot be undone.”,
  primary danger “Withdraw”, secondary “Keep it live”.
- **States:** live, withdrawn, expired, rejected (reason shown), withdrawing, error.

#### D7. Media picker / permission states
- **Layout:** sheet listing sources: Camera, Photo library, Files; permission rationale card with
  icon, title, body, primary “Allow access”, secondary “Not now”; uploading rows with progress and
  cancel; failure row with retry/remove.
- **Copy:** “Allow Neo to select apartment photos, videos and private inspection evidence.” /
  “Neo only uses media you choose. Draft media stays private.”
- **Detail:** never a black permission wall; always a way back.

#### D8. Listing location picker
- Same map shell as C5 but title “Pin the exact home”; helper “The pin is private. Renters see the
  public area only.”; public area field below; primary “Save location”.

### E. Privacy and safety

#### E1. Alerts and privacy hub
- **Layout:** title “Your Homes”; four grouped rows with icons: Notification settings, Match alerts,
  Privacy and deletion, Help and guidance; then “Recent alerts” with 1–3 rows (dot, title, time,
  chevron) and “See all”; then “Something wrong” block with “Report an apartment”. Each row has a
  one-line explanation under the label.
- **States:** loading, no alerts, unread dot, error.

#### E2. Notification settings
- **Layout:** title “Notification settings”; section “Phone alerts” with a plain explanation and a
  primary “Allow alerts on this phone” or a registered state row (“This session is registered for
  phone alerts.”); section “What you get told about” with toggles: Matches, Interests, Introductions,
  Inspection updates; section “This account on your devices” listing devices with platform and last
  seen, “Remove” text action; footnote “You can use Neo without phone alerts.”
- **States:** permission not asked, allowed but unregistered (secondary “Register”), registered,
  denied (link to settings), saving toggle, error.

#### E3. Match alerts per search
- **Layout:** title “Match alerts”; body “Each search is agreed to on its own. Pausing or deleting a
  search stops its alerts.”; per-search card with toggle and preference segmented Standard / Instant
  (Instant shows a lavender pass tag if the pass is active); footnote.
- **States:** on, off, pass-active, saving, error.

#### E4. Privacy and deletion
- **Layout:** title “Privacy and deletion”; sections: “Your private data” (what is stored, plain
  language); “Delete a search” with per-search rows and danger text action; “Request deletion of your
  Homes information” with explanation of what must be retained (legal/financial) and a primary
  “Request deletion”; status timeline for an open request.
- **States:** default, confirmation sheet, request submitted, request completed, error.

#### E5. Help and guidance
- **Layout:** title “Help and guidance”; search field; topic list with icon tiles: How matching works,
  Listing an apartment, Consent and introductions, Inspections, Passes and benefits, Privacy; each
  opens long-form text with 16/24 body and one clear related action.
- **Detail:** plain English, no support chatbot, no fake FAQ answers about features Neo doesn't have.

#### E6. Report an apartment
- **Layout:** title “Report an apartment”; field “Which apartment?” (picker or prefilled); reason
  list (radio rows): Wrong details, Already taken, Suspected fraud, Safety concern, Other; “What
  happened” multiline; “Add evidence” photo row (optional); primary “Send report”; footnote “Your
  report is private. The lister is not told who reported them.”
- **States:** empty, reason selected, submitting, sent (confirmation), error.

#### E7. Alerts inbox / notification detail
- **Layout:** title “Alerts”; grouped by Today / Earlier; rows with icon tile, title, one-line body,
  time, unread dot; detail page with full text and one action (“View match”, “Review request”).
- **Detail:** never include exact address or contact in a notification preview.

### F. Urgency passes

#### F1. Access passes
- **Layout:** title “Urgency passes”; subtitle “Free matching stays free. A pass only makes your own
  alerts faster.”; active pass card (lavender-soft): “Your pass is active”, benefits with icons,
  countdown “22h 15m left · until 27 Oct 2026 at 11:03”, capacity line “1 of 1 active search
  running.”; “Passes on sale” offer card: title, one-line benefit summary, price `₦1,500 one-off`,
  chevron; footnote “Ordinary relevant matching stays free. A pass never makes an irrelevant listing
  relevant, and it never renews on its own.”; top-right “Pass history”.
- **States:** no pass + offers, no pass + no offers (“No passes are on sale”), active pass, open
  unfinished checkout (“Finish your pass purchase” attention card), refresh error.

#### F2. Pass offer detail
- **Layout:** title “Pass details”; hero benefit block on primary-soft; title, summary, price 28,
  “one-off · 24 hours”; “What this pass gives you” benefit rows with icons and exact detail copy;
  footnote “You only pay once. Nothing renews on its own.”; sticky primary “Buy this pass · ₦1,500”;
  secondary “Back to passes”.
- **Copy examples:** “Match alerts arrive without the standard 30-minute wait.” / “Your matches are
  processed ahead of standard searches in the alert queue.”
- **States:** available, withdrawn (“This pass isn’t available”), active already (disabled + “Active
  until…”).

#### F3. Checkout status
- **Layout:** title “Pass checkout”; price; provider line “Payment provider: sandbox. Checkout expires
  26 Oct 2026 at 11:32.”; three-step vertical stepper: Checkout started, Payment confirmed, Pass
  active — each with icon, title, caption and state (done, current, pending); explanatory body under
  the current step; primary “Open the payment window” or “Activate my pass”; footnote “A pass
  activates only after the backend confirms your payment. This screen cannot grant access on its
  own.”
- **States:** pending, awaiting payment, paid/ready to activate, active, expired, failed, refunded,
  provider unavailable (“Checkout isn't open yet. No payment was taken and no pass is active.”).
- **Detail:** never a fake success; the yellow CTA only appears when the state allows it.

#### F4. Active pass detail
- **Layout:** success header “Your pass is active”; countdown; benefit rows; capacity; “Back to
  passes”; no renewal toggle.
- **States:** active, expiring soon (<1h, attention), expired.

#### F5. Pass history
- **Layout:** title “Pass history”; rows: offer title, date, amount, status pill (Paid, Refunded,
  Expired, Failed), chevron to checkout detail; empty state “No passes yet”, body, secondary “See
  passes on sale”.

### G. Inspections and listing trust

#### G1. Listing trust
- **Layout:** title “Listing trust”; subtitle “Check the apartment against the listing, with dated
  photos.”; section “Choose a listing” with listing rows (photo, type, area, status, chevron);
  secondary “See inspection agents”; empty state “No listings to inspect yet” + “Open a listing from
  your Homes matches to request an inspection.”
- **States:** empty, listings, loading, error.

#### G2. Request an inspection (listing)
- **Layout:** title “Request an inspection”; listing summary card; section “What should the agent
  check” with text area and suggestion chips (Room-by-room condition, Water pressure, Damp, Safety,
  What the photos don’t show); section “Anything else (optional)”; quote card “The quote changed.
  Read it again before you confirm.” when applicable; primary “Ask for a quote” or “Ask Homes to find
  an agent” when no agent covers; secondary “See my requests”.
- **States:** no agent, quote loading, quote ready, quote changed, requested, error.

#### G3. Inspection agents
- **Layout:** title “Inspection agents”; agent cards: initials avatar, name, coverage area, verified
  badge, completed inspections count, fee quote, next availability; secondary “Choose agent”. Honest
  empty state if no coverage.
- **Detail:** no star ratings unless real; use “Verified by Neo” only when true.

#### G4. Inspection quote / confirm
- **Layout:** bottom sheet: fee breakdown (inspection fee, travel if any), date/time picker, what is
  included (“dated photos, condition notes, seller-present visit”), primary “Confirm inspection”,
  secondary “Not now”; footnote “You can dispute the report within 48 hours.”
- **States:** ready, changed quote (attention), confirming, confirmed, payment unavailable.

#### G5. Inspection request status
- **Layout:** title “Inspection”; timeline: Requested → Agent assigned → Visit scheduled → Report
  ready → Closed; current step highlighted; card with date/time, agent, listing; report section when
  ready: photo grid, findings list, “Dispute this report” danger text; dispute sheet with reason and
  details.
- **States:** requested, assigned, scheduled, report ready, disputed, cancelled, error.

#### G6. My inspection requests
- **Layout:** title “My inspections”; rows with listing thumb, status pill, date, agent, chevron;
  empty state + primary “Find an apartment”.

### H. Staff operations

> Staff screens are operational, not consumer. Same tokens, denser layout, no photography, no
> marketing tone. Show a persistent “Staff only” badge in the header.

#### H1. Staff operations hub
- **Layout:** title “Operations”; staff badge; grid/list of six tools: Listing moderation, Abuse
  review, Access passes, Activity history, Performance, Launch controls; each row with icon, label,
  one-line description, count badge if actionable.

#### H2. Listing moderation
- **Layout:** queue list with filters (Pending, Reported, Rejected), count; row: listing thumb, type,
  area, submitted by, age, status; detail: full listing preview, history, reason field, stage
  decision, confirm sheet; audit note “Every decision is recorded.”

#### H3. Abuse review
- **Layout:** queue by severity; report card: reason, evidence, listing, reporter (anonymised),
  history; actions Resolve / Dismiss / Escalate with required reason and confirmation; immutable
  outcome after resolution.

#### H4. Access-pass operations
- **Layout:** participant search, current grants table (product, source, status, expiry), actions
  Grant pass (product picker, duration, confirmation) / Revoke (reason, confirmation); history; note
  “Operations grants never mix with paid grants.”

#### H5. Activity history
- **Layout:** filter by actor/subject/action/date; dense table/list with timestamp, actor, action,
  subject, outcome; pagination 25; row detail drawer; no PII beyond what the role allows.

#### H6. Performance dashboard
- **Layout:** date range; KPI tiles (listings published, matches, interests, introductions, passes
  sold, alerts delivered); small line/bar charts with accessible labels; “Numbers are recorded, not
  estimated.”; empty when no data.

#### H7. Launch and tester controls
- **Layout:** sections: Feature flags (grouped toggles with current state and environment), Approved
  testers (search, add by phone, remove, expiry), Launch checklist (items with status). Every toggle
  change needs confirmation + reason; production-safe defaults visible.

### I. System and legacy

#### I1. Design system (internal route)
- **Layout:** token swatches (colour, type ramp, spacing, radius, shadow), component gallery
  (buttons, fields, cards, badges, alerts, sheets, empty/loading), icon grid, motion notes. For the
  team, not the store.

#### I2. Legacy Roam stay screens (`/stay/[slug]`, `/book`, `/ask`, `/policies`)
- **Instruction:** these are scaffold leftovers. Do **not** design them as part of Neo. If they are
  still reachable, mark them “retire or replace with the Neo apartment details screen” in the
  handoff. No hotel/nightly pricing visuals anywhere.

---

## 6. State matrix — every screen ships these

| State | Requirement |
| --- | --- |
| Loading | Skeleton shaped like real content; no full-screen spinner except auth submit |
| Empty | Icon tile, title, one sentence, one action; tailored per section |
| Error | Inline alert above content, cause-specific wording, retry; never a dead end |
| Refresh | Pull-to-refresh; keep old content; dismissible danger alert on failure |
| Permission | Rationale first, “Allow” + “Not now”, system-denied path to Settings |
| Disabled | 40% opacity, still readable; helper explains why |
| Success | Inline confirmation or a dedicated result screen with the next action |
| Long content | Scroll with sticky primary; text wraps, never truncates the action label |
| Offline | Honest banner, cached content labelled, retry |

---

## 7. Copy rules

- Sentence case; second person; present tense.
- Money: `₦3,500,000 annual`, `₦1,500 one-off`; never `N3.5m` in UI (users may type it).
- Time: `28 Oct 2026`, `until 27 Oct 2026 at 11:03`, `22h 15m left`.
- Privacy: “Exact addresses and contacts stay private.” / “Contact details are shared only after both
  people agree.”
- No invented numbers, ratings, reviews, user counts, press logos, awards, “trusted by”.
- No “guaranteed”, “verified” unless a real check exists, “instant” unless the pass actually does it.
- Error copy: what happened, what it means, what to do next — in that order.
- Never blame the user. Never use “Oops”.

---

## 8. Accessibility and craft checks

- Contrast ≥ 4.5:1 for body, 3:1 for large text; yellow buttons use ink text only.
- Tap targets ≥ 44 × 44; focus order follows visual order; every icon has a label.
- Dynamic Type: layouts tolerate 120% text without clipping; buttons grow.
- Colour is never the only status signal (dot + word + icon).
- Reduce Motion: no shimmer, no spring; sheets fade.
- Safe areas: top 59, bottom 34; sticky CTA 16 above the home indicator.
- No text inside images; no baked-in UI text in generated art.

---

## 9. Asset checklist for the designer

- Neo mark (SVG/PNG, 1×/2×/3×), full lockup for brand slides only.
- 6–8 approved apartment photographs per listing class (interior, walkthrough still, exterior,
  surroundings) in warm neutral grade; no people, no logos, no text.
- Empty-state line icons: search, home, calendar, shield, clipboard, ticket, person.
- Soft tints for icon tiles: lavender-soft, primary-soft, success-soft, danger-soft, info-soft.
- No extra illustrations, mascots, 3D blobs, glass cards, neon gradients.

---

## 10. Hand-off format

For each page deliver:
1. `Figma / [module] / [page] / [state]` frame at 390 × 844, 3× export.
2. A one-line annotation of the primary action and the state shown.
3. The exact copy used (so engineering can diff it).
4. Any asset used, with its licence/source.
5. A note of anything intentionally omitted (e.g., “no ratings”, “no map pin coordinates”).

---

## 11. Negative prompt (append to every image-generation request)

```text
No hotel, resort, holiday rental, beach, pool, palm trees, cocktails, suitcases, tourists,
nightly price tags, booking calendars, star ratings, fake reviews, stock smiling models,
handshakes, keys held to camera, European chalets, luxury marble lobbies, neon gradients,
glassmorphism cards, floating 3D blobs, purple-blue startup gradients, drop shadows in colour,
emoji, emoji icons, playful cartoons, excessive badges, clutter, tiny text, garbled UI text,
fake dashboards, invented numbers, watermarks, device frames, multiple phones, isometric mockups.
```

---

## 12. Batch plan (recommended order)

| Batch | Pages | Why |
| --- | --- | --- |
| 1 | A1–A7 | Identity and entry set the tone |
| 2 | B1–B6 | Tab shell and account |
| 3 | C1–C6 | Search capture → matches (the core loop) |
| 4 | C7–C11 | Details, interest, connections |
| 5 | D1–D8 | Listing creation and management |
| 6 | E1–E7 | Privacy, alerts, help, reports |
| 7 | F1–F5 | Passes and checkout |
| 8 | G1–G6 | Inspections and trust |
| 9 | H1–H7 | Staff operations |
| 10 | I1–I2 + QA | Design system and legacy decision |

Approve batch 1 before batch 2. Once the visual language is locked, do not change colour, type,
spacing or button anatomy between batches; consistency is the deliverable.
