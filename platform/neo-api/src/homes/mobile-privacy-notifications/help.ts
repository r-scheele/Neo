/**
 * The guidance the app shows when a participant needs help.
 *
 * The copy follows the canonical Homes rules that the backend already
 * enforces, so the app never promises more than the platform does.
 */
export type HomesHelpTopic = {
  id: string;
  title: string;
  summary: string;
  sections: Array<{ heading: string; body: string }>;
};

export const HOMES_HELP_TOPICS: HomesHelpTopic[] = [
  {
    id: "listing",
    title: "Listing an apartment",
    summary: "How a listing is captured, reviewed and published.",
    sections: [
      {
        heading: "You stay in control",
        body: "A listing starts as a draft only you can see. Nothing is published until you review the details and confirm publication.",
      },
      {
        heading: "What the lister confirms",
        body: "Apartment type, rent, the fee breakdown, the availability date and a public area label. The exact location is captured privately and is not part of the public listing.",
      },
      {
        heading: "Costs are supplier reported",
        body: "Rent and fees come from the lister. They are not independently verified, and the app says so wherever a cost is shown.",
      },
      {
        heading: "Withdrawing",
        body: "A published listing can be withdrawn at any time. Once withdrawn it stops taking part in matching.",
      },
    ],
  },
  {
    id: "matching",
    title: "How matching works",
    summary: "Why an apartment is shown to you and what a match means.",
    sections: [
      {
        heading: "Your search decides",
        body: "An apartment reaches you because it fits the requirements on one of your active searches, such as the apartment type, the area, the budget and the move in date.",
      },
      {
        heading: "Your next step",
        body: "Review the apartment details and confirm interest when you are ready. Both people must agree before an introduction, and each person controls whether their contact details remain visible.",
      },
      {
        heading: "Explainable reasons",
        body: "Each match explains how the apartment met your requirements, and it shows the distance evidence that was used.",
      },
    ],
  },
  {
    id: "consent",
    title: "Consent and alerts",
    summary: "How alerts work and how consent is recorded.",
    sections: [
      {
        heading: "Alerts are separate",
        body: "Following a search and agreeing to alerts are two different choices. You can follow a search without alerts, and you can take alerts back without deleting the search.",
      },
      {
        heading: "Consent is recorded",
        body: "Every alert preference change is recorded with the time it happened, so you can see what you agreed to and when.",
      },
      {
        heading: "Pausing stops alerts",
        body: "A paused search stops producing new alerts straight away. Alerts that were already queued for it are suppressed.",
      },
      {
        heading: "WhatsApp stays the same",
        body: "The consent and opt out rules are the ones the Homes WhatsApp service already uses, so the two channels agree with each other.",
      },
    ],
  },
  {
    id: "introductions",
    title: "Introductions and contact details",
    summary: "How two people are introduced and when contact details are shared.",
    sections: [
      {
        heading: "Both people agree",
        body: "An introduction needs both people to agree. Contact details also need the owner’s contact-sharing switch to remain on.",
      },
      {
        heading: "Nothing is sent for you",
        body: "The app never sends a message to another person on your behalf. Interest is sent only after you confirm it.",
      },
      {
        heading: "Withdrawing",
        body: "Interest can be withdrawn before an introduction happens. A completed introduction cannot be undone by the app.",
      },
    ],
  },
  {
    id: "privacy",
    title: "Private locations and contact details",
    summary: "What stays private and who can see it.",
    sections: [
      {
        heading: "The exact location stays private",
        body: "The exact coordinates of an apartment are kept privately. A general viewer sees the public area label only.",
      },
      {
        heading: "Who sees the exact location",
        body: "The owner and authorized Homes staff can see it. Another participant needs a completed introduction and the owner’s exact-location sharing switch turned on. That switch starts off.",
      },
      {
        heading: "Contact details follow the introduction",
        body: "The owner and authorized Homes staff can see the number. Another participant needs a completed introduction and the owner’s contact-sharing switch turned on. Turning it off hides the number from other participants.",
      },
    ],
  },
  {
    id: "reports",
    title: "Reporting a listing",
    summary: "What a report is used for and what happens next.",
    sections: [
      {
        heading: "A report is read by staff",
        body: "Reports go to the Homes moderation team. They check the listing against the evidence you send and record the outcome.",
      },
      {
        heading: "Reason and evidence",
        body: "Every report needs a reason. Some reasons also ask for evidence, such as a screenshot, so staff can check the claim.",
      },
      {
        heading: "Reporting is not the police",
        body: "A report does not contact anyone outside the platform. If you are in danger, contact the local authorities first.",
      },
    ],
  },
  {
    id: "deletion",
    title: "Deleting your information",
    summary: "What can be deleted and what has to be kept.",
    sections: [
      {
        heading: "Deleting a search",
        body: "You can delete any of your searches. The personal criteria are cleared with it and the queued alerts are suppressed.",
      },
      {
        heading: "Deleting your Homes information",
        body: "You can ask for your Homes information to be deleted. Your searches are deleted, your listings are withdrawn, and your WhatsApp number is replaced with a non identifying value.",
      },
      {
        heading: "What has to be kept",
        body: "The audit history of listing and search changes, the Homes event history, and any record that belongs to the other person in a match or an introduction are kept. The app tells you this on the request itself.",
      },
    ],
  },
  {
    id: "notifications",
    title: "Notifications on this phone",
    summary: "How phone alerts reach you and how to turn them off.",
    sections: [
      {
        heading: "Permission is asked once",
        body: "The app asks for notification permission the first time you turn alerts on. If you say no, the app keeps working and you can still see everything inside the app.",
      },
      {
        heading: "Each kind is separate",
        body: "Match alerts, interest requests and connection updates each have their own switch. Turning one off does not turn the others off.",
      },
      {
        heading: "Nothing private on the lock screen",
        body: "A phone alert carries only a short message. The details are fetched after you open it, and only when you are allowed to see them.",
      },
      {
        heading: "Signing out stops the alerts",
        body: "When you sign out or unlink your account, this device is unregistered and stops receiving Homes notifications.",
      },
    ],
  },
];

export function listHomesHelpTopics(): HomesHelpTopic[] {
  return HOMES_HELP_TOPICS;
}

export function readHomesHelpTopic(topicId: string): HomesHelpTopic | undefined {
  return HOMES_HELP_TOPICS.find((topic) => topic.id === topicId);
}
