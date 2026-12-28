# Labs BioNeMo engine registry

EticaLabs Autopilot selects biology backends from the model-agnostic registry in
`apps/web/src/lib/labs/engines/`. Fold engines still run through the existing
cascade; design, docking, and generation engines implement the same
`LabsEngine` contract (`id`, provenance, `requiredEnv`, `health`, `invoke`).

## Engine ids

| Id | Task | Hosted NVIDIA NIM invoke |
| --- | --- | --- |
| `rfd4-proteina` | design / generate | `POST https://health.api.nvidia.com/v1/biology/ipd/rfd4-proteina/generative` |
| `boltz-2` | fold (+ affinity) | `POST https://health.api.nvidia.com/v1/biology/mit/boltz2/predict` |
| `proteinmpnn` | design | `POST https://health.api.nvidia.com/v1/biology/ipd/proteinmpnn/predict` |
| `rfdiffusion` | design / generate | `POST https://health.api.nvidia.com/v1/biology/ipd/rfdiffusion/generate` |
| `evo2` | generate | `POST https://health.api.nvidia.com/v1/biology/arc/evo2-40b/generate` |
| `diffdock` | dock | `POST https://health.api.nvidia.com/v1/biology/mit/diffdock` |

Boltz-1 remains registered as `boltz` (Replicate). `GET /api/labs/engines`
returns the fold selector in `engines` and the full catalog in `catalog`.
`GET /api/labs/engines?prompt=` and `POST /api/labs/plan` include the planner
selection. Missing `NVIDIA_API_KEY` / `NVIDIA_API_KEYS` marks those engines
unavailable; Autopilot continues with the remaining backends.

This wiring is for the free prototyping tier only.

## Commercial migration

Keep NVIDIA hosted NIM for prototype and test. When Labs goes commercial,
leave those free endpoints and self-host the open-weight models (Boltz-2 MIT,
Chai-1 Apache, RFD4-Proteina BSD, ProteinMPNN MIT, and the other downloadable
BioNeMo NIMs) on Modal or RunPod pay-per-second GPUs. That avoids NVIDIA AI
Enterprise production restrictions on build.nvidia.com free endpoints.
