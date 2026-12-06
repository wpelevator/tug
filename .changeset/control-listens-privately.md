---
'@wpelevator/tug': minor
---

`tug control setup` publishes control's mTLS port on a chosen address instead of every interface ([Where control listens](docs/control-plane.md#where-control-listens)).

- With a private control URL, control listens only on that address. The plan names the address, says whether it is private, and gives the reason it was chosen.
- New `--bind <address>` (repeatable) and the `controlBind` config key set the address. `--bind 0.0.0.0` publishes on every interface on purpose.
- A rerun of setup keeps the address the running control is bound to. A control that an earlier setup published on every interface is re-derived on the next setup run, and `tug control upgrade` keeps it and notes it in the plan.
- When the control URL names no address of the host (NAT, an elastic IP, a load balancer, a tunnel), setup shows a menu of the host's addresses in a terminal, and without one stops before changing anything and names `--bind`. Scripts that install control behind NAT need `--bind`.
- The port preflight checks the chosen address, so another service on the same port on a different address no longer blocks setup.
