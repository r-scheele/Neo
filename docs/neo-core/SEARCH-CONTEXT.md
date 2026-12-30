# Search context on the Commerce WhatsApp line

When a buyer changes products, Commerce drops the previous price range. A refinement such as
“only 256GB” keeps the current phone and budget. “Make it under 300k” updates the limit.
A cap appears once in the search. “At most ₦400,000” keeps an inclusive limit in the private
request. “At any price” removes the price filter and records an explicit choice of no limit.
With no price choice the draft still asks for one. The buyer must confirm before saving.

For a housing search such as “Find me an apartment in Tanke” or “2-bed in Gwarinpa”,
Commerce asks the customer to send the request to Neo Homes on WhatsApp. It does not forward
the message, open a Homes search or offer to save a shopping request. The existing conversation
and account stay on their verified route. This also applies to “Save a request for an apartment
in Tanke” and “Save request: apartment, Tanke only, under ₦500k”. A request for flats can
still mean shoes. “How about this laptop instead?” starts a fresh search without the shoe budget.

## Local check

Use Node 24, mock providers and a private PostgreSQL 17 database in
`NEO_TEST_POSTGRES_URL`. With Lab ports 4300 and 4301 free, run from `platform/neo-api`:

```sh
node --import tsx --test --test-name-pattern="separates home searches" test/whatsapp-lab.test.ts
node --import tsx --test ../../whatsapp/neo-commerce/test/saved-requests-conversation.test.ts
```

The signed Lab test checks the replies and draft rows after switching from a capped phone
to housing and a console. Its local planner recognises a product followed by a price constraint.
The separate handler test supplies a product through the planner contract without a switch signal.
