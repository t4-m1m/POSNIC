# SamarinaPOS Achats — rebuild contract

## Product intent
Achats is an arrival-entry automation workspace, not a manual purchasing form with OCR attached. Operators upload arbitrary supplier invoices, pro-formas, delivery notes, purchase orders, scans, photos and multi-page PDFs. The system identifies each document, extracts clothing article lines, reconciles related documents, prepares catalogue entries using existing item rules, and asks for human attention only where evidence is incomplete or contradictory.

## Non-negotiable workflow
1. Upload multiple mixed documents in one arrival batch.
2. Classify each document and identify supplier, reference, date and currency.
3. Extract article type, brand, supplier/model reference, original and normalized colour, size where present, quantity, unit buying price, line total, page and source-line evidence.
4. Reconcile order vs invoice vs delivery note. Invoice quantity is not proof of physical receipt.
5. Group variants under a model; preserve each colour and size and detect duplicate/ambiguous references.
6. Resolve brand abbreviation and article type against existing POS dictionaries.
7. Generate item name in the established pattern: TYPE BRAND-MM-YY/REFERENCE (example: DRESS MQN-12-26/214). Do not invent missing brand/date/reference values.
8. Reuse existing Create Item fields and the existing purchase-cost calculator. Do not implement a parallel pricing formula.
9. Prepare a compact exception-only review. Never silently turn unknown quantity/price/colour into zero or a guessed value.
10. Only the existing receiving transaction can create catalogue records and commit physically received stock. Batch confirmation must be atomic/idempotent and auditable.

## Architecture
- OCR adapter: native PDF text first; optional local PaddleOCR/PP-StructureV3 for scans, layout and tables. Keep the Python runtime optional and separately downloadable.
- Document understanding adapter: local model, strict JSON schema, page/line evidence, confidence, null for unknown fields. It must be optional and never block normal POS startup/build.
- Deterministic arrival intelligence: normalization, deduplication, cross-document reconciliation, matching, discrepancy detection and safe name suggestions.
- Existing POS integration: supplier/brand catalogue, Create Item schema, purchase-cost calculator, receiving controller/repository and stock ledger remain the source of truth.
- UI: one Achats workspace with Upload, Analyse, Review, Arrivals/History. Existing PO, delivery-note, supplier and brand data must be migrated/represented in the new workflow rather than discarded.

## Local semantic model (optional, free, on-device)

- The semantic extraction adapter uses the local Ollama HTTP API only; it does not send supplier documents to a cloud service.
- Default model: `qwen3.5:2b`. Install Ollama separately, then run `ollama run qwen3.5:2b` once to download and start the model.
- Optional overrides: `SAMARINA_LOCAL_AI_MODEL` and `SAMARINA_LOCAL_AI_URL`.
- Structured JSON output is constrained by a schema. Every extracted line must quote source text; numeric values not present in that quoted evidence are nulled and confidence is dropped to zero.
- If Ollama or the model is unavailable, the POS falls back to its local OCR/text parser. No Ollama runtime or model is bundled into the standard installer.

## Performance and packaging
- No cloud subscription or paid API required.
- No OCR/model installation in the normal Windows installer or its build pipeline.
- Download model assets separately, cache once, support CPU inference and graceful no-engine state.
- Process batches asynchronously with progress, cancellation and retry; cache OCR by document hash.
- Acceptance target: 5 minutes for a typical five-hour arrival-entry batch, measured on real supplier documents.

## Acceptance tests
- At least three visually different supplier invoices and one delivery note for the same shipment.
- French, English, Turkish, simplified/traditional Chinese and mixed-language colour descriptions.
- Native and scanned multi-page PDFs, rotated pages and low-quality photos.
- Quantities/prices with comma and dot decimal conventions.
- Missing, duplicate and conflicting rows; sets and repeated models across colours.
- Existing item match vs genuinely new model; no duplicate item creation.
- Confirmed received quantity is distinct from ordered and invoiced quantity.
- Exact reuse of existing Create Item and purchase-cost logic.
- Stock changes only after explicit, successful receiving commit.
- Normal Windows installer build unchanged by optional OCR dependencies.
