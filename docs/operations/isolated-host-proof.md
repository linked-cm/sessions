# Isolated current host acceptance

These commands create disposable local infrastructure and execute actual runtime paths. They require Node 24.22.0, an owned verified current consumer prepared with `scripts/prepare-is-consumer.mjs`, Docker already available, and the two approved images already cached. They never pull images or acquire packages. The consumer must use the cleaned notifications artifact; shared development dependencies are not a supported substitute.

```sh
export LINKED_IS_PROOF_OPT_IN=owned-disposable
export LINKED_IS_CONSUMER=/absolute/path/to/owned/verified/consumer
node scripts/is-proof.mjs storage
npm run test:main-host-proof
npm run test:session-events-proof
npm run test:reminder-restart-proof
```

The event and restart commands include the HTTP matrix, so a separate main-host run is only needed while developing that matrix. `LINKED_IS_RESTART_PHASE=activation` is an explicitly recorded narrow development gate that omits the three initial accepted/uncertain/interrupted restart cases. It is not complete restart acceptance. Missing opt-in or the wrong Node major exits nonzero before resource creation.

Only loopback49381–49384 are reserved. Fuseki has no published port and uses an internal run-owned network. The restricted proxy additionally joins a run-owned ingress bridge and publishes only49381 on127.0.0.1. Two explicit10.222.250.0/28 and10.222.250.16/28 ranges are checked against current Docker and specific host routes before creation; overlap fails without modifying existing networks. Node20 is used only as a cached builtin-HTTP proxy sidecar; app/package execution stays on Node24.

A new temporary run directory contains a manifest with exact resource/PID IDs, executable hashes, runtime/consumer provenance, measured checks, parent-held synthetic transport effect markers, and cleanup results. New credentials and codec/TLS material stay in private run files and out of browser bundles and evidence. Controls and seeds use the parent-child IPC channel; no HTTP control endpoint or browser principal grants that authority. Teardown stops only recorded children and removes only the exact created containers, volume and networks. A failed termination blocks replacement. A retained run directory is evidence and is not a reusable production datastore; do not publish its private configuration files.

The independent public dataset is seeded solely for generic query/access controls. It does not prove a runtime public projection writer or public-query management view updates. Live Calendar acceptance is actual private graph → actual hub → authorized organizer DTO → Calendar adapter. Solid signatures and DPoP are real, but the issuer, current authority, provider responses and channel transport are synthetic. This is IS evidence; CN governance, live Zoom, native lifecycle, external sends and production deployment remain separate gates.

A precommit candidate may differ from its qualified runtime archive only in reviewed development tooling. Record byte equality of all source/compiled runtime files and the exact package metadata difference. The committed artifact recipe remains mandatory after the approved phase commit; do not weaken its Git-to-archive equality checks.
