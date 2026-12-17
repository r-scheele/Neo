// Dynamic interface generation preview (section 12).
//
// The "generated" registration is a structured configuration rendered by a fixed
// set of components. Visitors can change the inputs; nothing executes generated
// code, queries or templates.

const STAGES = [
  { id: "structure", label: "Your tournament" },
  { id: "team", label: "Team details" },
  { id: "players", label: "A section for each player" },
  { id: "documents", label: "Documents to collect" },
  { id: "payment", label: "Registration fee" },
  { id: "approval", label: "Your approval" },
  { id: "link", label: "A link to share" },
  { id: "dashboard", label: "Who has registered and paid" },
];

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) if (child !== undefined && child !== null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}

const naira = (value) => `₦${Math.round(value).toLocaleString("en-NG")}`;

export function mountBuilder(root, { track = () => {}, onStage = () => {} } = {}) {
  const config = { teams: 32, players: 18, fee: 100000, idRequired: true, consentRequired: true, approval: true, registered: 13 };
  let stage = 0;
  const output = root.querySelector("[data-builder-output]");
  const steps = root.querySelector("[data-builder-steps]");
  const next = root.querySelector("[data-builder-next]");
  const reset = root.querySelector("[data-builder-reset]");
  const live = root.querySelector("[data-builder-live]");

  const field = (label, control) => el("label", { class: "b-field" }, el("span", { text: label }), control);
  const number = (key, min, max, step = 1) => el("input", {
    type: "number", inputmode: "numeric", min, max, step, value: config[key], "data-key": key,
    onchange: (event) => {
      const value = Math.min(max, Math.max(min, Math.round(Number(event.target.value) || min)));
      config[key] = value;
      event.target.value = value;
      render();
    },
  });
  const toggle = (key, label) => el("label", { class: "b-toggle" }, el("input", { type: "checkbox", checked: config[key], "data-key": key, onchange: (event) => { config[key] = event.target.checked; render(); } }), el("span", { text: label }));

  const blocks = {
    structure: () => el("div", { class: "b-block" },
      el("p", { class: "b-title", text: "Lagos Community Cup" }),
      el("ul", { class: "b-tree" },
        el("li", { text: `Team × ${config.teams}` }),
        el("li", { text: `Players × ${config.players} per team` }),
        el("li", { text: "Documents" }), el("li", { text: "Payment" }), el("li", { text: "Approval" }))),
    team: () => el("div", { class: "b-block" },
      el("p", { class: "b-title", text: "Team details" }),
      field("Number of teams", number("teams", 2, 128)),
      el("div", { class: "b-fake" }, ...["Team name", "Kit colours", "Home ground", "Captain's phone"].map((name) => el("span", { text: name })))),
    players: () => el("div", { class: "b-block" },
      el("p", { class: "b-title", text: "Player details, repeated for each player" }),
      field("Players per team", number("players", 5, 30)),
      el("div", { class: "b-fake" }, ...["Full name", "Date of birth", "Position", "Photo"].map((name) => el("span", { text: name })))),
    documents: () => el("div", { class: "b-block" },
      el("p", { class: "b-title", text: "Documents" }),
      toggle("idRequired", "Player ID for every player"),
      toggle("consentRequired", "Parent consent for under-18s")),
    payment: () => el("div", { class: "b-block" },
      el("p", { class: "b-title", text: "Payment" }),
      field("Fee per team (₦)", number("fee", 0, 5000000, 5000)),
      el("p", { class: "b-note", text: `${naira(config.fee * config.teams)} if every team pays. Neo checks each payment before a team can be approved.` })),
    approval: () => el("div", { class: "b-block" },
      el("p", { class: "b-title", text: "Your approval" }),
      toggle("approval", "Organiser approves each team"),
      el("ol", { class: "b-flow" }, ...["Submitted", config.fee > 0 ? "Payment verified" : null, config.idRequired || config.consentRequired ? "Documents checked" : null, config.approval ? "Organiser approval" : null, "Confirmation sent"].filter(Boolean).map((name) => el("li", { text: name })))),
    link: () => el("div", { class: "b-block" },
      el("p", { class: "b-title", text: "A link to share" }),
      el("p", { class: "b-link" }, el("code", { text: "withneo.app/r/lagos-cup" }), el("span", { text: "Sample link, not live" })),
      el("p", { class: "b-note", text: `Closes automatically when ${config.teams} teams are approved.` })),
    dashboard: () => {
      const registered = Math.min(config.registered, config.teams);
      const missing = config.idRequired ? 4 : 0;
      return el("div", { class: "b-block b-dashboard" },
        el("p", { class: "b-title", text: "Who has registered and paid" }),
        el("div", { class: "stats" },
          el("div", {}, el("strong", { text: `${registered}/${config.teams}` }), el("span", { text: "Teams" })),
          el("div", {}, el("strong", { text: naira(registered * config.fee) }), el("span", { text: "Fees paid" })),
          el("div", {}, el("strong", { text: String(missing) }), el("span", { text: "Missing IDs" }))),
        el("p", { class: "b-note", text: `${registered * config.players} players registered so far. Sample figures.` }));
    },
  };

  const stepButtons = STAGES.map((item, index) => el("button", { type: "button", onclick: () => go(index), "aria-label": `Show step ${index + 1}: ${item.label}` },
    el("span", { class: "n", text: String(index + 1) }), el("span", { text: item.label })));
  steps.replaceChildren(...stepButtons.map((button) => el("li", {}, button)));

  function render() {
    stepButtons.forEach((button, index) => {
      const item = button.parentElement;
      item.className = index < stage ? "done" : index === stage ? "active" : "";
      if (index === stage) item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
    });
    // The output is rebuilt from the configuration; keep the visitor on the control they were using.
    const focusedKey = output.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
    output.replaceChildren(...STAGES.slice(0, stage + 1).map((item) => blocks[item.id]()));
    if (focusedKey) output.querySelector(`[data-key="${focusedKey}"]`)?.focus();
    const nextHadFocus = document.activeElement === next;
    next.disabled = stage >= STAGES.length - 1;
    if (nextHadFocus && next.disabled) reset.focus();
    live.textContent = `Step ${stage + 1} of ${STAGES.length}: ${STAGES[stage].label}`;
    onStage(STAGES[stage].id);
  }

  function go(index) {
    stage = Math.max(0, Math.min(STAGES.length - 1, index));
    render();
    if (stage === STAGES.length - 1) track("demo_completed", { capability: "competition", source: "builder" });
  }

  next.addEventListener("click", () => {
    if (stage === 0) track("demo_started", { capability: "competition", source: "builder" });
    go(stage + 1);
  });
  reset.addEventListener("click", () => go(0));
  render();
  return { go };
}
