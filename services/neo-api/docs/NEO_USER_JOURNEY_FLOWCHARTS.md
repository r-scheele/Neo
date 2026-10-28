# Neo User Journey Flowcharts

These diagrams visualise every numbered goal in `NEO_USER_JOURNEY.md`. The journey document remains authoritative for display, writing, interaction, privacy, and confirmation details; these charts show sequence, decisions, and recovery paths.

## Legend

- A solid arrow is the normal forward path.
- A labelled arrow is a choice, condition, or external outcome.
- `Shared recovery` means the matching state in the final diagram applies without erasing the active goal.
- Provider callbacks remain authoritative for payment, delivery, identity, and payout outcomes.

## Buyer goals 1–25

```mermaid
flowchart TD
    B1["1. Enter Neo"] --> B2["2. Describe a need"]
    B2 --> B2Q{"Essential detail missing?"}
    B2Q -- Yes --> B2A["Ask one focused question"] --> B2
    B2Q -- No --> B3["3. Browse results"]
    B3 --> B3Q{"In-stock match?"}
    B3Q -- No --> B22["22. Save an unavailable request"]
    B3Q -- Yes --> B4["4. Inspect an offer"]
    B4 --> B4Q{"Select, compare, or return?"}
    B4Q -- Compare --> B3
    B4Q -- Return --> B3
    B4Q -- Select --> B5["5. Build the cart"]
    B5 --> B5Q{"One store only?"}
    B5Q -- No --> B5A["Choose which store to keep"] --> B5
    B5Q -- Yes --> B6["6. Add delivery details"]
    B6 --> B7["7. Review delivery quote"]
    B7 --> B7Q{"Delivery available?"}
    B7Q -- No --> BR["Shared recovery"]
    B7Q -- Change address --> B6
    B7Q -- Accept --> B8["8. Choose payment"]
    B8 --> B9["9. Review checkout"]
    B9 --> B10["10. Review and choose whether to pay"]
    B10 --> B10Q{"Current price, stock, address, and quote?"}
    B10Q -- Changed --> B11["11. Important detail changed"] --> B9
    B10Q -- Current --> B12["12. Pay"]
    B12 --> B12Q{"Provider payment result?"}
    B12Q -- Pending --> B12
    B12Q -- Evidence requested --> B13["13. Upload payment evidence"] --> B12
    B12Q -- Failed or expired --> BR
    B12Q -- Confirmed --> B14["14. Receive confirmation and view purchases"]
    B14 --> B15["15. Follow delivery"]
    B14 --> B14Q{"What does the buyer do next?"}
    B14Q -- Cancel eligible order --> B16["16. Cancel an eligible order"]
    B14Q -- Request refund --> B17["17. Request a refund"]
    B14Q -- Return or dispute --> B18["18. Return or dispute"]
    B14Q -- Leave review --> B20["20. Leave a review"]
    B14Q -- Reorder --> B21["21. Reorder"]
    B18 --> B19["19. Upload private evidence"]
    B16 --> B15
    B17 --> B15
    B19 --> B15
    B20 --> B25["25. Return later"]
    B21 --> B5
    B22 --> B23["23. Control notifications"]
    B14 --> B24["24. Request privacy deletion"]
    B15 --> B25
    B23 --> B25
    B24 --> B25
    B25 --> B25Q{"Unfinished goal?"}
    B25Q -- Continue --> BResume["Revalidate and resume exact checkpoint"]
    B25Q -- Cancel task --> BEnd["Close only that goal"]
    BR --> BResume
```

## Seller goals 1–22

```mermaid
flowchart TD
    S1["1. Enter seller mode"] --> S1Q{"Workspace already exists?"}
    S1Q -- No --> S2["2. Complete store setup"]
    S1Q -- Yes --> S11["11. See work needing attention"]
    S2 --> S3["3. Verify identity"]
    S3 --> S3Q{"Provider result?"}
    S3Q -- Pending --> S3
    S3Q -- Failed --> SR["Shared recovery"]
    S3Q -- Verified --> S4["4. Add payout account"]
    S4 --> S4Q{"Resolved recipient correct?"}
    S4Q -- No --> S4
    S4Q -- Yes --> S5["5. Start a product draft"]
    S5 --> S6["6. Add product details"]
    S6 --> S7["7. Add product images"]
    S7 --> S8["8. Review product"]
    S8 --> S8Q{"Publish, edit, or keep draft?"}
    S8Q -- Edit --> S6
    S8Q -- Keep draft --> S22["22. Return later"]
    S8Q -- Publish --> S9["9. Publish product"]
    S9 --> S9Q{"Exact confirmation valid and current?"}
    S9Q -- No --> SR
    S9Q -- Yes --> S10["10. Maintain catalogue"]
    S10 --> S11
    S11 --> S11Q{"Highest-priority work?"}
    S11Q -- Order --> S12["12. Review an order"]
    S11Q -- Product --> S10
    S11Q -- Customer --> S17["17. View customers"]
    S11Q -- Earnings or payout --> S19["19. Understand earnings"]
    S12 --> S13["13. Accept order"]
    S13 --> S13Q{"Confirm acceptance?"}
    S13Q -- Not now --> S22
    S13Q -- Confirm --> S14["14. Prepare order"]
    S14 --> S15["15. Review dispatch"]
    S15 --> S15Q{"Confirm handoff?"}
    S15Q -- No --> S14
    S15Q -- Yes --> S16["16. Follow delivery"]
    S16 --> S11
    S17 --> S18["18. Send customer follow-up"]
    S18 --> S18Q{"Allowed, current, and confirmed?"}
    S18Q -- No --> SR
    S18Q -- Yes --> S11
    S19 --> S19Q{"Eligible balance?"}
    S19Q -- No --> S11
    S19Q -- Yes --> S20["20. Confirm payout"]
    S20 --> S20Q{"Recipient and amount confirmed?"}
    S20Q -- Cancel --> S19
    S20Q -- Confirm --> S21["21. Follow payout"]
    S21 --> S21Q{"Provider result?"}
    S21Q -- Checking --> S21
    S21Q -- Failed or reversed --> SR
    S21Q -- Paid --> S11
    S22 --> S22Q{"Continue or close checkpoint?"}
    S22Q -- Continue --> SResume["Revalidate and resume source task"]
    S22Q -- Close --> SEnd["Close only that checkpoint"]
    SR --> SResume
```

## Creator and affiliate goals 1–11

```mermaid
flowchart TD
    C1["1. Request creator access"] --> C1Q{"Profile and phone recognised?"}
    C1Q -- No --> CR["Shared recovery"]
    C1Q -- Yes --> C2["2. Enter creator workspace"]
    C2 --> C2Q{"Creator's next goal?"}
    C2Q -- Campaign --> C3["3. Find a campaign"]
    C2Q -- Earnings --> C7["7. Understand commission"]
    C2Q -- Support --> C11["11. Resolve a problem"]
    C3 --> C3Q{"Eligible active campaign?"}
    C3Q -- No --> C2
    C3Q -- Yes --> C4["4. Inspect a campaign product"]
    C4 --> C4Q{"Product and terms accepted?"}
    C4Q -- Back --> C3
    C4Q -- Create link --> C5["5. Create and share a link"]
    C5 --> C6["6. See clicks and orders"]
    C6 --> C7
    C7 --> C7Q{"Eligible commission?"}
    C7Q -- No --> C2
    C7Q -- Yes --> C8["8. Complete payout verification"]
    C8 --> C8Q{"Provider verification result?"}
    C8Q -- Pending --> C8
    C8Q -- Failed --> CR
    C8Q -- Verified --> C9["9. Confirm payout"]
    C9 --> C9Q{"Recipient and amount confirmed?"}
    C9Q -- Cancel --> C7
    C9Q -- Confirm --> C10["10. Follow payout"]
    C10 --> C10Q{"Provider payout result?"}
    C10Q -- Checking --> C10
    C10Q -- Failed or reversed --> C11
    C10Q -- Paid --> C2
    C11 --> C11Q{"Case resolved?"}
    C11Q -- No --> C11
    C11Q -- Yes --> C2
    CR --> C11
```

## Support and operations goals 1–13

```mermaid
flowchart TD
    O1["1. Receive a case"] --> O2["2. Triage and assign"]
    O2 --> O2Q{"Correct owner and SLA set?"}
    O2Q -- No --> O2
    O2Q -- Yes --> O3["3. Investigate"]
    O3 --> O3Q{"Case domain?"}
    O3Q -- Payment --> O4["4. Resolve payment"]
    O3Q -- Refund --> O5["5. Resolve refund"]
    O3Q -- Delivery --> O6["6. Resolve delivery exception"]
    O3Q -- Identity or merchant risk --> O7["7. Review identity or merchant risk"]
    O3Q -- Dispute or private evidence --> O8["8. Review dispute/private evidence"]
    O3Q -- Payout recipient --> O9["9. Review payout recipient"]
    O3Q -- Payout exception --> O10["10. Resolve payout exception"]
    O3Q -- Privacy deletion --> O11["11. Fulfil privacy deletion"]
    O3Q -- Conversation quality --> O12["12. Review a poor conversation"]
    O4 --> OD{"Final, evidenced outcome?"}
    O5 --> OD
    O6 --> OD
    O7 --> OD
    O8 --> OD
    O9 --> OD
    O10 --> OD
    O11 --> O11Q{"Every required system proved complete?"}
    O11Q -- No --> O11
    O11Q -- Yes --> OD
    O12 --> O12Q{"Regression approved or issue assigned?"}
    O12Q -- More investigation --> O3
    O12Q -- Recorded --> OD
    OD -- No, recheck --> O3
    OD -- No, escalate --> O2
    OD -- Yes --> O13["13. Notify and resume"]
    O13 --> O13Q{"Safe resume checkpoint still current?"}
    O13Q -- No --> O3
    O13Q -- Yes --> OEnd["Notify user and resume exact goal"]
```

## Shared failure, interruption, and return states

```mermaid
flowchart TD
    Active["Active journey goal"] --> Event{"What interrupted the goal?"}
    Event -- Duplicate action --> D["Show current state; do not repeat effect"]
    Event -- Old or expired action --> E["Reject old control; refresh current checkpoint"]
    Event -- Important fact changed --> F["Show old and new facts; require fresh review"]
    Event -- Outside service is slow --> S["Keep one checking state; prevent duplicate submission"]
    Event -- Action failed safely --> X["Preserve prior valid state; offer retry or help"]
    Event -- Cancel before confirmation --> C1["Close pending action; make no domain change"]
    Event -- Cancel after submission --> C2["Show authoritative current state and available remedy"]
    Event -- Switch goal --> G["Suspend prior goal; remove irrelevant constraints"]
    Event -- Return later --> R["Revalidate subject, state, version, and permissions"]
    Event -- Human support opens --> H["Pause automation; bind support case to goal"]
    D --> Resume["Resume the same goal"]
    E --> Resume
    F --> Resume
    S --> Result{"Outside result becomes final?"}
    Result -- No --> S
    Result -- Yes --> Resume
    X --> Resume
    C1 --> Closed["Close only the selected goal"]
    C2 --> Resume
    G --> New["Start the new goal"]
    R --> Resume
    H --> H2{"Support resolves and authorises resume?"}
    H2 -- No --> H
    H2 -- Yes --> Resume
    Resume --> Complete{"Work genuinely complete?"}
    Complete -- No --> Active
    Complete -- Yes --> Done["Persist completion evidence and show final outcome"]
```
