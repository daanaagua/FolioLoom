# FolioLoom current state

- Date: 2026-12-05 (Asia/Shanghai). Version v1.15.0. Storage schema v5.
- New direct runs use protocol 8. Dialogue structure checks share protocol 7's
  settled context and naming receipts. Completed protocol 4–8 runs support
  optional evidence-graded polish. Post-processing defaults to off.
- Eight archived runs replayed across protocols 1–7, covering 214 windows and
  616 saved requests, with zero provider calls. Run identities, request keys,
  active text and original database hashes matched.
- Windows checks: 1,543 core tests passed, one platform skip. Desktop Node tests
  passed 121 with one platform skip; all 76 renderer and 10 skill tests passed.
  Production build, both type checks and the high-severity audit gate passed.
  The 10,000-word reliability benchmark recovered from four injected faults and
  verified strict export without duplicate translations.
- Windows EXE and ZIP carry version 1.15.0. All 152 files in the extracted
  single-file payload, unpacked build and folder ZIP have identical SHA-256 digests.

## Remaining scope

- Polysemous or punning terms remain available for editorial decisions in the
  terminology sheet. Incomplete usage retains a conservative budget reservation.
- Cross-phase provider recovery remains specified in the
  [recovery design](docs/specs/2026-10-09-provider-recovery.md).

## History

- [v1.15.0 direct continuity and overview polish](state/2026-12-05.md)

- [v1.12.0 distribution](state/2026-10-10.md)
- [v1.11.0 verification scope](state/2026-10-10.md)
- [Scoped TLS compatibility, direct recovery and typed naming](state/2026-10-09.md)
- [Candidate-bound repair and readonly decision handoff](state/2026-10-07.md)
- [Review evidence and bounded retrieval](state/2026-10-06.md)
- [Revalidation review lifecycle](state/2026-10-05.md)
- [Quality closure and surface consistency](state/2026-10-04.md)
- [Provider networking](docs/provider-network.md)
- [External framework workers](state/2026-09-11.md)
