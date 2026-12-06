---
'@wpelevator/tug': patch
---

`tug doctor` reports the same checks in the same order. Each role defines its checks next to the code they look at and lists them in one place, so the doctor command, the diagnostics route and the agent never change when a check is added ([Doctor checks](docs/architecture.md#doctor-checks)).
