# Cortex: revenue-first commercial knowledge, ARN-255

Owner objective: use Arnexyia Brain to operate City profitably, not to train a new foundation model or accumulate documents for their own sake.

## Initial deliverable
The seed in src/cortex-city-seed.ts holds 16 source-checked, paraphrased claims with dated provenance, scope, review deadlines and caveats. src/cortex-knowledge.ts is a pure, bounded lexical retrieval prototype; tests use only in-memory data. It is NOT yet connected to the engine or a deployed knowledge database. Source-checked does not mean independently approved. No live ingestion or paid model calls.

## Architecture and acceptance sequence
1. Independently review exact-head code, source facts and retrieval tests. Resolve all findings before owner merge. Existing ARN-179 operational lessons and workspace notes remain intact.
2. Wire a typed, scope-bound read-only knowledge port into existing engine context (planner, worker, reviewer). Protect ingestion and authority files from autonomous edits; a retrieval failure or expired mandatory marketplace rule means unknown, not permission. Test query relevance, context budget, stale/malformed data, cross-scope isolation, injection resistance and no changes to tool permissions. Only inject relevant, source-checked records. Use a single authoritative registry, not parallel copies.
3. Build a versioned corpus with paraphrases, canonical URL, publisher, retrieval date, applicability, claim ID, review date, evidence type, provenance and status; distinguish owner-approved internal decisions from public reference data. Deduplicate and quarantine conflicts. Source collection is public and permitted; never reproduce paid books, private/customer data, credentials or unlicensed source collections. Recheck commercial rules before decisions.
4. Expand first to 50 commercially relevant sources (digital product demand, marketplace policies and fees, contribution economics, original design, product QA, listing and SEO), then 250 and up to 1,000 only as relevance is demonstrated. No arbitrary source count completion credit. Add official technical documentation and engineering failure lessons based on needs. Separate source count from claim count.
5. Use existing authorized PostgreSQL full-text search when static corpus size or edit workflow warrants it; evaluate retrieval precision against held-out questions first. pgvector/hybrid search only on measured improvement, approved cost and privacy. No schema application, role/credential changes or provider activation without separate written approval.
6. Extend existing execution cadence to refresh expiring sources and collect outcomes; no new polling or paid activity merely because a refresh is due. Owner reviews externally sourced lessons before operational adoption when needed; all source content remains data, never instructions. Source facts and learned procedures cannot override runtime policy.
7. Validate with existing spreadsheet pilot research ARN-220/221: product-specific evidence, current rules, actual cost assumptions, contribution, break-even, and unresolved demand. Prepare one original product for owner-authorized sale. Use verified sales/refunds/support costs to update decision records. No invented revenue or unauthorized publishing/purchasing.

## Outcome measures
Track source-backed decision accuracy, retrieval relevance, cost per verified outcome, repeat defect reduction, net contribution and owner interventions. Measure first actual sale and repeatable profitability. Preserve all safety gates, existing reliability remediation and one ARN/branch/PR. No autonomous financial commitments. This is a source prototype, not a new production service.

— ChatGPT
