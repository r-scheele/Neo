// Business demonstration (section 11): one set of tools, arranged per kind of work.
// Selecting a type swaps the sample conversation and figures, not the layout.

export const BUSINESS_TYPES = [
  {
    id: "store", label: "Shop", capability: "sell",
    ask: "How is my shop doing today?",
    stats: [{ label: "Orders", value: "9" }, { label: "Paid", value: "₦166,500" }, { label: "To pack", value: "3" }],
  },
  {
    id: "estate", label: "Property", capability: "homes",
    ask: "How many inspections this week?",
    stats: [{ label: "Enquiries", value: "26" }, { label: "Inspections", value: "11" }, { label: "Listings", value: "40" }],
  },
  {
    id: "academy", label: "School", capability: "academy",
    ask: "Who has paid the second instalment?",
    stats: [{ label: "Enrolled", value: "164" }, { label: "Paid", value: "128" }, { label: "Still owing", value: "36" }],
  },
  {
    id: "sports", label: "Sports", capability: "competition",
    ask: "How is registration going?",
    stats: [{ label: "Teams", value: "13/32" }, { label: "Fees", value: "₦1.3m" }, { label: "Missing IDs", value: "4" }],
  },
  {
    id: "travel", label: "Travel", capability: "travel",
    ask: "Is everyone ready for Zanzibar?",
    stats: [{ label: "Travellers", value: "31/40" }, { label: "Passports", value: "24" }, { label: "Paid in full", value: "18" }],
  },
  {
    id: "events", label: "Events", capability: "events",
    ask: "How are tickets selling?",
    stats: [{ label: "Sold", value: "588" }, { label: "Takings", value: "₦9.9m" }, { label: "Checked in", value: "0" }],
  },
  {
    id: "services", label: "Services", capability: "onboarding",
    ask: "Any new clients?",
    stats: [{ label: "New", value: "7" }, { label: "In review", value: "3" }, { label: "Approved", value: "21" }],
  },
  {
    id: "membership", label: "Clubs", capability: "payments",
    ask: "Who has paid March dues?",
    stats: [{ label: "Paid", value: "214/300" }, { label: "Collected", value: "₦1.07m" }, { label: "Owing", value: "86" }],
  },
];
