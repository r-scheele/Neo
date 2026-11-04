import { useRef, useState, type ReactNode } from "react";
import { ScrollView, View } from "react-native";

import { ListGroup, ListRow, Pill, StatsCard } from "@/components/homes/handoff";
import { Wordmark } from "@/components/brand/wordmark";
import { PageDots } from "@/components/onboarding/page-dots";
import {
  Button,
  Icon,
  Skeleton,
  Spinner,
  Text,
  Toggle,
  type IconName,
  type TextVariant,
} from "@/components/ui";
import {
  Card,
  DangerButton,
  Divider,
  HandoffChip,
  NavBack,
  NoMediaBlock,
  Notice,
  PhotoSlot,
  Segments,
  TextAction,
  Timeline,
  type TimelineStep,
} from "@/features/homes/search-flow/ui";
import { motion } from "@/theme/motion";
import { cn } from "@/lib/cn";

import { EntryField } from "./entry-field";
import { OtpInput } from "./otp-input";

/* ------------------------------------------------------------------ */
/* Reference data                                                      */
/* ------------------------------------------------------------------ */

const COLOURS: { name: string; hex: string; usage: string; contrast: string; className: string }[] = [
  { name: "ink", hex: "#0B0B1A", usage: "Headlines, primary text, selected tab", contrast: "vs white 19.50:1 · vs ink 1.00:1", className: "bg-ink" },
  { name: "ink-muted", hex: "#6B7280", usage: "Secondary text on white only", contrast: "vs white 4.83:1 · vs ink 4.03:1", className: "bg-ink-muted" },
  { name: "ink-subtle", hex: "#9AA1B4", usage: "Unselected tab, chevrons, non-text", contrast: "vs white 2.58:1 · vs ink 7.55:1", className: "bg-ink-subtle" },
  { name: "white", hex: "#FFFFFF", usage: "Surface", contrast: "vs white 1.00:1 · vs ink 19.50:1", className: "bg-surface" },
  { name: "muted surface", hex: "#F4F5F7", usage: "Muted cards, skeletons, missing media", contrast: "vs white 1.09:1 · vs ink 17.87:1", className: "bg-surface-muted" },
  { name: "border", hex: "#E5E7EB", usage: "1 px borders, dividers", contrast: "vs white 1.24:1 · vs ink 15.75:1", className: "bg-border" },
  { name: "primary", hex: "#FFC629", usage: "The single primary action", contrast: "vs white 1.57:1 · vs ink 12.41:1", className: "bg-primary" },
  { name: "primary-soft", hex: "#FEF6DC", usage: "Pass hero, warnings", contrast: "vs white 1.08:1 · vs ink 18.04:1", className: "bg-primary-soft" },
  { name: "lavender", hex: "#C9B4FF", usage: "Progress, current step, private pin", contrast: "vs white 1.83:1 · vs ink 10.64:1", className: "bg-lavender" },
  { name: "lavender-soft", hex: "#F3F0FF", usage: "Icon tiles, selected chips, active pass", contrast: "vs white 1.12:1 · vs ink 17.38:1", className: "bg-lavender-soft" },
  { name: "lavender-muted", hex: "#E6DFFF", usage: "Pass tag", contrast: "vs white 1.28:1 · vs ink 15.19:1", className: "bg-lavender-muted" },
  { name: "accent", hex: "#5B3DF5", usage: "Links", contrast: "vs white 6.12:1 · vs ink 3.19:1", className: "bg-accent" },
  { name: "success", hex: "#1A7F50", usage: "Icon/dot on success-soft", contrast: "vs white 5.01:1 · vs ink 3.90:1", className: "bg-success" },
  { name: "success-soft", hex: "#E3F4EC", usage: "Success tint", contrast: "vs white 1.14:1 · vs ink 17.10:1", className: "bg-success-soft" },
  { name: "danger", hex: "#E03A45", usage: "Icon, border, destructive text", contrast: "vs white 4.32:1 · vs ink 4.51:1", className: "bg-danger" },
  { name: "danger-soft", hex: "#FDE4EA", usage: "Error tint, invalid OTP cells", contrast: "vs white 1.20:1 · vs ink 16.21:1", className: "bg-danger-soft" },
  { name: "info", hex: "#1D3FBF", usage: "Icon on info-soft", contrast: "vs white 8.35:1 · vs ink 2.34:1", className: "bg-info" },
  { name: "info-soft", hex: "#EAF0FD", usage: "Info tint", contrast: "vs white 1.14:1 · vs ink 17.07:1", className: "bg-info-soft" },
];

const TYPE_RAMP: { label: string; variant: TextVariant; sample: string; break?: boolean }[] = [
  { label: "Display · 56/56 · −1 · Bold", variant: "display", sample: "Neo" },
  { label: "Jumbo · 52/47 · −2 · Bold", variant: "jumbo", sample: "Your Homes" },
  { label: "Hero · 44/42 · −1.5 · Bold", variant: "hero", sample: "Find your next\napartment.", break: true },
  { label: "Headline · 40/40 · −1.5 · Bold", variant: "headline", sample: "Welcome to\nNeo", break: true },
  { label: "Heading · 28/34 · −0.5 · Bold", variant: "heading", sample: "Review your search" },
  { label: "Card title · 18/19 · −0.3 · SemiBold", variant: "cardTitle", sample: "₦3,500,000" },
  { label: "Title · 20/26 · SemiBold", variant: "title", sample: "Saved searches" },
  { label: "Body · 16/24 · Regular", variant: "body", sample: "Contact details are shared only after both people agree." },
  { label: "Lead · 16/20 · Regular", variant: "lead", sample: "Discover apartments that fit your needs." },
  { label: "Label · 15/20 · Medium", variant: "label", sample: "WhatsApp number" },
  { label: "Button · 17/22 · SemiBold", variant: "button", sample: "Send code" },
  { label: "Caption · 14/20 · Regular", variant: "caption", sample: "Available 28 Oct 2026" },
  { label: "Footnote · 12/16 · Regular", variant: "footnote", sample: "Your draft is private." },
  { label: "Stat · 22 Bold tabular", variant: "stat", sample: "1" },
];

const SPACING = [4, 8, 12, 16, 20, 24, 28, 32];

const ICONS: { label: string; name: IconName }[] = [
  { label: "Home", name: "home" },
  { label: "Search", name: "search" },
  { label: "Visits", name: "calendar" },
  { label: "Profile", name: "person" },
  { label: "Back", name: "chevronLeft" },
  { label: "Disclosure", name: "chevronRight" },
  { label: "Continue", name: "arrowRight" },
  { label: "WhatsApp", name: "chat" },
  { label: "Settings", name: "settings" },
  { label: "Alerts", name: "bell" },
  { label: "Private", name: "lock" },
  { label: "Staff only", name: "eyeOff" },
  { label: "Location", name: "marker" },
  { label: "Media", name: "listings" },
  { label: "Camera", name: "sparkles" },
  { label: "Photo library", name: "listings" },
  { label: "Files", name: "policy" },
  { label: "Help", name: "help" },
  { label: "Success", name: "success" },
  { label: "Error", name: "error" },
  { label: "Info", name: "help" },
  { label: "Pending", name: "clock" },
  { label: "Report", name: "warning" },
  { label: "Delete", name: "close" },
  { label: "Edit", name: "sparkles" },
  { label: "Add", name: "plus" },
  { label: "Dismiss", name: "close" },
  { label: "List", name: "list" },
  { label: "Driving", name: "map" },
  { label: "Walking", name: "person" },
  { label: "Transit", name: "arrowRight" },
  { label: "Save", name: "bookmark" },
  { label: "History", name: "clock" },
  { label: "Performance", name: "sparkles" },
  { label: "Launch", name: "arrowUpRight" },
  { label: "Agents", name: "people" },
];

const MOTION_ROWS = [
  ["Press", "Scale 0.97 · 120 ms", "Opacity 0.9 · 120 ms"],
  ["Sheet", "320 ms spring", "Fade 200 ms"],
  ["Skeleton", "1.2 s pulse", "Static"],
  ["Tab switch", "None", "None"],
  ["Pull to refresh", "System spinner", "System spinner"],
  ["Upload progress", "Linear bar", "Linear bar"],
];

const TIMELINE: TimelineStep[] = [
  { label: "Sent", state: "done" },
  { label: "Awaiting approval", state: "current", note: "Now" },
  { label: "Introduction", state: "future" },
];

const RETIRED = [
  { route: "/stay/[slug]", purpose: "Roam stay details" },
  { route: "/stay/[slug]/ask", purpose: "Ask about this stay" },
  { route: "/stay/[slug]/book", purpose: "Booking placeholder" },
  { route: "/stay/[slug]/policies", purpose: "Policies form sheet" },
];

/* ------------------------------------------------------------------ */
/* Gallery                                                             */
/* ------------------------------------------------------------------ */

export function DesignSystemGallery({ initialY }: { initialY?: number }) {
  const scrollRef = useRef<ScrollView>(null);
  const [seg, setSeg] = useState<"driving" | "walking" | "transit">("driving");
  const [period, setPeriod] = useState<"monthly" | "annual">("annual");
  const [toggleOn, setToggleOn] = useState(true);
  const [chip, setChip] = useState("2 bedroom");
  const [fieldValue, setFieldValue] = useState("0803 000 0000");
  const [rent, setRent] = useState("3,500,000");
  const [type, setType] = useState("2 bedroom");
  const [details, setDetails] = useState("");

  return (
    <ScrollView
      ref={scrollRef}
      className="flex-1 bg-surface"
      contentContainerClassName="gap-8 px-5 pb-16 pt-2"
      contentInsetAdjustmentBehavior="automatic"
      onContentSizeChange={() => {
        if (initialY) scrollRef.current?.scrollTo({ y: initialY, animated: false });
      }}
    >
      <View className="min-h-14 flex-row items-center justify-between">
        <Wordmark size="md" />
        <View className="h-7 flex-row items-center gap-1.5 rounded-sm bg-surface-muted px-2.5">
          <Icon name="lock" size={14} tone="muted" />
          <Text variant="caption" tone="muted">Internal only</Text>
        </View>
      </View>

      <Section title="Colour tokens" description="Contrast ratios computed against white and ink.">
        <View>
          {COLOURS.map((colour, index) => (
            <View key={colour.name} className={cn("flex-row items-center gap-3 py-2.5", index > 0 && "border-t border-border")}>
              <View className={cn("size-11 rounded-md border border-border", colour.className)} />
              <View className="min-w-0 flex-1">
                <Text variant="label" className="font-jakarta-semibold">
                  {colour.name} <Text variant="caption" tone="muted" className="font-jakarta-medium tabular-nums">{colour.hex}</Text>
                </Text>
                <Text variant="footnote" tone="muted">{colour.usage}</Text>
                <Text variant="footnote" tone="muted" className="tabular-nums">{colour.contrast}</Text>
              </View>
            </View>
          ))}
        </View>
        <Card variant="muted" className="gap-2">
          <Text variant="label" className="font-jakarta-semibold">Contrast rules</Text>
          <Text variant="caption" tone="muted">
            Body text needs 4.5:1. ink-muted on white is 4.83:1 but only 4.43:1 on muted surface and 4.31:1 on
            lavender-soft — use ink on tints. Status words stay ink. Danger on white is 4.32:1 — flagged for destructive
            text buttons. Scrim rgba(11,11,26,.45); glass rgba(255,255,255,.7) only over photos.
          </Text>
        </Card>
      </Section>

      <Section title="Type scale" description="Plus Jakarta Sans only. Sentence case. Money uses tabular figures.">
        <View>
          {TYPE_RAMP.map((row, index) => (
            <View key={row.label} className={cn("py-3.5", index > 0 && "border-t border-border")}>
              <Text variant="footnote" tone="muted">{row.label}</Text>
              <Text variant={row.variant} className={row.variant === "cardTitle" || row.variant === "stat" ? "mt-1 tabular-nums" : "mt-1"}>
                {row.sample}
              </Text>
            </View>
          ))}
        </View>
        <Card variant="muted">
          <Text variant="caption" tone="muted">
            Deliberate breaks: “Welcome to / Neo”, “Enter your / code”, “Find your next / apartment.” If text overflows,
            step down one size and note it. Body wraps; list titles clamp to two lines; primary labels never truncate.
          </Text>
        </Card>
      </Section>

      <Section title="Spacing, radii, shadows" description="4 pt grid · 20 pt gutters · 28–32 pt between sections · 20 pt card padding.">
        <View className="gap-3">
          <Text variant="footnote" tone="muted" className="font-jakarta-semibold">Spacing</Text>
          {SPACING.map((value) => (
            <View key={value} className="flex-row items-center gap-3">
              <Text variant="footnote" tone="muted" className="w-7 tabular-nums">{value}</Text>
              <View className="h-3 rounded-sm bg-lavender" style={{ width: value * 6 }} />
            </View>
          ))}
        </View>

        <View className="gap-3">
          <Text variant="footnote" tone="muted" className="font-jakarta-semibold">Radii</Text>
          <View className="flex-row flex-wrap gap-3">
            {[
              { label: "Card 16", radius: 16 },
              { label: "Sheet 24 top", radius: 24 },
              { label: "Field 12", radius: 12 },
              { label: "Chip 8", radius: 8 },
              { label: "Button pill", radius: 999 },
            ].map((item) => (
              <View key={item.label} className="gap-1">
                <View className="size-16 border border-ink bg-lavender-soft" style={{ borderRadius: item.radius }} />
                <Text variant="footnote" tone="muted">{item.label}</Text>
              </View>
            ))}
          </View>
        </View>

        <View className="gap-3">
          <Text variant="footnote" tone="muted" className="font-jakarta-semibold">Shadows</Text>
          <View className="flex-row gap-3">
            {[
              { label: "Card", className: "shadow-card", note: "0 1 2 · 5%" },
              { label: "Raised", className: "shadow-raised", note: "0 4 12 · 8%" },
              { label: "Overlay", className: "shadow-overlay", note: "0 8 24 · 12%" },
            ].map((item) => (
              <View key={item.label} className="flex-1 gap-1.5">
                <View className={cn("h-18 rounded-lg bg-surface", item.className)} />
                <Text variant="footnote" className="font-jakarta-semibold">{item.label}</Text>
                <Text variant="footnote" tone="muted">{item.note}</Text>
              </View>
            ))}
          </View>
        </View>

        <Card variant="muted">
          <Text variant="caption" tone="muted">390 × 844 pt · status bar 9:41 · top 59 · bottom 34 · tap targets ≥ 44 × 44.</Text>
        </Card>
      </Section>

      <Section title="Buttons" description="56 pt pill. Press scale 0.97 / 120 ms. Spinner keeps width. Disabled 40%.">
        <SubLabel>Primary</SubLabel>
        <Button title="Send code" />
        <Button title="Send code" loading />
        <Button title="Send code" disabled />
        <SubLabel>Secondary</SubLabel>
        <Button title="Sign in" variant="secondary" />
        <Button title="Sign in" variant="secondary" loading />
        <Button title="Sign in" variant="secondary" disabled />
        <SubLabel>Small secondary · 44 pt</SubLabel>
        <Button title="Find an apartment" variant="secondary" size="sm" className="self-start" />
        <SubLabel>Text · danger text · danger outline</SubLabel>
        <View className="flex-row flex-wrap gap-4">
          <TextAction title="Edit details" onPress={() => {}} />
          <TextAction title="Sign out" tone="danger" onPress={() => {}} />
        </View>
        <DangerButton title="Withdraw" onPress={() => {}} />
        <SubLabel>Glass — only over photos</SubLabel>
        <View className="relative overflow-hidden rounded-lg" style={{ height: 92 }}>
          <PhotoSlot className="h-full" label="Photo slot" />
          <View className="absolute inset-0 flex-row items-center gap-3 px-4">
            <NavBack onPress={() => {}} overlay />
            <View className="h-11 justify-center rounded-full bg-glass px-4">
              <Text variant="label" className="font-jakarta-semibold">Skip</Text>
            </View>
          </View>
        </View>
      </Section>

      <Section title="Fields and OTP" description="15 pt label · 56 pt input · 12 radius · helper 14 pt.">
        <EntryField label="WhatsApp number" value={fieldValue} onChangeText={setFieldValue} placeholder="0803 000 0000" helper="Default" />
        <EntryField label="WhatsApp number" value="0803 00" onChangeText={() => {}} invalid message="Enter a valid Nigerian WhatsApp number." />
        <EntryField label="Email" value="" onChangeText={() => {}} helper="Email changes aren’t available in Neo yet." />
        <EntryField label="Rent amount" value={rent} onChangeText={setRent} prefix="₦" keyboardType="number-pad" />
        <EntryField label="Apartment type" value={type} onChangeText={setType} />
        <EntryField label="What happened" value={details} onChangeText={setDetails} multiline helper="Textarea — minimum 96 pt" />
        <SubLabel>Verification code</SubLabel>
        <OtpInput value="" onChange={() => {}} autoFocus={false} />
        <Text variant="footnote" tone="muted">Empty — first cell focused</Text>
        <OtpInput value="417290" onChange={() => {}} invalid autoFocus={false} />
        <Text variant="footnote" tone="muted">Invalid — danger-soft cells</Text>
      </Section>

      <Section title="Pills, chips and controls" description="Status = word + icon + tint, never colour alone.">
        <SubLabel>Status pills · 28 pt · 8 radius</SubLabel>
        <View className="flex-row flex-wrap gap-2">
          <Pill label="Active" tone="success" icon="success" />
          <Pill label="Published" tone="success" icon="success" />
          <Pill label="Sent" tone="info" icon="clock" />
          <Pill label="Draft" tone="neutral" icon="clock" />
          <Pill label="Paused" tone="neutral" icon="clock" />
          <Pill label="Rejected" tone="danger" icon="error" />
          <Pill label="Pass active" tone="promo" icon="success" />
          <Pill label="Quote changed" tone="attention" icon="warning" />
        </View>

        <SubLabel>Chips · 44 pt tap · 8 radius</SubLabel>
        <View className="flex-row flex-wrap gap-2">
          {["Studio", "2 bedroom", "1 km", "3 km"].map((label) => (
            <HandoffChip key={label} label={label} selected={chip === label} onPress={() => setChip(label)} />
          ))}
        </View>

        <SubLabel>Segmented · max three · 44 pt</SubLabel>
        <Segments
          options={[
            { value: "driving", label: "Driving" },
            { value: "walking", label: "Walking" },
            { value: "transit", label: "Transit" },
          ]}
          value={seg}
          onChange={setSeg}
        />
        <Segments
          options={[
            { value: "monthly", label: "Monthly" },
            { value: "annual", label: "Annual" },
          ]}
          value={period}
          onChange={setPeriod}
        />

        <SubLabel>Switch · checkbox · radio</SubLabel>
        <View className="flex-row items-center gap-5">
          <Toggle value={toggleOn} onValueChange={setToggleOn} accessibilityLabel="Example switch" />
          <View className={cn("size-6 rounded-md border", toggleOn ? "bg-ink" : "border-ink-muted")}>
            {toggleOn ? <Icon name="check" size={16} tone="inverse" /> : null}
          </View>
          <View className="size-6 rounded-full border-ink bg-surface" style={{ borderWidth: 7 }} />
          <View className="size-6 rounded-full border border-ink-muted" />
        </View>

        <SubLabel>Badges and tags</SubLabel>
        <View className="flex-row items-center gap-3">
          <View className="h-6 min-w-6 items-center justify-center rounded-full bg-ink px-1.5">
            <Text variant="footnote" tone="inverse" className="font-jakarta-semibold">1</Text>
          </View>
          <View className="h-7 items-center justify-center rounded-sm bg-ink px-2.5">
            <Text variant="caption" tone="inverse" className="font-jakarta-semibold">Staff only</Text>
          </View>
          <View className="size-2 rounded-full bg-accent" />
          <Text variant="footnote" tone="muted">Unread dot</Text>
        </View>

        <SubLabel>Progress</SubLabel>
        <PageDots count={3} index={1} />
        <View className="flex-row gap-1">
          {Array.from({ length: 9 }, (_, index) => (
            <View key={index} className={cn("h-1 flex-1 rounded-full", index < 4 ? "bg-lavender" : "bg-border")} />
          ))}
        </View>
        <View className="h-1.5 overflow-hidden rounded-full bg-border">
          <View className="h-full rounded-full bg-lavender" style={{ width: "60%" }} />
        </View>
        <Text variant="footnote" tone="muted">Dots: active lavender, inactive border · nine-segment setup bar · upload progress</Text>
      </Section>

      <Section title="Alerts, empty, loading" description="Errors sit inline above content: cause, meaning, next step.">
        <SubLabel>Alerts · 16 radius soft tint · dismissible</SubLabel>
        <Notice tone="danger" message="Neo is not reachable right now. Please try again." action={{ label: "Try again", onPress: () => {} }} />
        <Notice tone="info" message="Wait a moment before requesting another code." />
        <Notice tone="success" title="Request sent" message="Your interest was sent. The person moving out has to agree before contact details are shared." />
        <Notice tone="warning" title="Finish your pass purchase" />
        <SubLabel>Empty state · 56 pt tile · max width 300</SubLabel>
        <View className="items-center rounded-lg bg-surface px-4 py-6">
          <View className="size-14 items-center justify-center rounded-lg bg-lavender-soft">
            <Icon name="calendar" size={26} tone="accent" />
          </View>
          <Text variant="title" className="mt-4">No visits yet</Text>
          <View className="mt-5 w-full">
            <Button title="Find an apartment" variant="secondary" />
          </View>
        </View>
        <SubLabel>Skeleton · 1.2 s pulse · static with Reduce Motion</SubLabel>
        <Card className="gap-4">
          <View className="flex-row items-center gap-3">
            <Skeleton className="size-9 rounded-md" />
            <View className="flex-1 gap-2">
              <Skeleton className="h-4 w-3/5 rounded-sm" />
              <Skeleton className="h-3 w-2/5 rounded-sm" />
            </View>
          </View>
          <Skeleton className="h-3.5 w-full rounded-sm" />
          <Skeleton className="h-3.5 w-3/5 rounded-sm" />
          <Skeleton className="h-11 w-full rounded-full" />
        </Card>
        <SubLabel>Pull to refresh · keeps old content</SubLabel>
        <Card variant="muted" className="items-center" style={{ paddingVertical: 16 }}>
          <Spinner accessibilityLabel="Refreshing" />
        </Card>
      </Section>

      <Section title="Icons" description="SF Symbols-equivalent · 24 pt · 1.8 pt stroke · round caps · filled only for the selected tab.">
        <View className="flex-row flex-wrap gap-2">
          {ICONS.map((item) => (
            <View key={item.label} className="items-center gap-1.5 rounded-md border border-border px-1 py-3" style={{ width: "23%" }}>
              <Icon name={item.name} size={24} tone="ink" />
              <Text variant="footnote" tone="muted" className="text-center">{item.label}</Text>
            </View>
          ))}
        </View>
        <SubLabel>Custom icons</SubLabel>
        <View className="flex-row gap-2">
          {[
            { label: "Pass", name: "ticket" as IconName },
            { label: "Inspection", name: "clipboard" as IconName },
            { label: "Selected tab (filled)", name: "homeFill" as IconName },
          ].map((item) => (
            <View key={item.label} className="flex-1 items-center gap-1.5 rounded-md border border-ink bg-lavender-soft px-1 py-3">
              <Icon name={item.name} size={24} tone="ink" />
              <Text variant="footnote" tone="muted" className="text-center">{item.label}</Text>
            </View>
          ))}
        </View>
      </Section>

      <Section title="Lists, cards, timeline, media" description="Rows 56–64 pt · inset divider · chevron.">
        <SubLabel>List rows</SubLabel>
        <ListGroup>
          <ListRow icon="person" title="Personal info" first onPress={() => {}} />
          <ListRow icon="bell" title="Notifications" subtitle="Phone alerts and what you get told about" onPress={() => {}} />
          <ListRow
            title="Gwarinpa, Abuja"
            leading={
              <View className="h-13 w-12 items-center justify-center rounded-md bg-lavender-soft">
                <Text variant="footnote" className="font-jakarta-semibold">Oct</Text>
                <Text variant="title" className="tabular-nums">28</Text>
              </View>
            }
            trailing={<Pill label="Visit scheduled" tone="info" icon="calendar" />}
            onPress={() => {}}
          />
        </ListGroup>

        <SubLabel>Stat tiles</SubLabel>
        <StatsCard items={[{ label: "Searches", value: 1 }, { label: "Listings", value: 1 }, { label: "Matches", value: 1 }]} />

        <SubLabel>Card · 16 radius · 20 pt padding</SubLabel>
        <Card>
          <Text variant="cardTitle" className="tabular-nums">₦3,500,000</Text>
          <Text variant="caption" tone="muted" className="mt-1">Annual rent</Text>
          <Text variant="caption" className="mt-2">2 bedroom · Gwarinpa, Abuja</Text>
        </Card>

        <SubLabel>Timeline · done ink · current lavender · future border</SubLabel>
        <Card>
          <Timeline steps={TIMELINE} />
        </Card>

        <SubLabel>Photo slot · missing media</SubLabel>
        <View className="flex-row gap-2">
          <View className="flex-1" style={{ aspectRatio: 4 / 5 }}>
            <PhotoSlot className="h-full rounded-lg" label="Photo slot" />
          </View>
          <NoMediaBlock className="flex-1 rounded-lg" style={{ aspectRatio: 4 / 5 }} />
        </View>

        <SubLabel>Map · OpenStreetMap light · area only / private pin</SubLabel>
        <View className="gap-2">
          {["Area only", "Private pin"].map((label) => (
            <View key={label} className="relative h-35 items-center justify-center overflow-hidden rounded-lg bg-surface-muted">
              <View className="size-16 rounded-full bg-accent opacity-20" />
              <View className="absolute bottom-1.5 right-1.5 rounded-sm bg-surface px-1 py-0.5">
                <Text variant="footnote" tone="muted">© OpenStreetMap contributors</Text>
              </View>
              <Text variant="footnote" tone="muted" className="absolute left-2 top-2">{label}</Text>
            </View>
          ))}
        </View>
        <Text variant="footnote" tone="muted">
          Attribution bottom-right 10 pt. Lavender 32 pt pin is the member’s private pin; never shown to renters. No red pins.
        </Text>
      </Section>

      <Section title="Navigation and sheet" description="Native iOS tab bar · pushed flows hide tabs · 44 pt circular back.">
        <SubLabel>Header — pushed page</SubLabel>
        <Card style={{ paddingVertical: 8 }}>
          <View className="flex-row items-center justify-between">
            <NavBack onPress={() => {}} />
            <View className="h-7 items-center justify-center rounded-sm bg-ink px-2.5">
              <Text variant="caption" tone="inverse" className="font-jakarta-semibold">Staff only</Text>
            </View>
          </View>
        </Card>

        <SubLabel>Avatar · initial and fallback</SubLabel>
        <View className="flex-row items-center gap-3">
          <View className="size-11 items-center justify-center rounded-full bg-lavender-soft">
            <Text variant="label" className="font-jakarta-bold">A</Text>
          </View>
          <View className="size-11 items-center justify-center rounded-full bg-lavender-soft">
            <Icon name="person" size={20} tone="ink" />
          </View>
          <View className="size-22 items-center justify-center rounded-full bg-lavender-soft">
            <Text variant="stayTitle" className="font-jakarta-bold">A</Text>
          </View>
        </View>

        <SubLabel>Tab bar — Home selected (filled), others #9AA1B4</SubLabel>
        <View className="overflow-hidden rounded-lg border border-border">
          <View className="h-20 flex-row border-t border-border bg-surface px-1 pt-1.5">
            {[
              { label: "Home", icon: "homeFill" as IconName, selected: true },
              { label: "Search", icon: "search" as IconName },
              { label: "Listings", icon: "listings" as IconName },
              { label: "Connections", icon: "people" as IconName },
              { label: "More", icon: "more" as IconName },
            ].map((tab) => (
              <View key={tab.label} className="flex-1 items-center gap-0.5 pt-1">
                <Icon name={tab.icon} size={22} tone={tab.selected ? "ink" : "subtle"} />
                <Text variant="footnote" tone={tab.selected ? "ink" : "subtle"} className={tab.selected ? "font-jakarta-semibold" : undefined}>
                  {tab.label}
                </Text>
              </View>
            ))}
          </View>
        </View>
        <Text variant="footnote" tone="muted">No tab-switch animation. Tab tint excluded from the one-yellow rule (tint is ink).</Text>

        <SubLabel>Bottom sheet · 24 top radius · 36 × 5 grabber · 45% scrim</SubLabel>
        <View className="relative h-72 overflow-hidden rounded-lg border border-border">
          <View className="absolute inset-0 bg-scrim" />
          <View className="absolute inset-x-0 bottom-0 rounded-t-xl bg-surface px-5 pb-5">
            <View className="mx-auto my-2 h-1.5 w-9 rounded-full bg-border" />
            <Text variant="title">Send interest?</Text>
            <Text tone="muted" className="mt-2">
              Sending interest shares your contact details only if the person moving out agrees in return.
            </Text>
            <Button title="Send interest" className="mt-4" />
          </View>
        </View>
        <Text variant="footnote" tone="muted">Sheet 320 ms spring; fades under Reduce Motion. Content or half detent.</Text>
      </Section>

      <Section title="Motion" description="No fake progress, no urgency theatre.">
        <View className="overflow-hidden rounded-lg border border-border bg-surface">
          <View className="flex-row border-b border-border bg-surface-muted px-3 py-2">
            <Text variant="footnote" className="flex-1 font-jakarta-semibold">Element</Text>
            <Text variant="footnote" className="flex-1 font-jakarta-semibold">Default</Text>
            <Text variant="footnote" className="flex-1 font-jakarta-semibold">Reduce Motion</Text>
          </View>
          {MOTION_ROWS.map((row, index) => (
            <View key={row[0]} className={cn("flex-row px-3 py-2.5", index > 0 && "border-t border-border")}>
              <Text variant="caption" className="flex-1">{row[0]}</Text>
              <Text variant="caption" tone="muted" className="flex-1">{row[1]}</Text>
              <Text variant="caption" tone="muted" className="flex-1">{row[2]}</Text>
            </View>
          ))}
        </View>
        <Card variant="muted">
          <Text variant="caption" tone="muted">
            Countdowns (Resend in 28s, pass time left) tick once per second as plain text — never animated or coloured for
            urgency. Implementation tokens: press {motion.press.duration} ms at {motion.press.scale}, base {motion.base} ms,
            reduced-motion paths fade.
          </Text>
        </Card>
      </Section>

      <Section
        title="Legacy"
        description="Kept in the repository, never reachable in the shipped flow."
      >
        <Card variant="muted" className="gap-3">
          <View className="flex-row items-start gap-3">
            <View className="size-11 items-center justify-center rounded-md bg-danger-soft">
              <Icon name="warning" size={22} tone="danger" />
            </View>
            <Text variant="title" className="flex-1">
              Retire: old Roam stay/book/ask/policies screens.
            </Text>
          </View>
          <Divider />
          {RETIRED.map((screen) => (
            <View key={screen.route} className="gap-0.5">
              <Text variant="label" className="font-jakarta-semibold">{screen.route}</Text>
              <Text variant="footnote" tone="muted">{screen.purpose} · retired</Text>
            </View>
          ))}
          <Text variant="footnote" tone="muted">
            Their routes stay guarded off in the root stack and their files are not deleted. The Neo Homes flow replaces
            them with Search, Listings, Connections, Visits and this internal system page.
          </Text>
        </Card>
      </Section>

      <View className="items-center gap-2 pt-2">
        <Wordmark size="md" />
        <Text variant="footnote" tone="muted">Neo Homes · design system · internal</Text>
      </View>
    </ScrollView>
  );
}

/* ------------------------------------------------------------------ */
/* Building blocks                                                     */
/* ------------------------------------------------------------------ */

function Section({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <View className="gap-4">
      <View className="gap-1">
        <Text variant="caption" tone="muted" className="font-jakarta-medium">Design system</Text>
        <Text variant="heading" accessibilityRole="header">{title}</Text>
        <Text variant="caption" tone="muted">{description}</Text>
      </View>
      <View className="gap-4">{children}</View>
    </View>
  );
}

function SubLabel({ children }: { children: string }) {
  return (
    <Text variant="footnote" tone="muted" className="mt-2 font-jakarta-semibold">
      {children}
    </Text>
  );
}
