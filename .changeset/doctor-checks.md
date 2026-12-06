---
'@wpelevator/tug': patch
---

`tug doctor` reports the same checks in the same order. Each check is defined by the module that owns what it checks, so a new module brings its own checks without changes to the doctor command ([Doctor checks](docs/architecture.md#doctor-checks)).
