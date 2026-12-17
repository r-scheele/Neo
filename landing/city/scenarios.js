// Deterministic demonstration scripts.
//
// Each scenario is a small state machine. A step holds what Neo says (a bounded set
// of WhatsApp-style message types rendered by chat.js) and the choices the visitor
// can make. No step executes code, sends data or charges money; `city` names the
// scene event the 3D city plays when the step is shown.
//
// Message types (the component registry): text, buttons, list, products, listings,
// form, builder, dashboard, payment, timeline, link, status, done.

import { formatNaira } from "./intent.js";

const naira = (value) => formatNaira(value);

/** Slot-aware text: "{place|Gwarinpa}" uses the visitor's place or the default. */
export function fill(template, slots = {}) {
  return String(template).replace(/\{(\w+)\|([^}]*)\}/g, (_, key, fallback) => {
    const value = slots[key];
    if (value === undefined || value === null || value === "") return fallback;
    if (key === "budget") return naira(Number(value));
    return String(value);
  });
}

export const SCENARIOS = {
  shop: {
    capability: "shop",
    title: "Find white sneakers",
    start: "intro",
    steps: {
      intro: {
        city: "discover",
        neo: [{ type: "text", text: "Happy to help you shop. What size do you wear?" }],
        user: "I need a pair of white sneakers under {budget|₦40,000}.",
        choices: [
          { label: "Size 42", next: "options", set: { size: 42 } },
          { label: "Size 43", next: "options", set: { size: 43 } },
          { label: "Size 44", next: "options", set: { size: 44 } },
        ],
      },
      options: {
        city: "discover",
        neo: [
          { type: "text", text: "Three sample pairs in size {size|43}. On WhatsApp you'd see what sellers actually have in stock at your budget." },
          {
            type: "products",
            items: [
              { id: "court", name: "Court Classic", shop: "Yaba Kicks", price: 34500, stock: "3 left", tone: "#f4f1ea" },
              { id: "runner", name: "Cloud Runner", shop: "Ikeja Sole Store", price: 38900, stock: "In stock", tone: "#e9eef2" },
              { id: "canvas", name: "Canvas Low", shop: "Lekki Steps", price: 27000, stock: "In stock", tone: "#efe9e1" },
            ],
          },
        ],
        choices: [
          { label: "Order Court Classic", next: "checkout", set: { product: "Court Classic", price: 34500 } },
          { label: "Order Cloud Runner", next: "checkout", set: { product: "Cloud Runner", price: 38900 } },
          { label: "Order Canvas Low", next: "checkout", set: { product: "Canvas Low", price: 27000 } },
        ],
      },
      checkout: {
        city: "order",
        neo: [
          { type: "text", text: "{product|Court Classic}, size {size|43}. Delivery to Yaba is ₦2,500." },
          { type: "payment", label: "Order total", amountKey: "price", extra: 2500 },
        ],
        choices: [{ label: "Pay (sample)", next: "merchant", pay: true }],
      },
      merchant: {
        city: "payment",
        neo: [
          { type: "status", state: "completed", text: "Payment checked. Your order is with the shop." },
          {
            type: "timeline",
            title: "Your order",
            items: [
              { label: "Order placed", state: "done" },
              { label: "Shop confirmed stock", state: "done" },
              { label: "Packed for dispatch", state: "active" },
              { label: "Out for delivery", state: "todo" },
            ],
          },
          { type: "text", text: "The shop got the order in its own Neo chat at the same time." },
        ],
        done: true,
      },
    },
  },

  sell: {
    capability: "sell",
    title: "Sell from a chat",
    start: "intro",
    steps: {
      intro: {
        city: "discover",
        neo: [
          { type: "text", text: "Let's set up your shop. What do you sell?" },
        ],
        user: "I want to sell clothes.",
        choices: [
          { label: "Ready-to-wear", next: "add", set: { category: "ready-to-wear" } },
          { label: "Fabrics and aso ebi", next: "add", set: { category: "fabrics" } },
          { label: "Shoes and bags", next: "add", set: { category: "shoes and bags" } },
        ],
      },
      add: {
        city: "storefront",
        neo: [
          { type: "text", text: "Send a photo and a price and I'll turn it into a product. Here's one from a sample shop:" },
          {
            type: "form",
            title: "New product",
            fields: [
              { label: "Name", value: "Adire midi dress" },
              { label: "Price", value: "₦18,500" },
              { label: "Sizes", value: "S · M · L" },
              { label: "In stock", value: "12" },
            ],
          },
        ],
        choices: [{ label: "Publish it", next: "orders" }],
      },
      orders: {
        city: "order",
        neo: [
          { type: "text", text: "It's in your shop. Here's today so far:" },
          {
            type: "dashboard",
            title: "Today",
            stats: [
              { label: "New orders", value: "3" },
              { label: "Paid", value: "₦55,500" },
              { label: "Low stock", value: "1" },
            ],
            rows: [
              { label: "Order #1042 · Adire midi dress (M)", value: "Paid · to pack" },
              { label: "Order #1041 · Linen two-piece", value: "Awaiting payment" },
              { label: "Order #1039 · Adire midi dress (S)", value: "Delivered" },
            ],
          },
        ],
        choices: [{ label: "Mark #1042 as packed", next: "done" }],
      },
      done: {
        city: "delivery",
        neo: [
          { type: "status", state: "completed", text: "Marked as packed. The buyer has been told and a rider is booked." },
          { type: "text", text: "Stock updated: 11 left." },
        ],
        done: true,
      },
    },
  },

  homes: {
    capability: "homes",
    title: "Find a two-bedroom",
    start: "intro",
    steps: {
      intro: {
        city: "discover",
        neo: [
          { type: "text", text: "Furnished or unfurnished? I'll show you what's available in {place|Gwarinpa} for {budget|₦4 million} a year or less." },
        ],
        user: "I'm looking for a two-bedroom flat in {place|Gwarinpa}. My budget is {budget|₦4 million}.",
        choices: [
          { label: "Furnished", next: "listings", set: { furnishing: "Furnished" } },
          { label: "Unfurnished", next: "listings", set: { furnishing: "Unfurnished" } },
          { label: "Either is fine", next: "listings", set: { furnishing: "Either" } },
        ],
      },
      listings: {
        city: "discover",
        neo: [
          { type: "text", text: "These three are samples. On WhatsApp you'd see real listings that fit your budget and rooms." },
          {
            type: "listings",
            items: [
              { title: "2-bed flat, 3rd Avenue", area: "{place|Gwarinpa}", price: "₦3.5m/yr", detail: "Unfurnished · prepaid meter · parking", tone: "#e7efe9" },
              { title: "2-bed serviced apartment", area: "{place|Gwarinpa}", price: "₦3.9m/yr", detail: "Furnished · 24h power · gym", tone: "#e9ecf3" },
              { title: "2-bed terrace", area: "{place|Gwarinpa} Estate", price: "₦3.2m/yr", detail: "Unfurnished · borehole · BQ", tone: "#f1ebe3" },
            ],
          },
          { type: "text", text: "The exact address and the agent's number stay private until you both agree to meet." },
        ],
        choices: [
          { label: "Inspect 2-bed flat", next: "slot", set: { listing: "2-bed flat, 3rd Avenue" } },
          { label: "Inspect serviced", next: "slot", set: { listing: "2-bed serviced apartment" } },
          { label: "Inspect terrace", next: "slot", set: { listing: "2-bed terrace" } },
        ],
      },
      slot: {
        city: "inspection",
        neo: [{ type: "text", text: "When can you view the {listing|2-bed flat}?" }],
        choices: [
          { label: "Sat 10:00", next: "booked", set: { time: "Saturday at 10:00" } },
          { label: "Sat 14:00", next: "booked", set: { time: "Saturday at 14:00" } },
          { label: "Mon 17:30", next: "booked", set: { time: "Monday at 17:30" } },
        ],
      },
      booked: {
        city: "inspection",
        neo: [
          { type: "status", state: "completed", text: "Inspection requested for {time|Saturday at 10:00}." },
          { type: "text", text: "The agent confirms in their own chat. I'll remind you the evening before, and send directions once you've both agreed." },
        ],
        done: true,
      },
      list: {
        city: "storefront",
        neo: [
          { type: "text", text: "Let's list your property. The exact address stays private until you and a renter both agree to meet." },
          {
            type: "form",
            title: "Listing draft",
            fields: [
              { label: "Type", value: "2-bedroom flat" },
              { label: "Area", value: "{place|Gwarinpa}" },
              { label: "Rent", value: "₦3.5m per year" },
              { label: "Photos", value: "6 uploaded" },
            ],
          },
        ],
        user: "I want to list my flat.",
        choices: [{ label: "Submit for review", next: "listed" }],
      },
      listed: {
        city: "inspection",
        neo: [{ type: "status", state: "completed", text: "Submitted. You'll see enquiries and inspection requests here." }],
        done: true,
      },
    },
  },

  registration: {
    capability: "registration",
    title: "Create a registration",
    start: "intro",
    steps: {
      intro: {
        city: "discover",
        neo: [
          {
            type: "list",
            text: "Tell me who should register and I'll prepare the form, payments and approvals.",
            button: "Choose a template",
            rows: [
              { label: "Football competition", description: "Teams, players, fees", goto: "competition" },
              { label: "School admission", description: "Students, tuition, documents", goto: "academy" },
              { label: "Event guests", description: "Tickets, check-in", goto: "events" },
              { label: "Group trip", description: "Travellers, instalments", goto: "travel" },
              { label: "Client onboarding", description: "Forms, approvals", goto: "onboarding" },
            ],
          },
        ],
        user: "I want to create a registration.",
      },
    },
  },

  competition: {
    capability: "competition",
    title: "32-team football competition",
    start: "intro",
    steps: {
      intro: {
        city: "assemble",
        neo: [
          { type: "text", text: "Got it: {teams|32} teams, {players|18} players each, {budget|₦100,000} per team. Here's the registration I've prepared:" },
          {
            type: "builder",
            title: "Lagos Community Cup · registration",
            blocks: [
              { label: "Team information", detail: "Team name, colours, home ground, captain" },
              { label: "Players × {players|18}", detail: "Repeatable: name, date of birth, position, photo" },
              { label: "Documents", detail: "Player ID and parent consent for under-18s" },
              { label: "Payment", detail: "{budget|₦100,000} per team, verified before approval" },
              { label: "Approval", detail: "Organiser reviews each team before it is confirmed" },
              { label: "Share link", detail: "One link for all {teams|32} teams, closes when full" },
            ],
          },
        ],
        user: "I want to organise a football competition for {teams|32} teams. Each team should register {players|18} players and pay {budget|₦100,000}.",
        choices: [{ label: "See a team register", next: "team" }],
      },
      team: {
        city: "register",
        neo: [
          { type: "text", text: "This is what a team manager sees after opening your link:" },
          {
            type: "form",
            title: "Surulere Strikers FC",
            fields: [
              { label: "Captain", value: "Tunde Adebayo" },
              { label: "Players", value: "18 of {players|18} added" },
              { label: "Documents", value: "18 IDs uploaded" },
              { label: "Fee", value: "{budget|₦100,000}" },
            ],
          },
        ],
        choices: [{ label: "Pay the team fee (sample)", next: "verified", pay: true }],
      },
      verified: {
        city: "payment",
        neo: [
          { type: "status", state: "completed", text: "Payment checked for Surulere Strikers FC." },
          { type: "text", text: "Here's the organiser's view. One team is waiting for your approval." },
        ],
        choices: [{ label: "Approve the team", next: "dashboard" }],
      },
      dashboard: {
        city: "approved",
        neo: [
          {
            type: "dashboard",
            title: "Lagos Community Cup",
            stats: [
              { label: "Teams approved", value: "13/{teams|32}" },
              { label: "Fees paid", value: "₦1.3m" },
              { label: "Awaiting docs", value: "4" },
            ],
            rows: [
              { label: "Surulere Strikers FC", value: "Approved · confirmation sent" },
              { label: "Ajegunle United", value: "Paid · 2 IDs missing" },
              { label: "Yaba Warriors", value: "Reminder scheduled" },
            ],
          },
          { type: "status", state: "completed", text: "The captain got a confirmation. Teams with missing documents get a reminder." },
        ],
        done: true,
      },
    },
  },

  academy: {
    capability: "academy",
    title: "Academy admissions and tuition",
    start: "intro",
    steps: {
      intro: {
        city: "assemble",
        neo: [
          { type: "text", text: "Here's a setup for {students|200} students paying {budget|₦150,000} in three instalments:" },
          {
            type: "builder",
            title: "Bright Minds Academy · admissions",
            blocks: [
              { label: "Student record", detail: "Name, date of birth, class, guardian contact" },
              { label: "Documents", detail: "Birth certificate, passport photo, last report card" },
              { label: "Tuition plan", detail: "3 instalments of ₦50,000: Jan, Apr, Sep" },
              { label: "Parent updates", detail: "Attendance, receipts and reminders on WhatsApp" },
              { label: "Certificates", detail: "Issued when all fees and attendance are complete" },
            ],
          },
        ],
        user: "I'm starting a training academy for {students|200} students. Each student will pay {budget|₦150,000} in three instalments.",
        choices: [{ label: "Show the payment schedule", next: "schedule" }],
      },
      schedule: {
        city: "payment",
        neo: [
          {
            type: "timeline",
            title: "Tuition schedule per student",
            items: [
              { label: "Instalment 1 · ₦50,000 · 15 Jan", state: "done" },
              { label: "Instalment 2 · ₦50,000 · 15 Apr", state: "active" },
              { label: "Instalment 3 · ₦50,000 · 15 Sep", state: "todo" },
            ],
          },
        ],
        choices: [{ label: "Open the school dashboard", next: "dashboard" }],
      },
      dashboard: {
        city: "approved",
        neo: [
          {
            type: "dashboard",
            title: "Bright Minds Academy",
            stats: [
              { label: "Enrolled", value: "164/{students|200}" },
              { label: "Paid 2nd instalment", value: "128" },
              { label: "Still owing", value: "36" },
            ],
            rows: [
              { label: "Chiamaka O. · JSS2", value: "Instalment 2 paid" },
              { label: "Ibrahim S. · JSS1", value: "Reminder sent to guardian" },
              { label: "Grace E. · SS1", value: "Documents complete" },
            ],
          },
        ],
        choices: [{ label: "Remind parents who owe", next: "reminded" }],
      },
      reminded: {
        city: "approved",
        neo: [
          { type: "text", text: "36 parents still owe the second instalment of ₦50,000, due 15 April." },
          { type: "status", state: "completed", text: "Each parent got their balance and a payment link. Receipts go out as payments arrive." },
        ],
        done: true,
      },
    },
  },

  travel: {
    capability: "travel",
    title: "Group trip to {place|Zanzibar}",
    start: "intro",
    steps: {
      intro: {
        city: "assemble",
        neo: [
          { type: "text", text: "A trip to {place|Zanzibar} for {people|40} people. Here's the traveller registration:" },
          {
            type: "builder",
            title: "{place|Zanzibar} Easter trip · travellers",
            blocks: [
              { label: "Traveller details", detail: "Name as on passport, date of birth, emergency contact" },
              { label: "Documents", detail: "Passport data page and yellow fever card" },
              { label: "Instalments", detail: "Deposit now, two more before departure" },
              { label: "Itinerary", detail: "Flights, hotel and day trips shared with every traveller" },
              { label: "Reminders", detail: "Payments due, documents missing, departure day" },
            ],
          },
        ],
        user: "I'm organising a group trip to {place|Zanzibar} for {people|40} people. I want everyone to upload their documents and pay in instalments.",
        choices: [{ label: "Show the traveller list", next: "list" }],
      },
      list: {
        city: "register",
        neo: [
          {
            type: "dashboard",
            title: "Travellers",
            stats: [
              { label: "Registered", value: "31/{people|40}" },
              { label: "Docs complete", value: "24" },
              { label: "Fully paid", value: "18" },
            ],
            rows: [
              { label: "Adaeze N.", value: "Passport in, 2 of 3 paid" },
              { label: "Kunle B.", value: "No passport yet" },
              { label: "Fatima Y.", value: "All done" },
            ],
          },
        ],
        choices: [{ label: "Who hasn't sent a passport?", next: "missing" }],
      },
      missing: {
        city: "register",
        neo: [
          { type: "text", text: "7 of the 31 travellers who have signed up haven't sent their passport data page yet:" },
          {
            type: "dashboard",
            title: "No passport yet",
            stats: [],
            rows: [
              { label: "Kunle B.", value: "Deposit paid" },
              { label: "Amina D.", value: "Deposit paid" },
              { label: "Tobi A. and 4 others", value: "Signed up this week" },
            ],
          },
        ],
        choices: [{ label: "Remind all 7", next: "sent" }],
      },
      sent: {
        city: "approved",
        neo: [{ type: "status", state: "completed", text: "Reminder sent to 7 travellers. Each one sees only their own documents and payments." }],
        done: true,
      },
    },
  },

  payments: {
    capability: "payments",
    title: "Collect payments",
    start: "intro",
    steps: {
      intro: {
        city: "assemble",
        neo: [
          { type: "text", text: "What are you collecting for? I'll set up the request and track who has paid." },
        ],
        user: "I want to collect payments.",
        choices: [
          { label: "Invoices", next: "request", set: { purpose: "invoice" } },
          { label: "Member dues", next: "request", set: { purpose: "dues" } },
          { label: "Instalments", next: "request", set: { purpose: "instalment plan" } },
        ],
      },
      request: {
        city: "payment",
        neo: [
          {
            type: "form",
            title: "Payment request",
            fields: [
              { label: "For", value: "March {purpose|invoice}" },
              { label: "Amount", value: "₦45,000" },
              { label: "Due", value: "31 March" },
              { label: "Recipients", value: "24 clients" },
            ],
          },
          { type: "link", path: "withneo.app/pay/march-invoice", label: "Sample link, not live" },
        ],
        choices: [{ label: "Show who has paid", next: "reminders" }],
      },
      reminders: {
        city: "payment",
        neo: [
          {
            type: "dashboard",
            title: "March collections",
            stats: [
              { label: "Paid", value: "17/24" },
              { label: "Collected", value: "₦765,000" },
              { label: "Outstanding", value: "₦315,000" },
            ],
            rows: [
              { label: "Okafor Ventures", value: "Paid and checked" },
              { label: "Bisi's Kitchen", value: "2 days overdue" },
              { label: "Prime Tailors", value: "Due Friday" },
            ],
          },
        ],
        user: "Remind customers about outstanding payments.",
        choices: [{ label: "Send polite reminders", next: "done" }],
      },
      done: {
        city: "approved",
        neo: [{ type: "status", state: "completed", text: "7 reminders scheduled. A payment counts only after Neo has checked it." }],
        done: true,
      },
    },
  },

  onboarding: {
    capability: "onboarding",
    title: "Client onboarding",
    start: "intro",
    steps: {
      intro: {
        city: "assemble",
        neo: [
          { type: "text", text: "Here's the onboarding process I'd set up:" },
          {
            type: "builder",
            title: "New client onboarding",
            blocks: [
              { label: "Client form", detail: "Company, contact person, services needed" },
              { label: "Documents", detail: "CAC certificate and a valid ID" },
              { label: "Team review", detail: "Assigned to an account manager for approval" },
              { label: "Confirmation", detail: "Welcome message and next steps once approved" },
            ],
          },
        ],
        user: "I want every new client to complete an onboarding form, submit their documents and receive a confirmation after my team approves them.",
        choices: [{ label: "Review a submission", next: "review" }],
      },
      review: {
        city: "register",
        neo: [
          {
            type: "form",
            title: "Adebayo & Sons Ltd",
            fields: [
              { label: "Contact", value: "Mrs. Folake Adebayo" },
              { label: "Service", value: "Monthly bookkeeping" },
              { label: "CAC certificate", value: "Uploaded" },
              { label: "ID", value: "Uploaded" },
            ],
          },
        ],
        choices: [{ label: "Approve client", next: "approved" }],
      },
      approved: {
        city: "approved",
        neo: [{ type: "status", state: "completed", text: "Approved. The client received a confirmation and your team has a new record." }],
        done: true,
      },
    },
  },

  events: {
    capability: "events",
    title: "Sell event tickets",
    start: "intro",
    steps: {
      intro: {
        city: "assemble",
        neo: [
          { type: "text", text: "Let's set up tickets. Which kinds do you need?" },
        ],
        user: "I want to sell tickets.",
        choices: [
          { label: "Regular and VIP", next: "tickets", set: { tiers: "Regular and VIP" } },
          { label: "One price", next: "tickets", set: { tiers: "One price" } },
          { label: "Free with RSVP", next: "tickets", set: { tiers: "Free RSVP" } },
        ],
      },
      tickets: {
        city: "storefront",
        neo: [
          {
            type: "products",
            items: [
              { id: "regular", name: "Regular", shop: "Afrobeats Live · Sat 8pm", price: 15000, stock: "412 left", tone: "#f3e9ee" },
              { id: "vip", name: "VIP table (4)", shop: "Afrobeats Live · Sat 8pm", price: 120000, stock: "9 left", tone: "#ece8f4" },
            ],
          },
        ],
        choices: [{ label: "Buy a Regular ticket (sample)", next: "ticket", pay: true }],
      },
      ticket: {
        city: "payment",
        neo: [
          { type: "status", state: "completed", text: "Payment checked. Ticket #HEC-2481 is in the guest's chat with a check-in code." },
          {
            type: "dashboard",
            title: "Afrobeats Live",
            stats: [
              { label: "Sold", value: "588" },
              { label: "Takings", value: "₦9.9m" },
              { label: "Checked in", value: "0" },
            ],
            rows: [{ label: "Reminder", value: "Sent to all guests Friday 6pm" }],
          },
        ],
        done: true,
      },
    },
  },

  delivery: {
    capability: "delivery",
    title: "Track a delivery",
    start: "intro",
    steps: {
      intro: {
        city: "delivery",
        neo: [
          { type: "text", text: "Here's your latest order:" },
          {
            type: "timeline",
            title: "Order #1042 · Adire midi dress",
            items: [
              { label: "Paid and checked", state: "done" },
              { label: "Packed by the shop", state: "done" },
              { label: "Rider picked it up in Yaba", state: "active" },
              { label: "Delivered", state: "todo" },
            ],
          },
        ],
        user: "Where is my order?",
        choices: [{ label: "Notify me on arrival", next: "arrived" }],
      },
      arrived: {
        city: "approved",
        neo: [{ type: "status", state: "completed", text: "Delivered. You, the shop and the rider all got the same update." }],
        done: true,
      },
    },
  },
};

/** Fall back to a scenario's first step when an entry point is not defined. */
export function startStep(scenarioId, entry) {
  const scenario = SCENARIOS[scenarioId];
  if (!scenario) return undefined;
  return entry && scenario.steps[entry] ? entry : scenario.start;
}

/** Validate a scenario graph. Used by tests and once at start-up in development. */
export function validateScenarios(scenarios = SCENARIOS, capabilities) {
  const problems = [];
  for (const [id, scenario] of Object.entries(scenarios)) {
    if (capabilities && !capabilities[scenario.capability]) problems.push(`${id}: unknown capability`);
    if (!scenario.steps[scenario.start]) problems.push(`${id}: missing start step`);
    let terminal = 0;
    for (const [stepId, step] of Object.entries(scenario.steps)) {
      if (!Array.isArray(step.neo) || step.neo.length === 0) problems.push(`${id}.${stepId}: no messages`);
      if (step.done) terminal += 1;
      for (const choice of step.choices ?? []) {
        if (!scenario.steps[choice.next]) problems.push(`${id}.${stepId}: choice "${choice.label}" points to missing ${choice.next}`);
        if (choice.label.length > 34) problems.push(`${id}.${stepId}: choice "${choice.label}" is too long for a button`);
      }
      for (const message of step.neo ?? []) {
        if (!MESSAGE_TYPES.has(message.type)) problems.push(`${id}.${stepId}: unknown message type ${message.type}`);
        for (const row of message.rows ?? []) {
          if (row.goto && !scenarios[row.goto]) problems.push(`${id}.${stepId}: list row points to missing scenario ${row.goto}`);
        }
      }
      if (!step.done && !(step.choices?.length) && !step.neo.some((message) => message.type === "list")) problems.push(`${id}.${stepId}: dead end`);
    }
    if (terminal === 0 && id !== "registration") problems.push(`${id}: never completes`);
  }
  return problems;
}

export const MESSAGE_TYPES = new Set(["text", "buttons", "list", "products", "listings", "form", "builder", "dashboard", "payment", "timeline", "link", "status"]);
