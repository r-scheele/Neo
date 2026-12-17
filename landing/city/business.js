// Business demonstration (section 11): one set of tools, arranged per kind of work.
// Selecting a type swaps the sample conversation and figures, not the layout.

export const BUSINESS_TYPES = [
  {
    id: "store", label: "Shop", capability: "sell",
    ask: "I sell clothes on Instagram and WhatsApp. I want my orders and payments in one place.",
    reply: "Your products go into one shop link. Orders, payments and delivery updates come to this chat.",
    workflow: ["Customer orders in the chat", "Payment checked", "You pack the order", "Rider delivers"],
    dashboard: { title: "Today", stats: [{ label: "Orders", value: "9" }, { label: "Paid", value: "₦166,500" }, { label: "To pack", value: "3" }] },
  },
  {
    id: "estate", label: "Estate agent", capability: "homes",
    ask: "I manage 40 rentals in Abuja and I keep losing track of inspection requests.",
    reply: "Each listing gets its own enquiries and inspection times. Contacts are shared only after both sides agree.",
    workflow: ["Renter asks about a listing", "Inspection booked", "You confirm", "Reminder the day before"],
    dashboard: { title: "This week", stats: [{ label: "Enquiries", value: "26" }, { label: "Inspections", value: "11" }, { label: "Listings", value: "40" }] },
  },
  {
    id: "academy", label: "School or academy", capability: "academy",
    ask: "We have 200 students paying ₦150,000 each in three instalments, and parents want updates.",
    reply: "One record per student, with documents, an instalment plan and receipts sent to parents.",
    workflow: ["Student applies", "Documents checked", "First instalment paid", "Receipt sent to parent"],
    dashboard: { title: "Second instalment", stats: [{ label: "Enrolled", value: "164" }, { label: "Paid", value: "128" }, { label: "Still owing", value: "36" }] },
  },
  {
    id: "sports", label: "Sports competition", capability: "competition",
    ask: "32 teams, 18 players each, ₦100,000 per team, and every player needs an ID.",
    reply: "Teams register and add their players, upload IDs and pay. You approve each team.",
    workflow: ["Team registers", "Players added", "Fee checked", "You approve"],
    dashboard: { title: "Community Cup", stats: [{ label: "Teams", value: "13/32" }, { label: "Fees", value: "₦1.3m" }, { label: "Missing IDs", value: "4" }] },
  },
  {
    id: "travel", label: "Travel agent", capability: "travel",
    ask: "I run group trips. Every traveller sends a passport, pays a deposit, then pays the rest in instalments.",
    reply: "Travellers sign up and upload documents. You see who has paid and who is missing what.",
    workflow: ["Traveller signs up", "Passport uploaded", "Deposit paid", "Itinerary sent"],
    dashboard: { title: "Zanzibar, Easter", stats: [{ label: "Travellers", value: "31/40" }, { label: "Passports", value: "24" }, { label: "Paid in full", value: "18" }] },
  },
  {
    id: "events", label: "Event organiser", capability: "events",
    ask: "I need regular and VIP tickets, a guest list and quick check-in at the door.",
    reply: "Guests buy in the chat and get a check-in code. You see sales and arrivals as they happen.",
    workflow: ["Guest buys a ticket", "Payment checked", "Reminder the day before", "Checked in at the door"],
    dashboard: { title: "Afrobeats Live", stats: [{ label: "Sold", value: "588" }, { label: "Takings", value: "₦9.9m" }, { label: "Checked in", value: "0" }] },
  },
  {
    id: "services", label: "Professional firm", capability: "onboarding",
    ask: "New clients should fill a form and send their documents, then my team approves them.",
    reply: "Clients fill the form in the chat. Your team reviews it and Neo sends the confirmation.",
    workflow: ["Client fills the form", "Documents checked", "Your team approves", "Client confirmed"],
    dashboard: { title: "New clients", stats: [{ label: "New", value: "7" }, { label: "In review", value: "3" }, { label: "Approved", value: "21" }] },
  },
  {
    id: "membership", label: "Association or club", capability: "payments",
    ask: "Our association collects ₦5,000 monthly dues from 300 members and we chase late payers by hand.",
    reply: "Each member gets a request, payments are checked, and late payers get a polite reminder.",
    workflow: ["Request sent", "Member pays", "Payment checked", "Reminder to late payers"],
    dashboard: { title: "March dues", stats: [{ label: "Paid", value: "214/300" }, { label: "Collected", value: "₦1.07m" }, { label: "Owing", value: "86" }] },
  },
];
