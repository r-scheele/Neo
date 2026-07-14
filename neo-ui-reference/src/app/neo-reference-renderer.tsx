import * as React from "react";
import { shouldIncludeToolcraftPreviewBackground } from "@/toolcraft/runtime";
import { useToolcraft } from "@/toolcraft/runtime/react";

import {
  getNeoReferencePage,
  getNeoReferenceState,
  type NeoReferencePageId,
} from "./neo-reference-data";

const money = new Intl.NumberFormat("en-NG", {
  currency: "NGN",
  maximumFractionDigits: 0,
  style: "currency",
});

function valueText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function colorValue(value: unknown, fallback: string): string {
  if (typeof value === "string") {
    return value;
  }

  if (value && typeof value === "object" && "hex" in value) {
    const hex = (value as { hex?: unknown }).hex;
    return typeof hex === "string" ? hex : fallback;
  }

  return fallback;
}

function TrustBadge({ children }: { children: React.ReactNode }) {
  return <span className="neo-ref-badge">{children}</span>;
}

function StatusPill({ tone, children }: { tone: "amber" | "green" | "red" | "blue"; children: React.ReactNode }) {
  return <span className={`neo-ref-status neo-ref-status-${tone}`}>{children}</span>;
}

function Line({ left, right }: { left: string; right: string }) {
  return (
    <div className="neo-ref-line">
      <span>{left}</span>
      <strong>{right}</strong>
    </div>
  );
}

function PhoneFrame({ children, pageLabel }: { children: React.ReactNode; pageLabel: string }) {
  return (
    <section className="neo-ref-phone" aria-label={`${pageLabel} coded UI reference`}>
      <div className="neo-ref-phone-bar">
        <span>11:30</span>
        <span>neo.africa</span>
      </div>
      {children}
    </section>
  );
}

function StorePage() {
  const products = [
    ["Ankara Two-Piece Set", 18500, "15 left"],
    ["Ankara Maxi Dress", 16000, "10 left"],
    ["Senator Wear", 14000, "8 left"],
    ["Ankara Tote Bag", 6500, "20 left"],
  ];

  return (
    <>
      <div className="neo-ref-store-head">
        <div className="neo-ref-avatar">AT</div>
        <div>
          <h2>Amina Textiles</h2>
          <p>Fashion · Lagos, Nigeria</p>
          <div className="neo-ref-row">
            <TrustBadge>Verified seller</TrustBadge>
            <TrustBadge>Trusted by Neo</TrustBadge>
          </div>
        </div>
      </div>
      <p className="neo-ref-copy">Quality African fabrics and ready-to-wear outfits. We deliver fast.</p>
      <div className="neo-ref-grid">
        {products.map(([title, price, stock]) => (
          <article className="neo-ref-card" key={title}>
            <div className="neo-ref-photo">{String(title).slice(0, 2)}</div>
            <h3>{title}</h3>
            <strong>{money.format(Number(price))}</strong>
            <small>In stock: {stock}</small>
          </article>
        ))}
      </div>
      <div className="neo-ref-cta">Continue in WhatsApp</div>
    </>
  );
}

function ProductPage() {
  return (
    <>
      <div className="neo-ref-hero-photo">Ankara Set</div>
      <h2>Ankara Two-Piece Set</h2>
      <div className="neo-ref-price">{money.format(18500)}</div>
      <p className="neo-ref-good">In stock: 15 sets</p>
      <p className="neo-ref-copy">Comfortable peplum top and long skirt. Available in S, M, L, XL.</p>
      <div className="neo-ref-row">
        <TrustBadge>Verified seller</TrustBadge>
        <TrustBadge>4.8 rating</TrustBadge>
      </div>
      <Line left="Delivery" right="Lagos 1-2 days" />
      <Line left="Returns" right="7 days" />
      <div className="neo-ref-cta neo-ref-cta-warm">Order now</div>
      <div className="neo-ref-cta">Continue in WhatsApp</div>
    </>
  );
}

function CheckoutPage() {
  return (
    <>
      <h2>Checkout</h2>
      <p className="neo-ref-good">Your details are safe with Neo.</p>
      <div className="neo-ref-field"><span>Full name</span><strong>Chioma Okafor</strong></div>
      <div className="neo-ref-field"><span>WhatsApp phone</span><strong>+234 801 234 5678</strong></div>
      <div className="neo-ref-field"><span>Delivery address</span><strong>15 Adeola Odeku Street, Lagos</strong></div>
      <div className="neo-ref-payment-box">
        <strong>Pay by bank transfer</strong>
        <span>We confirm payment before dispatch.</span>
      </div>
      <Line left="Item" right={money.format(18500)} />
      <Line left="Delivery" right={money.format(1000)} />
      <Line left="Total" right={money.format(20000)} />
      <div className="neo-ref-note">Payment is confirmed before we dispatch.</div>
      <div className="neo-ref-cta neo-ref-cta-warm">Place order</div>
    </>
  );
}

function PaymentPage() {
  return (
    <>
      <div className="neo-ref-success">Order received</div>
      <h2>Complete payment</h2>
      <div className="neo-ref-reference">NEO-250518-7X2Q</div>
      <Line left="Amount to pay" right={money.format(20000)} />
      <Line left="Bank" right="GTBank" />
      <Line left="Account number" right="0123456789" />
      <Line left="Account name" right="Amina Textiles" />
      <Line left="Payment reference" right="NEO-250518-7X2Q" />
      <div className="neo-ref-note">Use this as the narration so we can match your payment quickly.</div>
      <div className="neo-ref-cta">Track order</div>
      <div className="neo-ref-cta neo-ref-cta-light">Continue in WhatsApp</div>
    </>
  );
}

function SellerWaitlistPage() {
  return (
    <>
      <p className="neo-ref-good">Built for sellers on WhatsApp</p>
      <h2>Sell more without spending all day on WhatsApp.</h2>
      <p className="neo-ref-copy">Keep products, orders, payments, stock, and follow-ups in one place.</p>
      <div className="neo-ref-row">
        <TrustBadge>Know what needs action</TrustBadge>
        <TrustBadge>Know when you get paid</TrustBadge>
      </div>
      <div className="neo-ref-guide-box">
        <strong>Never lose track of an order</strong>
        <span>See what needs action before sales slip away.</span>
      </div>
      <div className="neo-ref-guide-box">
        <strong>Bring customers back</strong>
        <span>Follow up from the same order history.</span>
      </div>
      <div className="neo-ref-field"><span>WhatsApp number</span><strong>0801 234 5678</strong></div>
      <div className="neo-ref-note">Your number stays private. Send me Neo early access updates on WhatsApp.</div>
      <div className="neo-ref-cta">Get early access</div>
    </>
  );
}

function Timeline({ active }: { active: "packed" | "transit" | "delivered" | "review" }) {
  const steps = active === "review"
    ? ["Issue submitted", "Under review", "Decision pending", "Resolution"]
    : ["Created", "Paid", "Packed", "In transit", "Delivered"];
  const activeIndex = active === "delivered" ? steps.length - 1 : active === "transit" ? 3 : active === "review" ? 1 : 2;

  return (
    <div className="neo-ref-timeline">
      {steps.map((step, index) => (
        <div className="neo-ref-step" key={step}>
          <span className={index <= activeIndex ? "neo-ref-dot-on" : "neo-ref-dot"} />
          <strong>{step}</strong>
          <small>{index <= activeIndex ? "Updated today" : "Next step"}</small>
        </div>
      ))}
    </div>
  );
}

function TrackingPage() {
  return (
    <>
      <h2>Order #NEO-78245</h2>
      <div className="neo-ref-row">
        <StatusPill tone="green">Payment confirmed</StatusPill>
        <StatusPill tone="blue">In transit</StatusPill>
      </div>
      <Line left="Tracking number" right="NGH2471812765" />
      <Line left="Carrier" right="GIG Logistics" />
      <Timeline active="transit" />
      <div className="neo-ref-seller">TechMart Nigeria · Verified seller</div>
      <div className="neo-ref-cta">WhatsApp support</div>
    </>
  );
}

function DisputeIntakePage() {
  return (
    <>
      <h2>Report an issue</h2>
      <p className="neo-ref-copy">Tell us what went wrong. We will take it from here.</p>
      <div className="neo-ref-order-mini">Oraimo FreePods 4 · {money.format(28500)}</div>
      <div className="neo-ref-chip-grid">
        {["Wrong item", "Damaged item", "Not delivered", "Return request"].map((issue, index) => (
          <span className={index === 0 ? "neo-ref-chip-on" : "neo-ref-chip"} key={issue}>{issue}</span>
        ))}
      </div>
      <div className="neo-ref-field neo-ref-field-tall">
        <span>Please explain briefly</span>
        <strong>I received a different item from what I ordered.</strong>
      </div>
      <div className="neo-ref-upload">Add evidence photo or video</div>
      <div className="neo-ref-note">Only our trust team can see this.</div>
      <div className="neo-ref-cta">Submit issue</div>
    </>
  );
}

function DisputeStatusPage() {
  return (
    <>
      <h2>Case DP-55921</h2>
      <StatusPill tone="amber">Under review</StatusPill>
      <p className="neo-ref-note">Our trust team is reviewing your case and will get back to you soon.</p>
      <Timeline active="review" />
      <div className="neo-ref-field">
        <span>Your evidence</span>
        <strong>1 photo uploaded</strong>
      </div>
      <div className="neo-ref-good-box">We will reply within 24 hours.</div>
      <div className="neo-ref-cta">WhatsApp support</div>
    </>
  );
}

function SellerTrustPage() {
  return (
    <>
      <div className="neo-ref-store-head">
        <div className="neo-ref-avatar">TN</div>
        <div>
          <h2>TechMart Nigeria</h2>
          <p>Electronics · Lagos, Nigeria</p>
          <TrustBadge>KYC Level 2</TrustBadge>
        </div>
      </div>
      <div className="neo-ref-metrics">
        <strong>98%<span>Positive reviews</span></strong>
        <strong>1,236<span>Orders completed</span></strong>
        <strong>2+ yrs<span>On Neo</span></strong>
      </div>
      <Line left="CAC business check" right="Verified" />
      <Line left="Identity and address" right="Verified" />
      <Line left="Return policy" right="7 days" />
      <div className="neo-ref-good-box">Buyer-safe payments: money is held safely until delivery is confirmed.</div>
      <div className="neo-ref-cta">WhatsApp seller</div>
    </>
  );
}

function BuyerReviewsPage() {
  return (
    <>
      <div className="neo-ref-store-head">
        <div className="neo-ref-avatar">AB</div>
        <div>
          <h2>Ada Beauty Store</h2>
          <p>Beauty · verified buyer proof</p>
          <div className="neo-ref-row">
            <TrustBadge>Verified seller</TrustBadge>
            <TrustBadge>5.0/5 reviews</TrustBadge>
          </div>
        </div>
      </div>
      <div className="neo-ref-good-box">Fast delivery and the wig matched the photos.</div>
      <div className="neo-ref-field">
        <span>Review source</span>
        <strong>Completed order only</strong>
      </div>
      <div className="neo-ref-field">
        <span>Order status</span>
        <strong>Delivered</strong>
      </div>
      <div className="neo-ref-payment-box">
        <strong>Review this order</strong>
        <span>Help the next buyer understand seller, item, and delivery.</span>
      </div>
      <div className="neo-ref-field">
        <span>Rating</span>
        <strong>5 - Excellent</strong>
      </div>
      <div className="neo-ref-field neo-ref-field-tall">
        <span>Comment</span>
        <strong>Smooth delivery. Seller was responsive.</strong>
      </div>
      <div className="neo-ref-row">
        <StatusPill tone="green">Buyer session</StatusPill>
        <StatusPill tone="blue">CSRF protected</StatusPill>
      </div>
      <div className="neo-ref-cta">Submit review</div>
    </>
  );
}

function SellerDashboardPage() {
  return (
    <>
      <div className="neo-ref-store-head">
        <div className="neo-ref-avatar">AB</div>
        <div>
          <h2>Ada Beauty Store</h2>
          <p>Beauty · Seller dashboard</p>
          <div className="neo-ref-row">
            <TrustBadge>Verified</TrustBadge>
            <TrustBadge>WhatsApp connected</TrustBadge>
          </div>
        </div>
      </div>
      <div className="neo-ref-dashboard-nav">
        {["Overview", "Catalogue", "Orders", "Payouts"].map((item, index) => (
          <span className={index === 0 ? "neo-ref-nav-on" : "neo-ref-nav"} key={item}>{item}</span>
        ))}
      </div>
      <div className="neo-ref-metrics">
        <strong>1<span>Live products</span></strong>
        <strong>5<span>Available stock</span></strong>
        <strong>4/5<span>Setup done</span></strong>
      </div>
      <div className="neo-ref-checklist">
        {[
          ["Business verification", "Verified", true],
          ["WhatsApp connection", "Connected", true],
          ["Store profile", "Active", true],
          ["Catalogue", "1 live product", true],
          ["Payout setup", "Pending", false],
        ].map(([label, value, done]) => (
          <div className={done ? "neo-ref-check-done" : "neo-ref-check-next"} key={String(label)}>
            <strong>{label}</strong>
            <span>{value}</span>
          </div>
        ))}
      </div>
      <div className="neo-ref-note">WhatsApp remains active for daily selling.</div>
    </>
  );
}

function CatalogueStudioPage() {
  return (
    <>
      <div className="neo-ref-store-head">
        <div className="neo-ref-avatar">AB</div>
        <div>
          <h2>Catalogue studio</h2>
          <p>Ada Beauty Store · 3 products</p>
          <div className="neo-ref-row">
            <TrustBadge>Mock AI ready</TrustBadge>
            <TrustBadge>5 stock available</TrustBadge>
          </div>
        </div>
      </div>
      <div className="neo-ref-dashboard-nav">
        {["List", "Create", "Stock", "Publish"].map((item, index) => (
          <span className={index === 0 ? "neo-ref-nav-on" : "neo-ref-nav"} key={item}>{item}</span>
        ))}
      </div>
      <div className="neo-ref-field">
        <span>Selected product</span>
        <strong>Lagos Glow Wig</strong>
      </div>
      <div className="neo-ref-field">
        <span>Price · Stock</span>
        <strong>{money.format(18500)} · 5 left</strong>
      </div>
      <div className="neo-ref-good-box">
        AI suggestion: add shade and length variants when this seller is ready for bulk editing.
      </div>
      <div className="neo-ref-field neo-ref-field-tall">
        <span>Description</span>
        <strong>Soft black wig ready for Lagos dispatch.</strong>
      </div>
      <div className="neo-ref-row">
        <StatusPill tone="green">Published</StatusPill>
        <StatusPill tone="amber">Manual stock</StatusPill>
      </div>
      <div className="neo-ref-cta">Save changes</div>
      <div className="neo-ref-cta neo-ref-cta-light">Create draft</div>
    </>
  );
}

function OrdersInboxPage() {
  return (
    <>
      <div className="neo-ref-store-head">
        <div className="neo-ref-avatar">AB</div>
        <div>
          <h2>Today&apos;s orders</h2>
          <p>Ada Beauty Store · attention first</p>
          <div className="neo-ref-row">
            <TrustBadge>2 paid</TrustBadge>
            <TrustBadge>1 ready</TrustBadge>
          </div>
        </div>
      </div>
      <div className="neo-ref-dashboard-nav">
        {["All", "Paid", "Preparing", "Ready"].map((item, index) => (
          <span className={index === 0 ? "neo-ref-nav-on" : "neo-ref-nav"} key={item}>{item}</span>
        ))}
      </div>
      <div className="neo-ref-field">
        <span>NEO-20260705-Q4A9</span>
        <strong>Lagos Glow Wig · {money.format(18500)}</strong>
      </div>
      <div className="neo-ref-row">
        <StatusPill tone="green">Payment confirmed</StatusPill>
        <StatusPill tone="amber">Stock check</StatusPill>
      </div>
      <Line left="Buyer" right="+234 809 000 1111" />
      <Line left="Shipment" right="Not requested" />
      <div className="neo-ref-cta">Confirm stock</div>
      <div className="neo-ref-field">
        <span>NEO-20260705-H8K2</span>
        <strong>Ankara Maxi Dress · {money.format(27000)}</strong>
      </div>
      <div className="neo-ref-row">
        <StatusPill tone="amber">Preparing</StatusPill>
        <StatusPill tone="blue">Next: mark ready</StatusPill>
      </div>
      <div className="neo-ref-good-box">
        Detail view keeps payment, delivery, dispatch, and timeline context together.
      </div>
      <div className="neo-ref-cta neo-ref-cta-light">Request dispatch</div>
    </>
  );
}

function PayoutLedgerPage() {
  return (
    <>
      <div className="neo-ref-store-head">
        <div className="neo-ref-avatar">AB</div>
        <div>
          <h2>Payouts</h2>
          <p>Ada Beauty Store · order-linked ledger</p>
          <div className="neo-ref-row">
            <TrustBadge>Verified</TrustBadge>
            <TrustBadge>No account edits</TrustBadge>
          </div>
        </div>
      </div>
      <div className="neo-ref-dashboard-nav">
        {["Pending", "Eligible", "Paid", "Held"].map((item, index) => (
          <span className={index === 0 ? "neo-ref-nav-on" : "neo-ref-nav"} key={item}>{item}</span>
        ))}
      </div>
      <div className="neo-ref-metrics">
        <strong>{money.format(18500)}<span>Pending</span></strong>
        <strong>{money.format(27000)}<span>Eligible</span></strong>
        <strong>{money.format(0)}<span>Paid</span></strong>
      </div>
      <div className="neo-ref-field">
        <span>NEO-20260705-Q4A9</span>
        <strong>Pending · {money.format(18500)}</strong>
      </div>
      <p className="neo-ref-note">Payment confirmed; waiting for delivery or return review.</p>
      <div className="neo-ref-field">
        <span>NEO-20260705-H8K2</span>
        <strong>Eligible · {money.format(27000)}</strong>
      </div>
      <div className="neo-ref-row">
        <StatusPill tone="green">Ready for review</StatusPill>
        <StatusPill tone="blue">Linked order</StatusPill>
      </div>
      <div className="neo-ref-field">
        <span>NEO-20260705-X2P7</span>
        <strong>Held · {money.format(18500)}</strong>
      </div>
      <div className="neo-ref-good-box">
        Held reason: order has a dispute or refund review.
      </div>
      <div className="neo-ref-cta neo-ref-cta-light">WhatsApp support</div>
    </>
  );
}

function CustomerCrmPage() {
  return (
    <>
      <div className="neo-ref-store-head">
        <div className="neo-ref-avatar">AB</div>
        <div>
          <h2>Follow-ups</h2>
          <p>Ada Beauty Store · customer list</p>
          <div className="neo-ref-row">
            <TrustBadge>3 customers</TrustBadge>
            <TrustBadge>2 need attention</TrustBadge>
          </div>
        </div>
      </div>
      <div className="neo-ref-dashboard-nav">
        {["All", "Unpaid", "Repeat", "Inactive"].map((item, index) => (
          <span className={index === 0 ? "neo-ref-nav-on" : "neo-ref-nav"} key={item}>{item}</span>
        ))}
      </div>
      <div className="neo-ref-field">
        <span>Ada Buyer · +234 809 000 1111</span>
        <strong>3 orders · {money.format(55500)}</strong>
      </div>
      <div className="neo-ref-row">
        <StatusPill tone="amber">Unpaid</StatusPill>
        <StatusPill tone="green">Repeat</StatusPill>
      </div>
      <Line left="Latest order" right="NEO-20260705-Q4A9" />
      <Line left="Last seen" right="Today" />
      <div className="neo-ref-good-box">
        Draft: Your order is still waiting for payment. Reply here if you want help completing it.
      </div>
      <div className="neo-ref-cta">Send payment nudge</div>
      <div className="neo-ref-cta neo-ref-cta-light">Send new stock note</div>
    </>
  );
}

function OperationsAdminPage() {
  return (
    <>
      <div className="neo-ref-store-head">
        <div className="neo-ref-avatar">OA</div>
        <div>
          <h2>Risk holds</h2>
          <p>Admin trust workspace</p>
          <div className="neo-ref-row">
            <TrustBadge>Step-up session</TrustBadge>
            <TrustBadge>Payout guardrails</TrustBadge>
          </div>
        </div>
      </div>
      <div className="neo-ref-dashboard-nav">
        {["Overview", "Verification", "Reconciliation", "Disputes", "Risk"].map((item, index) => (
          <span className={index === 4 ? "neo-ref-nav-on" : "neo-ref-nav"} key={item}>{item}</span>
        ))}
      </div>
      <div className="neo-ref-metrics">
        <strong>4<span>Flagged</span></strong>
        <strong>2<span>Holds</span></strong>
        <strong>3<span>High risk</span></strong>
      </div>
      <div className="neo-ref-field">
        <span>Ada Beauty Store</span>
        <strong>Merchant not verified · payouts held</strong>
      </div>
      <div className="neo-ref-row">
        <StatusPill tone="amber">Pending verification</StatusPill>
        <StatusPill tone="red">Payout hold</StatusPill>
      </div>
      <div className="neo-ref-field">
        <span>Tola Fabrics</span>
        <strong>2 open disputes · payouts held</strong>
      </div>
      <div className="neo-ref-field">
        <span>Green Market</span>
        <strong>3 failed payments · monitor only</strong>
      </div>
      <div className="neo-ref-good-box">
        Rules are deterministic: verification and repeat disputes can hold payouts; payment mismatches stay visible for review.
      </div>
    </>
  );
}

function GroupDealPage() {
  return (
    <>
      <div className="neo-ref-hero-photo">Solar Light</div>
      <h2>Solar Flood Light 100W</h2>
      <p className="neo-ref-copy">Bright · Durable · Energy saving</p>
      <div className="neo-ref-price-row">
        <span><small>Regular</small><s>{money.format(18000)}</s></span>
        <strong><small>Group</small>{money.format(13500)}</strong>
      </div>
      <Line left="Required buyers" right="20 buyers" />
      <div className="neo-ref-progress"><span /></div>
      <p className="neo-ref-copy">12 joined · 8 more needed</p>
      <Line left="Deadline" right="28 May, 11:59 PM" />
      <div className="neo-ref-cta">Share to WhatsApp</div>
      <div className="neo-ref-cta neo-ref-cta-light">Copy deal link</div>
    </>
  );
}

function PageBody({ pageId }: { pageId: NeoReferencePageId }) {
  switch (pageId) {
    case "product":
      return <ProductPage />;
    case "checkout":
      return <CheckoutPage />;
    case "payment":
      return <PaymentPage />;
    case "tracking":
      return <TrackingPage />;
    case "dispute-intake":
      return <DisputeIntakePage />;
    case "dispute-status":
      return <DisputeStatusPage />;
    case "seller-waitlist":
      return <SellerWaitlistPage />;
    case "seller-dashboard":
      return <SellerDashboardPage />;
    case "catalogue-studio":
      return <CatalogueStudioPage />;
    case "orders-inbox":
      return <OrdersInboxPage />;
    case "payout-ledger":
      return <PayoutLedgerPage />;
    case "customer-crm":
      return <CustomerCrmPage />;
    case "operations-admin":
      return <OperationsAdminPage />;
    case "seller-trust":
      return <SellerTrustPage />;
    case "buyer-reviews":
      return <BuyerReviewsPage />;
    case "group-deal":
      return <GroupDealPage />;
    case "store":
    default:
      return <StorePage />;
  }
}

export function NeoReferenceRenderer(): React.JSX.Element {
  const { state } = useToolcraft();
  const page = getNeoReferencePage(state.values["reference.page"]);
  const referenceState = getNeoReferenceState(state.values["reference.state"]);
  const background = colorValue(state.values["appearance.background"], "#f6f3ee");
  const includeBackground = shouldIncludeToolcraftPreviewBackground({ state });
  const phaseNote = valueText(page.phase, "UI reference");
  const scale =
    typeof state.values["reference.scale"] === "number"
      ? state.values["reference.scale"]
      : 1;

  return (
    <div
      className="neo-ref-shell"
      data-reference-page={page.id}
      data-reference-state={referenceState.id}
      data-toolcraft-product-output
      style={{ background: includeBackground ? background : "transparent" }}
    >
      <div className="neo-ref-stage">
        <div className="neo-ref-device-scale" style={{ transform: `scale(${scale})` }}>
          <PhoneFrame pageLabel={page.label}>
            <PageBody pageId={page.id} />
          </PhoneFrame>
        </div>
        <aside className="neo-ref-guide" data-toolcraft-product-text>
          <p className="neo-ref-kicker">{phaseNote}</p>
          <h1>{page.label}</h1>
          <p>{page.description}</p>
          <div className="neo-ref-guide-box">
            <span>State focus</span>
            <strong>{referenceState.label}</strong>
            <p>{referenceState.description}</p>
          </div>
          <div className="neo-ref-guide-box">
            <span>Design source</span>
            <strong>{page.board}</strong>
            <p>Start the phase UI in Toolcraft first, then port the selected code into the main Neo web slice.</p>
          </div>
          <img alt={`${page.board} imagegen board`} src={page.imagePath} />
        </aside>
      </div>
    </div>
  );
}

export function drawNeoReferenceExport({
  context,
  cssHeight,
  cssWidth,
  page,
  referenceState,
}: {
  context: CanvasRenderingContext2D;
  cssHeight: number;
  cssWidth: number;
  page: ReturnType<typeof getNeoReferencePage>;
  referenceState: ReturnType<typeof getNeoReferenceState>;
}) {
  context.fillStyle = "#102318";
  context.fillRect(72, 72, cssWidth * 0.34, cssHeight - 144);
  context.fillStyle = "#ffffff";
  context.font = "700 42px Inter, sans-serif";
  context.fillText(page.label, 120, 150);
  context.font = "500 22px Inter, sans-serif";
  context.fillText(page.phase, 120, 196);

  context.fillStyle = "#12823d";
  context.fillRect(120, cssHeight - 190, cssWidth * 0.24, 68);
  context.fillStyle = "#ffffff";
  context.font = "700 24px Inter, sans-serif";
  context.fillText("Continue in WhatsApp", 150, cssHeight - 148);

  context.fillStyle = "#fffaf2";
  context.fillRect(cssWidth * 0.45, 72, cssWidth * 0.42, cssHeight - 144);
  context.fillStyle = "#111827";
  context.font = "700 40px Inter, sans-serif";
  context.fillText("Neo UI reference", cssWidth * 0.49, 150);
  context.font = "500 24px Inter, sans-serif";
  context.fillText(page.description, cssWidth * 0.49, 210, cssWidth * 0.32);
  context.fillStyle = "#f4a261";
  context.fillRect(cssWidth * 0.49, 270, cssWidth * 0.28, 64);
  context.fillStyle = "#111827";
  context.font = "700 22px Inter, sans-serif";
  context.fillText(referenceState.label, cssWidth * 0.51, 310);
  context.font = "500 20px Inter, sans-serif";
  context.fillText(referenceState.description, cssWidth * 0.49, 386, cssWidth * 0.34);
}
