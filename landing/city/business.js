// Business platform demonstration (section 11): one set of reusable components,
// configured per business type. Selecting a type swaps the data, not the layout.

export const SHARED_CAPABILITIES = [
  "Dynamic forms", "Structured records", "Document collection", "Payments", "Instalments", "Approval workflows",
  "Scheduling", "Messaging", "Reporting", "Roles and permissions", "Automation", "Document generation",
  "Customer management", "Dynamic interfaces", "External integrations", "Operational insights",
];

export const BUSINESS_TYPES = [
  {
    id: "store", label: "Online store", capability: "sell",
    ask: "I sell clothes on Instagram and WhatsApp. I want orders and payments in one place.",
    reply: "Your products become a shop link. Orders, payments and delivery updates arrive in this chat.",
    form: { title: "Product", fields: [{ label: "Name", value: "Adire midi dress" }, { label: "Price", value: "₦18,500" }, { label: "Stock", value: "12" }] },
    workflow: ["Customer orders in chat", "Payment verified", "Shop packs order", "Rider delivers"],
    dashboard: { title: "Today", stats: [{ label: "Orders", value: "9" }, { label: "Paid", value: "₦166,500" }, { label: "To pack", value: "3" }] },
  },
  {
    id: "estate", label: "Real estate agency", capability: "homes",
    ask: "I manage 40 rental listings in Abuja and lose track of inspection requests.",
    reply: "Each listing gets enquiries, inspection slots and follow-ups, with contacts shared only after both sides agree.",
    form: { title: "Listing", fields: [{ label: "Type", value: "3-bed duplex" }, { label: "Area", value: "Jabi" }, { label: "Rent", value: "₦7m/yr" }] },
    workflow: ["Renter enquires", "Inspection booked", "Agent confirms", "Reminder before visit"],
    dashboard: { title: "This week", stats: [{ label: "Enquiries", value: "26" }, { label: "Inspections", value: "11" }, { label: "Listings", value: "40" }] },
  },
  {
    id: "academy", label: "Training academy", capability: "academy",
    ask: "200 students, ₦150,000 each in three instalments, and parents want updates.",
    reply: "Admissions, documents, a tuition plan and parent updates, with one record per student.",
    form: { title: "Admission", fields: [{ label: "Student", value: "Chiamaka Obi" }, { label: "Class", value: "Data Analysis · Cohort 4" }, { label: "Plan", value: "3 × ₦50,000" }] },
    workflow: ["Student applies", "Documents checked", "Instalment 1 paid", "Parent receipt sent"],
    dashboard: { title: "Cohort 4", stats: [{ label: "Enrolled", value: "164" }, { label: "Paid", value: "₦7.4m" }, { label: "Attendance", value: "92%" }] },
  },
  {
    id: "sports", label: "Sports competition", capability: "competition",
    ask: "32 teams, 18 players each, ₦100,000 per team, with ID checks.",
    reply: "Team and player registration, ID collection, fee verification and approvals, then fixtures.",
    form: { title: "Team", fields: [{ label: "Team", value: "Surulere Strikers FC" }, { label: "Players", value: "18 of 18" }, { label: "Fee", value: "₦100,000" }] },
    workflow: ["Team registers", "Players added", "Fee verified", "Organiser approves"],
    dashboard: { title: "Community Cup", stats: [{ label: "Teams", value: "13/32" }, { label: "Fees", value: "₦1.3m" }, { label: "Missing IDs", value: "4" }] },
  },
  {
    id: "travel", label: "Travel agency", capability: "travel",
    ask: "Group trips with passports, deposits and instalments for every traveller.",
    reply: "Traveller sign-up, document collection, instalment tracking and itinerary updates.",
    form: { title: "Traveller", fields: [{ label: "Name", value: "Adaeze Nwosu" }, { label: "Passport", value: "Uploaded" }, { label: "Paid", value: "2 of 3" }] },
    workflow: ["Traveller registers", "Passport uploaded", "Deposit paid", "Itinerary shared"],
    dashboard: { title: "Zanzibar · Easter", stats: [{ label: "Travellers", value: "31/40" }, { label: "Docs", value: "24" }, { label: "Paid in full", value: "18" }] },
  },
  {
    id: "events", label: "Event organiser", capability: "events",
    ask: "Regular and VIP tickets, a guest list and fast check-in at the door.",
    reply: "Ticket tiers, verified payments, guest reminders and check-in codes in each guest's chat.",
    form: { title: "Ticket tier", fields: [{ label: "Tier", value: "VIP table (4)" }, { label: "Price", value: "₦120,000" }, { label: "Available", value: "20" }] },
    workflow: ["Guest buys ticket", "Payment verified", "Reminder sent", "Checked in"],
    dashboard: { title: "Afrobeats Live", stats: [{ label: "Sold", value: "588" }, { label: "Revenue", value: "₦9.9m" }, { label: "Checked in", value: "0" }] },
  },
  {
    id: "services", label: "Professional services", capability: "onboarding",
    ask: "New clients should fill a form, send documents and get approved by my team.",
    reply: "Client intake, document requests, team approval and an automatic confirmation.",
    form: { title: "Client intake", fields: [{ label: "Company", value: "Adebayo & Sons Ltd" }, { label: "Service", value: "Bookkeeping" }, { label: "CAC", value: "Uploaded" }] },
    workflow: ["Client submits form", "Documents checked", "Team approves", "Client confirmed"],
    dashboard: { title: "Onboarding", stats: [{ label: "New", value: "7" }, { label: "In review", value: "3" }, { label: "Approved", value: "21" }] },
  },
  {
    id: "membership", label: "Membership organisation", capability: "payments",
    ask: "Our association collects monthly dues from 300 members and chases late payers by hand.",
    reply: "Member records, dues requests, verified payments and polite reminders, without a spreadsheet.",
    form: { title: "Dues request", fields: [{ label: "For", value: "March dues" }, { label: "Amount", value: "₦5,000" }, { label: "Members", value: "300" }] },
    workflow: ["Request sent", "Member pays", "Payment verified", "Late payers reminded"],
    dashboard: { title: "March dues", stats: [{ label: "Paid", value: "214/300" }, { label: "Collected", value: "₦1.07m" }, { label: "Reminders", value: "86" }] },
  },
];
